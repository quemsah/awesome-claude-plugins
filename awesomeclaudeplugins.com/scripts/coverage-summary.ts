import { appendFile, readFile } from "node:fs/promises";
import { relative, resolve } from "node:path";
import thresholds from "./coverage-thresholds.json";

const dataRecordPattern = /^DA:(\d+),(\d+)(?:,.*)?$/;
const lineBreakPattern = /\r?\n/;

type Counts = { covered: number; total: number };

type SourceRecord = {
	source: string;
	lines: Map<number, boolean>;
	executableLines: number;
	coveredLines: number;
	functionsFound?: number;
	functionsHit?: number;
};

type Report = {
	path: string;
	sourceFiles: number;
	sources: string[];
	records: SourceRecord[];
	executableLines: number;
	coveredLines: number;
	functions: Counts | undefined;
};

function startSource(path: string, line: string, current?: SourceRecord): SourceRecord {
	if (current)
		throw new Error(`${path}: source record is missing end_of_record`);
	const source = line.slice(3).trim();
	if (!source)
		throw new Error(`${path}: SF: record has an empty source path`);
	return { source, lines: new Map(), executableLines: 0, coveredLines: 0 };
}

function addLine(path: string, line: string, current: SourceRecord | undefined) {
	if (!current)
		throw new Error(`${path}: DA: record appears before an SF: record`);
	const match = dataRecordPattern.exec(line);
	const lineText = match?.[1];
	const hitText = match?.[2];
	if (lineText === undefined || hitText === undefined)
		throw new Error(`${path}: malformed DA: record: ${line}`);
	const lineNumber = Number(lineText);
	if (current.lines.has(lineNumber))
		throw new Error(
			`${path}: duplicate DA: line ${lineNumber} in ${current.source}`,
		);
	const hit = Number(hitText) > 0;
	current.lines.set(lineNumber, hit);
	current.executableLines++;
	if (hit) current.coveredLines++;
}

function finishSource(path: string, current?: SourceRecord): SourceRecord {
	if (!current)
		throw new Error(`${path}: end_of_record appears without an SF: record`);
	if (current.executableLines === 0)
		throw new Error(`${path}: ${current.source} has no DA: records`);
	if (
		(current.functionsFound === undefined) !== (current.functionsHit === undefined) ||
		(current.functionsHit ?? 0) > (current.functionsFound ?? 0)
	) throw new Error(`${path}: invalid function totals in ${current.source}`);
	return current;
}

const functionRecordPattern = /^(FNF|FNH):(\d+)$/;

function addFunctionCount(path: string, line: string, current?: SourceRecord) {
	const match = functionRecordPattern.exec(line);
	const kind = match?.[1];
	const count = match?.[2];
	if (!current || (kind !== "FNF" && kind !== "FNH") || count === undefined)
		throw new Error(`${path}: malformed function total: ${line}`);
	const key = kind === "FNF" ? "functionsFound" : "functionsHit";
	if (current[key] !== undefined) throw new Error(`${path}: duplicate ${kind} record`);
	current[key] = Number(count);
}

function readRecords(path: string, contents: string): SourceRecord[] {
	const records: SourceRecord[] = [];
	let current: SourceRecord | undefined;

	for (const rawLine of contents.split(lineBreakPattern)) {
		const line = rawLine.trim();
		if (!line || line.startsWith("TN:")) continue;

		if (line.startsWith("SF:")) {
			current = startSource(path, line, current);
		} else if (line.startsWith("DA:")) {
			addLine(path, line, current);
		} else if (line.startsWith("FNF:") || line.startsWith("FNH:")) {
			addFunctionCount(path, line, current);
		} else if (line === "end_of_record") {
			records.push(finishSource(path, current));
			current = undefined;
		} else if (!current) {
			throw new Error(
				`${path}: unexpected LCOV data outside a source record: ${line}`,
			);
		}
	}

	if (current)
		throw new Error(`${path}: final source record is missing end_of_record`);
	return records;
}

