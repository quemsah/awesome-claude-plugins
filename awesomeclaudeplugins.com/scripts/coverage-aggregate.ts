import {
	appendFile,
	readdir,
	readFile,
	stat,
	writeFile,
} from "node:fs/promises";
import {
	dirname,
	extname,
	isAbsolute,
	relative,
	resolve,
	sep,
} from "node:path";

const defaultRoot = resolve(import.meta.dir, "..");
const reportPaths = [
	"ui/coverage/unit/lcov.info",
	"ui/coverage/catalog-data/lcov.info",
	"ui/coverage/scripts/lcov.info",
	"crawler/coverage/unit/lcov.info",
	"crawler/coverage/integration/lcov.info",
	"crawler/coverage/development/lcov.info",
	"shared/catalog-snapshot/coverage/test/lcov.info",
	"coverage/scripts/lcov.info",
];

const sourceExtensions = new Set([
	".cjs",
	".cts",
	".js",
	".jsx",
	".mjs",
	".mts",
	".ts",
	".tsx",
]);
const excludedDirectories = new Set([
	".next",
	"coverage",
	"dist",
	"fixtures",
	"node_modules",
	"test",
	"tests",
]);
const productionRoots: Record<string, string[]> = {
	Frontend: ["ui/src"],
	Crawler: ["crawler/src"],
	"Catalog Contract": ["shared/catalog-contract/src"],
	"Catalog Snapshot": ["shared/catalog-snapshot/src"],
	Scripts: ["scripts", "ui/scripts", "crawler/scripts"],
};

const moduleOrder = Object.keys(productionRoots);
const percentage = (covered: number, total: number) =>
	total ? `${((covered / total) * 100).toFixed(1)}%` : "n/a";

type LineRecord = { line: number; hits: number };
type FunctionRecord = { name: string; hits: number };

export type LcovSource = {
	source: string;
	lines: LineRecord[];
	lineTotal?: number;
	lineHits?: number;
	functions: FunctionRecord[];
	functionDefinitions: string[];
	functionTotal?: number;
	functionHits?: number;
};

type ModuleCoverage = {
	name: string;
	files: string[];
	measuredFiles: number;
	filesOutsideReport: string[];
	lineTotal: number;
	lineHitsMin: number;
	lineHitsMax: number;
	lineFilesMissingData: number;
	functionTotal: number;
	functionHitsMin: number;
	functionHitsMax: number;
	functionFilesMissingData: number;
	functionFilesWithOnlyTotals: number;
};

function parseCount(
	path: string,
	line: string,
	pattern: RegExp,
	label: string,
): number {
	const match = pattern.exec(line);
	if (!match) throw new Error(`${path}: malformed ${label} record: ${line}`);
	const count = Number(match[1]);
	if (!Number.isSafeInteger(count))
		throw new Error(`${path}: invalid ${label} count: ${line}`);
	return count;
}