export function parseLcov(path: string, contents: string): Report {
	if (!contents.trim()) throw new Error(`${path}: LCOV report is empty`);
	const records = readRecords(path, contents);
	if (records.length === 0)
		throw new Error(`${path}: no SF: source records found`);

	return {
		path,
		sourceFiles: records.length,
		sources: records.map((record) => record.source),
		records,
		functions: functionTotals(records),
		executableLines: records.reduce(
			(sum, record) => sum + record.executableLines,
			0,
		),
		coveredLines: records.reduce((sum, record) => sum + record.coveredLines, 0),
	};
}

function functionTotals(records: SourceRecord[]): Counts | undefined {
	if (records.some((record) => record.functionsFound === undefined)) return undefined;
	return {
		covered: records.reduce((sum, record) => sum + (record.functionsHit ?? 0), 0),
		total: records.reduce((sum, record) => sum + (record.functionsFound ?? 0), 0),
	};
}

function percentage(covered: number, total: number): string {
	return total ? `${((covered / total) * 100).toFixed(1)}%` : "n/a";
}

// Consume XML tokens without deleting comments or CDATA and joining adjacent text.
const xmlTokenPattern = /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\?[\s\S]*?\?>|<\/?[A-Za-z_](?:[^<>"']|"[^"]*"|'[^']*')*>|[^<]+/g;
const tagPattern = /^<(\/?)([A-Za-z_][\w:.-]*)([\s\S]*?)(\/?)>$/;
const attributePattern = /\s+([A-Za-z_][\w:.-]*)\s*=\s*(?:"([^"<]*)"|'([^'<]*)')/g;
const sourceExtensionPattern = /\.(?:[cm]?[jt]s|[jt]sx)$/;
const excludedSourcePattern = /(?:\.d\.[cm]?ts$|\.(?:test|spec)\.[^.]+$|(?:^|\/)(?:test|tests|fixtures|dist|coverage|node_modules|\.next)(?:\/|$))/;

type TestCounts = { tests: number; failures: number; skipped: number; errors: number };
type TestReport = TestCounts & { duration: string };

function attributes(tag: string): Map<string, string> {
	const attrs = new Map<string, string>();
	let end = 0;
	for (const match of tag.matchAll(attributePattern)) {
		const name = match[1];
		if (!name || match.index !== end || attrs.has(name))
			throw new Error("Invalid JUnit attributes");
		attrs.set(name, match[2] ?? match[3] ?? "");
		end = match.index + match[0].length;
	}
	if (tag.slice(end).trim()) throw new Error("Invalid JUnit attributes");
	return attrs;
}

type JunitStructure = {
	stack: string[];
	suites: Map<string, string>[];
	root?: Map<string, string>;
};

function* xmlTokens(xml: string) {
	let end = 0;
	for (const match of xml.matchAll(xmlTokenPattern)) {
		if (match.index !== end) throw new Error("Invalid JUnit XML");
		const token = match[0];
		end = match.index + token.length;
		yield token;
	}
	if (end !== xml.length) throw new Error("Incomplete JUnit XML");
}

function readOpeningTag(structure: JunitStructure, name: string, attrs: Map<string, string>) {
	if (!structure.stack.length) {
		if (structure.root || name !== "testsuites") throw new Error("Invalid JUnit root");
		structure.root = attrs;
		return;
	}
	if (name === "testsuites") throw new Error("Nested JUnit root");
	// Bun can emit nested describe suites even with the flat reporter option.
	// Only top-level suites contribute to fallback totals, avoiding double counting.
	if (name === "testsuite" && structure.stack.length === 1) {
		structure.suites.push(attrs);
	}
}

function readTag(structure: JunitStructure, token: string) {
	const tag = tagPattern.exec(token);
	const name = tag?.[2];
	if (!tag || !name) throw new Error("Invalid JUnit tag");
	const selfClosing = tag[4] === "/";
	const attrText = tag[3] ?? "";
	if (tag[1] === "/") {
		if (selfClosing || attrText.trim() || structure.stack.pop() !== name)
			throw new Error("Mismatched JUnit closing tag");
		return;
	}
	readOpeningTag(structure, name, attributes(attrText));
	if (!selfClosing) structure.stack.push(name);
}

function readJunitTags(xml: string) {
	const structure: JunitStructure = { stack: [], suites: [] };
	for (const token of xmlTokens(xml)) {
		if (token.startsWith("<!--") || token.startsWith("<?")) continue;
		if (token.startsWith("<![CDATA[")) {
			if (!structure.stack.length) throw new Error("Invalid JUnit CDATA");
		} else if (token.startsWith("<")) {
			readTag(structure, token);
		} else if (!structure.stack.length && token.trim()) {
			throw new Error("Invalid JUnit XML text");
		}
	}
	const { root, stack, suites } = structure;
	if (stack.length || !root) throw new Error("Incomplete JUnit report");
	if (!root.has("tests") && !suites.length)
		throw new Error("JUnit test count is missing");
	return { attrs: root, suites };
}

function numeric(attrs: Map<string, string>, name: string): number | undefined {
	const value = attrs.get(name);
	if (value === undefined || value.trim() === "") return undefined;
	const number = Number(value);
	if (!Number.isFinite(number) || number < 0) throw new Error(`Invalid JUnit attribute: ${name}`);
	return number;
}

function testCounts(attrs: Map<string, string>): TestCounts {
	const tests = numeric(attrs, "tests");
	if (tests === undefined) throw new Error("JUnit test count is missing");
	const counts = {
		tests,
		failures: numeric(attrs, "failures") ?? 0,
		skipped: numeric(attrs, "skipped") ?? 0,
		errors: numeric(attrs, "errors") ?? 0,
	};
	if (Object.values(counts).some((value) => !Number.isInteger(value)) || counts.failures + counts.skipped + counts.errors > tests)
		throw new Error("Invalid JUnit test counts");
	return counts;
}

export function parseJunit(xml: string): TestReport {
	const { attrs, suites } = readJunitTags(xml);
	// Prefer root totals, otherwise sum only top-level suites.
	const counts = attrs.has("tests")
		? testCounts(attrs)
		: suites.map(testCounts).reduce(
			(sum, suite) => ({
				tests: sum.tests + suite.tests,
				failures: sum.failures + suite.failures,
				skipped: sum.skipped + suite.skipped,
				errors: sum.errors + suite.errors,
			}),
			{ tests: 0, failures: 0, skipped: 0, errors: 0 },
		);
	const time = numeric(attrs, "time");
	const suiteTimes = suites.map((suite) => numeric(suite, "time"));
	const duration = time !== undefined
		? `${time.toFixed(2)} s`
		: suiteTimes.length > 0 && suiteTimes.every((value) => value !== undefined)
			? `${suiteTimes.reduce<number>((sum, value) => sum + (value ?? 0), 0).toFixed(2)} s (file sum)`
			: "n/a";
	return { ...counts, duration };
}

type CoverageJob = "app" | "crawler";
type Suite = { packagePath: string; group: string; outcome: string };
type SuiteSummary = { row: string; issues: string[]; incomplete: boolean; required: boolean };

const sharedRoots = ["shared/catalog-contract/src", "shared/catalog-snapshot/src"];

function suitesFor(job: CoverageJob): { suites: Suite[]; roots: string[] } {
	const ui = process.env.UI_COVERAGE_OUTCOME ?? "success";
	const snapshot = process.env.SNAPSHOT_COVERAGE_OUTCOME ?? "success";
	const contract = process.env.CONTRACT_COVERAGE_OUTCOME ?? "success";
	const crawler = process.env.CRAWLER_COVERAGE_OUTCOME ?? "success";
	if (job === "app") return {
		suites: [
			...["unit", "catalog-data", "scripts"].map((group) => ({ packagePath: "ui", group, outcome: ui })),
			{ packagePath: "shared/catalog-snapshot", group: "test", outcome: snapshot },
			{ packagePath: "shared/catalog-contract", group: "test", outcome: contract },
		],
		roots: ["ui/src", "ui/scripts", ...sharedRoots],
	};
	return {
		suites: ["unit", "integration", "development"].map((group) => ({ packagePath: "crawler", group, outcome: crawler })),
		roots: ["crawler/src", "crawler/scripts", ...sharedRoots],
	};
}

export function normalizeSource(workspace: string, packagePath: string, source: string): string {
	const normalized = source.replaceAll("\\", "/");
	const base = normalized.startsWith("awesomeclaudeplugins.com/")
		? resolve(workspace, "..")
		: normalized.startsWith("ui/") || normalized.startsWith("crawler/") || normalized.startsWith("shared/")
			? workspace
			: resolve(workspace, packagePath);
	return relative(workspace, resolve(base, normalized)).replaceAll("\\", "/");
}

export function missingSources(tracked: string[], measured: Set<string>): string[] {
	return tracked
		.filter((path) => sourceExtensionPattern.test(path) && !excludedSourcePattern.test(path) && !measured.has(path))
		.sort((a, b) => a.localeCompare(b));
}

function trackedSources(roots: string[]): string[] {
	const result = Bun.spawnSync(["git", "ls-files", "-z", "--", ...roots]);
	if (result.exitCode !== 0) throw new Error(`git ls-files failed: ${result.stderr.toString()}`);
	return result.stdout.toString().split("\0").filter(Boolean);
}

function formatCounts(counts: Counts): string {
	return `${counts.covered}/${counts.total} (${percentage(counts.covered, counts.total)})`;
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

async function readReport<T>(path: string, parse: (content: string) => T, issues: string[]): Promise<T | undefined> {
	try {
		return parse(await readFile(path, "utf8"));
	} catch (error) {
		issues.push(`${path}: ${errorMessage(error)}`);
		return undefined;
	}
}

type MergedLines = Map<string, Map<number, boolean>>;

export function mergeLines(merged: MergedLines, report: Report, workspace: string, packagePath: string) {
	for (const record of report.records) {
		const source = normalizeSource(workspace, packagePath, record.source);
		const lines = merged.get(source) ?? new Map<number, boolean>();
		for (const [number, hit] of record.lines) {
			lines.set(number, hit || lines.get(number) === true);
		}
		merged.set(source, lines);
	}
}

function inRoots(source: string, roots: string[]): boolean {
	return roots.some((root) => source.startsWith(`${root}/`));
}

export function evaluateGate(job: CoverageJob, merged: MergedLines, tracked: string[]) {
	const scopes = job === "app"
		? [
			{ name: "Frontend overall", minimum: thresholds.frontendOverall, target: thresholds.frontendOverallTarget, roots: ["ui/src"] },
			{ name: "Frontend business logic", minimum: thresholds.frontendBusinessLogic, target: thresholds.frontendBusinessLogic, roots: ["ui/src/lib", "ui/src/hooks", "ui/src/schemas", "ui/src/app/api"] },
			{ name: "Shared packages", minimum: thresholds.shared, target: thresholds.shared, roots: sharedRoots },
		]
		: [{ name: "Crawler", minimum: thresholds.crawler, target: thresholds.crawler, roots: ["crawler/src", "crawler/scripts"] }];
	const eligible = new Set(missingSources(tracked, new Set()));
	return scopes.map(({ name, minimum, target, roots }) => {
		if (!Number.isFinite(minimum) || !Number.isFinite(target) || minimum <= 0 || target < minimum || target > 100)
			throw new Error(`Invalid coverage thresholds for ${name}`);
		const counts = { covered: 0, total: 0 };
		const uncovered: string[] = [];
		for (const [source, lines] of merged) {
			if (!eligible.has(source) || !inRoots(source, roots)) continue;
			let hits = 0;
			for (const hit of lines.values()) if (hit) hits++;
			counts.covered += hits;
			counts.total += lines.size;
			if (hits === 0) uncovered.push(source);
		}
		const missing = [...eligible].filter((source) => inRoots(source, roots) && !merged.has(source));
		// Shared packages must both contribute measured lines in the app job.
		const hasAllShared = name !== "Shared packages" || roots.every((root) =>
			[...merged.keys()].some((source) => eligible.has(source) && inRoots(source, [root])),
		);
		const meets = (limit: number) => counts.total > 0 && hasAllShared && counts.covered * 100 >= limit * counts.total;
		return { name, minimum, target, counts, passed: meets(minimum), targetMet: meets(target), missing, uncovered, hasAllShared };
	});
}

async function summarizeSuite(suite: Suite, measured: Set<string>, merged: MergedLines): Promise<SuiteSummary> {
	const dir = `${suite.packagePath}/coverage/${suite.group}`;
	const name = `${suite.packagePath}/${suite.group}`;
	if (suite.outcome === "skipped") return { row: `| ${name} | skipped | — | — | — |`, issues: [], incomplete: true, required: false };
	const issues: string[] = [];
	const report = await readReport(`${dir}/lcov.info`, (content) => parseLcov(dir, content), issues);
	const tests = await readReport(`${dir}/junit.xml`, parseJunit, issues);
	for (const source of report?.sources ?? []) measured.add(normalizeSource(process.cwd(), suite.packagePath, source));
	if (report) mergeLines(merged, report, process.cwd(), suite.packagePath);
	const lines = report ? formatCounts({ covered: report.coveredLines, total: report.executableLines }) : "unavailable";
	const functions = report?.functions ? formatCounts(report.functions) : "n/a";
	const results = tests
		? `${tests.tests} total; ${tests.failures} failed; ${tests.errors} errors; ${tests.skipped} skipped`
		: "unavailable / not run";
	return {
		row: `| ${[name, results, tests?.duration ?? "n/a", lines, functions].join(" | ")} |`,
		issues,
		incomplete: issues.length > 0 || suite.outcome !== "success",
		required: suite.outcome === "success" && issues.length > 0,
	};
}

async function main() {
	const job = process.argv[2];
	if (job !== "app" && job !== "crawler")
		throw new Error("Expected app or crawler coverage job");
	const { suites, roots } = suitesFor(job);
	const measured = new Set<string>();
	const merged: MergedLines = new Map();
	const results: SuiteSummary[] = [];
	for (const suite of suites) results.push(await summarizeSuite(suite, measured, merged));
	const tracked = trackedSources(roots);
	const missing = missingSources(tracked, measured);
	const expected = missingSources(tracked, new Set()).length;
	const incomplete = results.some((result) => result.incomplete);
	const issues = results.flatMap((result) => result.issues);
	const gates = incomplete ? [] : evaluateGate(job, merged, tracked);
	const markdown = [
		`## Bun coverage${incomplete ? " (partial run)" : ""}`,
		"",
		"Line and function percentages describe measured LCOV records only, not the whole source inventory.",
		"",
		"| Suite | Tests | Reported time | Lines (measured) | Functions (measured) |",
		"| --- | --- | ---: | ---: | ---: |",
		...results.map((result) => result.row),
		"",
		"### Coverage gate (unique measured source lines)",
		"",
		...(incomplete ? ["Not evaluated: incomplete test run."] : [
			"| Scope | Lines covered | Blocking minimum | Target | Status | Missing files | Zero-hit files |",
			"| --- | ---: | ---: | ---: | --- | ---: | ---: |",
			...gates.map((gate) => `| ${gate.name} | ${formatCounts(gate.counts)} | ${gate.minimum}% | ${gate.target}% | ${!gate.passed ? "FAIL" : gate.targetMet ? "PASS" : "PASS (below target)"} | ${gate.missing.length} | ${gate.uncovered.length} |`),
			"",
			...gates.filter((gate) => !gate.hasAllShared).map((gate) => `${gate.name}: both shared packages must have measured sources.`),
			...new Set(gates.flatMap((gate) => gate.uncovered).sort().map((source) => `- Zero-hit file: ${source}`)),
		]),
		"",
		`### Tracked source files absent from this job's available LCOV reports: ${missing.length}/${expected}`,
		"",
		...(incomplete ? ["Partial results: missing files may belong to suites that failed or did not run.", ""] : []),
		`Scope: ${roots.join(", ")}. Shared sources may be measured in the other job; subprocesses are not measured by parent LCOV.`,
		"",
		...missing.map((path) => `- ${path}`),
		"",
		...(issues.length ? ["### Missing or invalid reports", "", ...issues.map((issue) => `- ${issue.replaceAll("\n", " ")}`), ""] : []),
	].join("\n");
	console.log(markdown);
	const summaryPath = process.env.GITHUB_STEP_SUMMARY;
	if (summaryPath) await appendFile(summaryPath, markdown, "utf8");
	if (results.some((result) => result.required) || gates.some((gate) => !gate.passed)) process.exitCode = 1;
}

if (import.meta.main) {
	try {
		await main();
	} catch (error) {
		console.error(errorMessage(error));
		process.exitCode = 1;
	}
}