function finishSource(path: string, current?: LcovSource): LcovSource {
	if (!current)
		throw new Error(`${path}: end_of_record appears without an SF: record`);
	if (
		new Set(current.lines.map(({ line }) => line)).size !== current.lines.length
	) {
		throw new Error(`${path}: duplicate DA: line in ${current.source}`);
	}
	if (
		new Set(current.functions.map(({ name }) => name)).size !==
		current.functions.length
	) {
		throw new Error(
			`${path}: duplicate FNDA: function name in ${current.source}`,
		);
	}
	if (
		new Set(current.functionDefinitions).size !==
		current.functionDefinitions.length
	) {
		throw new Error(
			`${path}: duplicate FN: function name in ${current.source}`,
		);
	}

	if (
		current.lines.length &&
		current.lineTotal !== undefined &&
		current.lineTotal !== current.lines.length
	) {
		throw new Error(
			`${path}: LF: count does not match DA: records in ${current.source}`,
		);
	}
	const coveredLineCount = current.lines.filter(({ hits }) => hits > 0).length;
	if (
		current.lines.length &&
		current.lineHits !== undefined &&
		current.lineHits !== coveredLineCount
	) {
		throw new Error(
			`${path}: LH: count does not match DA: records in ${current.source}`,
		);
	}
	if (current.lineTotal === undefined && current.lines.length)
		current.lineTotal = current.lines.length;
	if (current.lineHits === undefined && current.lines.length)
		current.lineHits = coveredLineCount;
	if (current.lineTotal === 0 && current.lineHits === undefined)
		current.lineHits = 0;
	if (
		current.lineTotal !== undefined &&
		current.lineHits !== undefined &&
		current.lineHits > current.lineTotal
	) {
		throw new Error(`${path}: LH: exceeds LF: in ${current.source}`);
	}

	if (
		current.functionTotal === undefined &&
		current.functionDefinitions.length
	) {
		current.functionTotal = current.functionDefinitions.length;
	}
	if (current.functionTotal === undefined && current.functions.length)
		current.functionTotal = current.functions.length;
	if (current.functionHits === undefined && current.functions.length) {
		current.functionHits = current.functions.filter(
			({ hits }) => hits > 0,
		).length;
	}
	if (current.functionTotal === 0 && current.functionHits === undefined)
		current.functionHits = 0;
	if (
		current.functionTotal !== undefined &&
		current.functionHits !== undefined
	) {
		if (current.functionHits > current.functionTotal) {
			throw new Error(`${path}: FNH: exceeds FNF: in ${current.source}`);
		}
		if (
			current.functionDefinitions.length &&
			current.functionDefinitions.length !== current.functionTotal
		) {
			throw new Error(
				`${path}: FNF: count does not match FN: records in ${current.source}`,
			);
		}
		if (current.functionDefinitions.length && current.functions.length) {
			const definitions = new Set(current.functionDefinitions);
			if (current.functions.some(({ name }) => !definitions.has(name))) {
				throw new Error(
					`${path}: FNDA: names do not match FN: definitions in ${current.source}`,
				);
			}
		}
		if (
			current.functions.length &&
			current.functions.length !== current.functionTotal
		) {
			throw new Error(
				`${path}: FNF: count does not match FNDA: records in ${current.source}`,
			);
		}
		const coveredFunctions = current.functions.filter(
			({ hits }) => hits > 0,
		).length;
		if (current.functions.length && coveredFunctions !== current.functionHits) {
			throw new Error(
				`${path}: FNH: count does not match FNDA: records in ${current.source}`,
			);
		}
	}
	return current;
}

export function parseLcov(path: string, contents: string): LcovSource[] {
	if (!contents.trim()) throw new Error(`${path}: LCOV report is empty`);
	const records: LcovSource[] = [];
	let current: LcovSource | undefined;

	for (const rawLine of contents.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line || line.startsWith("TN:")) continue;
		if (line.startsWith("SF:")) {
			if (current)
				throw new Error(`${path}: source record is missing end_of_record`);
			const source = line.slice(3).trim();
			if (!source)
				throw new Error(`${path}: SF: record has an empty source path`);
			current = { source, lines: [], functions: [], functionDefinitions: [] };
			continue;
		}
		if (line === "end_of_record") {
			records.push(finishSource(path, current));
			current = undefined;
			continue;
		}
		if (!current)
			throw new Error(
				`${path}: unexpected LCOV data outside a source record: ${line}`,
			);

		if (line.startsWith("DA:")) {
			const match = /^DA:(\d+),(\d+)(?:,.*)?$/.exec(line);
			if (!match) throw new Error(`${path}: malformed DA: record: ${line}`);
			const lineNumber = Number(match[1]);
			const hits = Number(match[2]);
			if (
				!Number.isSafeInteger(lineNumber) ||
				lineNumber < 1 ||
				!Number.isSafeInteger(hits)
			) {
				throw new Error(`${path}: invalid DA: record: ${line}`);
			}
			current.lines.push({ line: lineNumber, hits });
		} else if (line.startsWith("LF:")) {
			if (current.lineTotal !== undefined)
				throw new Error(`${path}: duplicate LF: record in ${current.source}`);
			current.lineTotal = parseCount(path, line, /^LF:(\d+)$/, "LF");
		} else if (line.startsWith("LH:")) {
			if (current.lineHits !== undefined)
				throw new Error(`${path}: duplicate LH: record in ${current.source}`);
			current.lineHits = parseCount(path, line, /^LH:(\d+)$/, "LH");
		} else if (line.startsWith("FN:")) {
			const match = /^FN:(\d+),(.+)$/.exec(line);
			if (
				!match ||
				!Number.isSafeInteger(Number(match[1])) ||
				Number(match[1]) < 1
			)
				throw new Error(`${path}: malformed FN: record: ${line}`);
			current.functionDefinitions.push(match[2]);
		} else if (line.startsWith("FNDA:")) {
			const match = /^FNDA:(\d+),(.+)$/.exec(line);
			if (!match || !Number.isSafeInteger(Number(match[1])))
				throw new Error(`${path}: malformed FNDA: record: ${line}`);
			current.functions.push({ name: match[2], hits: Number(match[1]) });
		} else if (line.startsWith("FNF:")) {
			if (current.functionTotal !== undefined)
				throw new Error(`${path}: duplicate FNF: record in ${current.source}`);
			current.functionTotal = parseCount(path, line, /^FNF:(\d+)$/, "FNF");
		} else if (line.startsWith("FNH:")) {
			if (current.functionHits !== undefined)
				throw new Error(`${path}: duplicate FNH: record in ${current.source}`);
			current.functionHits = parseCount(path, line, /^FNH:(\d+)$/, "FNH");
		}
	}

	if (current)
		throw new Error(`${path}: final source record is missing end_of_record`);
	if (!records.length) throw new Error(`${path}: no SF: source records found`);
	return records;
}

function sourceRootForReport(root: string, reportPath: string): string {
	const reportDirectory = relative(root, dirname(resolve(root, reportPath)));
	const parts = reportDirectory.split(sep).filter(Boolean);
	const coverageIndex = parts.lastIndexOf("coverage");
	if (coverageIndex < 0)
		throw new Error(
			`${reportPath}: expected report path under a coverage directory`,
		);
	return resolve(root, ...parts.slice(0, coverageIndex));
}

function normalizeSource(
	root: string,
	sourceRoot: string,
	source: string,
): string {
	const normalizedSource = source.replaceAll("\\", "/");
	const absolute = isAbsolute(source)
		? resolve(source)
		: resolve(sourceRoot, normalizedSource);
	return relative(root, absolute).split(sep).join("/");
}

async function sourceFilesUnder(
	root: string,
	prefix: string,
): Promise<string[]> {
	const absoluteRoot = resolve(root, prefix);
	try {
		if (!(await stat(absoluteRoot)).isDirectory()) return [];
	} catch {
		return [];
	}
	const files: string[] = [];
	async function walk(
		directory: string,
		relativeDirectory: string,
	): Promise<void> {
		for (const entry of await readdir(directory, { withFileTypes: true })) {
			if (entry.isDirectory()) {
				if (!excludedDirectories.has(entry.name))
					await walk(
						resolve(directory, entry.name),
						`${relativeDirectory}/${entry.name}`,
					);
				continue;
			}
			if (!entry.isFile()) continue;
			const path = `${relativeDirectory}/${entry.name}`;
			if (!sourceExtensions.has(extname(entry.name))) continue;
			if (/\.d\.ts$|\.(test|spec)\.[^.]+$/.test(entry.name)) continue;
			files.push(path);
		}
	}
	await walk(absoluteRoot, prefix);
	return files;
}

export async function listProductionSources(
	root: string,
): Promise<Map<string, string[]>> {
	const files = new Map<string, string[]>();
	for (const [module, prefixes] of Object.entries(productionRoots)) {
		const moduleFiles = new Set<string>();
		for (const prefix of prefixes) {
			for (const path of await sourceFilesUnder(root, prefix))
				moduleFiles.add(path);
		}
		files.set(module, [...moduleFiles].sort());
	}
	return files;
}

function metricRange(
	records: LcovSource[],
	metric: "line" | "function",
):
	| { total: number; minimum: number; maximum: number; onlyTotals: boolean }
	| undefined {
	const observations = records.flatMap((record) => {
		if (metric === "line") {
			if (
				record.lines.length &&
				record.lineTotal !== undefined &&
				record.lineHits !== undefined
			) {
				return [
					{
						total: record.lineTotal,
						hits: record.lineHits,
						identities: new Map(
							record.lines.map(({ line, hits }) => [String(line), hits]),
						),
					},
				];
			}
			return record.lineTotal !== undefined && record.lineHits !== undefined
				? [{ total: record.lineTotal, hits: record.lineHits }]
				: [];
		}
		if (record.functionTotal === undefined || record.functionHits === undefined)
			return [];
		const identities = record.functions.length
			? new Map(record.functions.map(({ name, hits }) => [name, hits]))
			: undefined;
		return [
			{ total: record.functionTotal, hits: record.functionHits, identities },
		];
	});
	if (!observations.length || observations.length !== records.length)
		return undefined;
	const identitySets = observations
		.map(({ identities }) => identities)
		.filter(
			(identities): identities is Map<string, number> =>
				identities !== undefined,
		);
	if (identitySets.length === observations.length) {
		const identityHits = new Map<string, number>();
		for (const identities of identitySets) {
			for (const [identity, hits] of identities)
				identityHits.set(
					identity,
					Math.max(hits, identityHits.get(identity) ?? 0),
				);
		}
		const minimum = [...identityHits.values()].filter(
			(hits) => hits > 0,
		).length;
		const total = identityHits.size;
		return { total, minimum, maximum: minimum, onlyTotals: false };
	}
	const totals = new Set(observations.map(({ total }) => total));
	if (totals.size !== 1) return undefined;
	const total = observations[0].total;
	const knownIdentities = new Map<string, number>();
	const totalsOnly = observations.filter(
		({ identities }) => identities === undefined,
	);
	for (const { identities } of observations) {
		for (const [identity, hits] of identities ?? [])
			knownIdentities.set(
				identity,
				Math.max(hits, knownIdentities.get(identity) ?? 0),
			);
	}
	const knownCovered = [...knownIdentities.values()].filter(
		(hits) => hits > 0,
	).length;
	const minimum = Math.max(knownCovered, ...totalsOnly.map(({ hits }) => hits));
	const maximum = Math.min(
		total,
		knownCovered + totalsOnly.reduce((sum, { hits }) => sum + hits, 0),
	);
	if (minimum > maximum) return undefined;
	return {
		total,
		minimum,
		maximum,
		onlyTotals: observations.some(({ identities }) => identities === undefined),
	};
}

function isCriticalEntry(source: string): boolean {
	return /^(crawler\/src\/(cli|config|service|publish|storage|notify|shutdown|logging)(\/|\.)|ui\/src\/app\/api\/)/.test(
		source,
	);
}

function formatMetric(
	minimum: number,
	maximum: number,
	total: number,
	note = "",
): string {
	if (!total) return note ? `n/a; ${note}` : "n/a";
	const coverage =
		minimum === maximum
			? `${minimum}/${total} (${percentage(minimum, total)})`
			: `${minimum}–${maximum}/${total} (${percentage(minimum, total)}–${percentage(maximum, total)}; bound)`;
	return note ? `${coverage}; ${note}` : coverage;
}

async function catalogSnapshotNote(root: string): Promise<string | undefined> {
	try {
		const [manifestText, pointerText] = await Promise.all([
			readFile(resolve(root, "ui/src/data/catalog.manifest.json"), "utf8"),
			readFile(resolve(root, "ui/catalog-release.json"), "utf8"),
		]);
		const manifest = JSON.parse(manifestText) as {
			snapshotId?: string;
			recordCount?: number;
		};
		const pointer = JSON.parse(pointerText) as { snapshotId?: string };
		if (!manifest.snapshotId || !pointer.snapshotId) return undefined;
		const status =
			manifest.snapshotId === pointer.snapshotId
				? "matches the release pointer"
				: `differs from release pointer ${pointer.snapshotId}`;
		return `Catalog manifest records ${manifest.snapshotId} (${manifest.recordCount ?? "unknown"} records; ${status}).`;
	} catch {
		return undefined;
	}
}

export async function buildAggregateReport(
	root: string,
	reports: Array<{ path: string; contents: string }>,
): Promise<{ markdown: string; modules: ModuleCoverage[] }> {
	const inventory = await listProductionSources(root);
	const coverageBySource = new Map<string, LcovSource[]>();
	for (const report of reports) {
		const sourceRoot = sourceRootForReport(root, report.path);
		for (const record of parseLcov(report.path, report.contents)) {
			const source = normalizeSource(root, sourceRoot, record.source);
			const records = coverageBySource.get(source) ?? [];
			records.push(record);
			coverageBySource.set(source, records);
		}
	}

	const modules = moduleOrder.map((name): ModuleCoverage => {
		const files = inventory.get(name) ?? [];
		const filesOutsideReport = files.filter(
			(path) => !coverageBySource.has(path),
		);
		const summary: ModuleCoverage = {
			name,
			files,
			measuredFiles: files.length - filesOutsideReport.length,
			filesOutsideReport,
			lineTotal: 0,
			lineHitsMin: 0,
			lineHitsMax: 0,
			lineFilesMissingData: 0,
			functionTotal: 0,
			functionHitsMin: 0,
			functionHitsMax: 0,
			functionFilesMissingData: 0,
			functionFilesWithOnlyTotals: 0,
		};
		for (const path of files) {
			const records = coverageBySource.get(path);
			if (!records) continue;
			const lines = metricRange(records, "line");
			if (lines) {
				summary.lineTotal += lines.total;
				summary.lineHitsMin += lines.minimum;
				summary.lineHitsMax += lines.maximum;
			} else summary.lineFilesMissingData++;
			const functions = metricRange(records, "function");
			if (functions) {
				summary.functionTotal += functions.total;
				summary.functionHitsMin += functions.minimum;
				summary.functionHitsMax += functions.maximum;
				if (functions.onlyTotals) summary.functionFilesWithOnlyTotals++;
			} else summary.functionFilesMissingData++;
		}
		return summary;
	});
	const snapshotNote = await catalogSnapshotNote(root);

	const lines = [
		"# Bun coverage baseline",
		"",
		`Generated with Bun ${Bun.version}; source paths are normalized relative to \`${relative(root, root) || "."}\`.`,
		...(snapshotNote ? [snapshotNote] : []),
		"Coverage percentages use the union of executable LCOV records, never an average of suite percentages. Files without LCOV records are excluded from denominators and listed separately.",
		"",
		"| Module | Lines | Functions | Files outside report |",
		"| --- | ---: | ---: | ---: |",
		...modules.map((module) => {
			const lineNote = module.lineFilesMissingData
				? `${module.lineFilesMissingData} loaded ${module.lineFilesMissingData === 1 ? "file lacks" : "files lack"} line records`
				: "";
			const functionNote = module.functionFilesMissingData
				? `${module.functionFilesMissingData} loaded ${module.functionFilesMissingData === 1 ? "file lacks" : "files lack"} function counts`
				: module.functionFilesWithOnlyTotals
					? `${module.functionFilesWithOnlyTotals} files have FNF/FNH only`
					: "";
			return `| ${module.name} | ${formatMetric(module.lineHitsMin, module.lineHitsMax, module.lineTotal, lineNote)} | ${formatMetric(module.functionHitsMin, module.functionHitsMax, module.functionTotal, functionNote)} | ${module.filesOutsideReport.length} |`;
		}),
		"",
		`Function coverage is an interval where multiple suites report the same source file but LCOV has no \`FN\`/\`FNDA\` names. Bun ${Bun.version} emits \`FNF\`/\`FNH\` totals in the observed reports, so the exact union cannot be recovered in those cases; the report shows the mathematically possible range instead of summing or averaging suite percentages.`,
		"",
		"## Ten highest-priority coverage gaps",
		"",
		"Triage order: unmeasured crawler control paths and API handlers first, then other unmeasured files, then measured files with the most uncovered executable lines. This is a review order, not a coverage score.",
		"",
		"| Rank | File | Module | Measurement |",
		"| ---: | --- | --- | --- |",
	];

	type Gap = {
		path: string;
		module: string;
		detail: string;
		priority: number;
		missed: number;
	};
	const gaps: Gap[] = [];
	for (const module of modules) {
		for (const path of module.files) {
			const records = coverageBySource.get(path);
			if (!records) {
				gaps.push({
					path,
					module: module.name,
					detail: "not present in LCOV (not loaded or unmeasured)",
					priority: isCriticalEntry(path) ? 0 : 1,
					missed: 0,
				});
				continue;
			}
			const lineRange = metricRange(records, "line");
			if (!lineRange) {
				gaps.push({
					path,
					module: module.name,
					detail: "loaded, but no usable DA/LF/LH line data",
					priority: 2,
					missed: 0,
				});
			} else if (lineRange.minimum < lineRange.total) {
				gaps.push({
					path,
					module: module.name,
					detail: `${lineRange.total - lineRange.maximum}–${lineRange.total - lineRange.minimum} uncovered executable lines`,
					priority: 3,
					missed: lineRange.total - lineRange.minimum,
				});
			}
		}
	}
	gaps.sort(
		(left, right) =>
			left.priority - right.priority ||
			right.missed - left.missed ||
			left.path.localeCompare(right.path),
	);
	const topGaps = gaps.slice(0, 10);
	if (!topGaps.length)
		lines.push(
			"| — | No line gaps detected in the measured source inventory | — | — |",
			"",
		);
	else
		for (const [index, gap] of topGaps.entries())
			lines.push(
				`| ${index + 1} | \`${gap.path}\` | ${gap.module} | ${gap.detail} |`,
			);

	lines.push(
		"",
		"## Initial thresholds",
		"",
		"Use each module's observed lower bound rounded down to the nearest 5 percentage points. Treat these as non-regression gates for measured files only; do not lower thresholds when new files are missing from LCOV.",
		"",
		"| Module | Lines | Functions |",
		"| --- | ---: | ---: |",
	);
	for (const module of modules) {
		const lineThreshold =
			module.lineTotal && !module.lineFilesMissingData
				? `${Math.floor((module.lineHitsMin / module.lineTotal) * 20) * 5}%`
				: "defer";
		const functionThreshold =
			module.functionTotal && !module.functionFilesMissingData
				? `${Math.floor((module.functionHitsMin / module.functionTotal) * 20) * 5}%${module.functionHitsMin !== module.functionHitsMax ? " (lower bound)" : ""}`
				: "defer";
		lines.push(`| ${module.name} | ${lineThreshold} | ${functionThreshold} |`);
	}

	lines.push("", "## Files outside LCOV", "");
	for (const module of modules) {
		lines.push(
			`- **${module.name} (${module.filesOutsideReport.length}):** ${module.filesOutsideReport.length ? module.filesOutsideReport.map((path) => `\`${path}\``).join(", ") : "none"}`,
		);
	}
	lines.push(
		"",
		"## Measurement limits",
		"",
		"- Subprocess-only execution is not merged into a parent LCOV profile. `crawler/test/cli.test.ts` launches `dist/cli.js`; `ui/src/lib/prepareCatalog.test.ts` runs `ui/scripts/prepare-catalog.mjs`; and `ui/scripts/benchmark-catalog-memory.test.mjs` launches its benchmark script. In-process imports still count, but child-only branches do not. These children use Bun's `process.execPath`; generated `dist/**` files are excluded from production source.",
		"- Playwright browser tests are not instrumented by these Bun test-runner commands, so browser-only execution is outside this baseline.",
		"- Branch coverage is not included. Missing `DA`, `FNF`, or `FNH` data is reported as unavailable; it is never filled with guessed totals.",
		"",
	);
	return { markdown: `${lines.join("\n")}\n`, modules };
}

async function summarizeSuiteReports(
	root: string,
	paths: string[],
): Promise<string> {
	const reports = [];
	for (const path of paths) {
		const contents = await readFile(resolve(root, path), "utf8");
		const records = parseLcov(path, contents);
		const executableLines = records.reduce(
			(sum, record) => sum + (record.lineTotal ?? record.lines.length),
			0,
		);
		const coveredLines = records.reduce(
			(sum, record) =>
				sum +
				(record.lineHits ?? record.lines.filter(({ hits }) => hits > 0).length),
			0,
		);
		reports.push({
			path,
			sourceFiles: records.length,
			executableLines,
			coveredLines,
		});
	}
	return [
		"## Bun coverage",
		"",
		"| LCOV report | Source files | Lines covered |",
		"| --- | ---: | ---: |",
		...reports.map(
			(report) =>
				`| \`${report.path}\` | ${report.sourceFiles} | ${report.coveredLines}/${report.executableLines} (${percentage(report.coveredLines, report.executableLines)}) |`,
		),
		"",
	].join("\n");
}

async function main() {
	const args = Bun.argv.slice(2);
	const rootIndex = args.indexOf("--root");
	const root = resolve(rootIndex >= 0 ? args[rootIndex + 1] : defaultRoot);
	if (rootIndex >= 0) args.splice(rootIndex, 2);
	const aggregate = args.includes("--aggregate");
	const writeIndex = args.indexOf("--write");
	const writePath = writeIndex >= 0 ? args[writeIndex + 1] : undefined;
	if (writeIndex >= 0) args.splice(writeIndex, 2);
	const paths = args.filter((argument) => argument !== "--aggregate");
	if (!aggregate && !paths.length)
		throw new Error(
			"Pass LCOV paths, or use --aggregate to summarize all workspace reports.",
		);

	const markdown = aggregate
		? (
				await buildAggregateReport(
					root,
					await Promise.all(
						reportPaths.map(async (path) => ({
							path,
							contents: await readFile(resolve(root, path), "utf8"),
						})),
					),
				)
			).markdown
		: await summarizeSuiteReports(rootIndex >= 0 ? root : process.cwd(), paths);
	console.log(markdown);
	if (writePath) await writeFile(resolve(root, writePath), markdown, "utf8");
	const summaryPath = process.env.GITHUB_STEP_SUMMARY;
	if (summaryPath) await appendFile(summaryPath, markdown, "utf8");
}

if (import.meta.main) {
	try {
		await main();
	} catch (error) {
		console.error(error instanceof Error ? error.message : error);
		process.exitCode = 1;
	}
}
