import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { evaluateGate, mergeLines, missingSources, normalizeSource, parseJunit, parseLcov } from "./coverage-summary";

test("LCOV counts only measured lines and uses available function totals", () => {
	const report = parseLcov("fixture", "SF:src/a.ts\nFNF:2\nFNH:1\nDA:1,1\nDA:2,0\nend_of_record\n");
	expect(report.coveredLines).toBe(1);
	expect(report.executableLines).toBe(2);
	expect(report.functions).toEqual({ covered: 1, total: 2 });
	expect(report.sources).toEqual(["src/a.ts"]);
	expect(parseLcov("fixture", "SF:src/a.ts\nDA:1,1\nend_of_record\n").functions).toBeUndefined();
	expect(() => parseLcov("fixture", "SF:src/a.ts\nDA:1,1\n")).toThrow();
});

test("JUnit totals prefer root counts, including failed and skipped tests", () => {
	expect(parseJunit('<testsuites tests="4" failures="1" errors="0" skipped="1" time="2.5"><testsuite tests="4" /></testsuites>')).toEqual({
		tests: 4, failures: 1, errors: 0, skipped: 1, duration: "2.50 s",
	});
	expect(parseJunit('<testsuites><testsuite tests="2" failures="1" time="0.5"/><testsuite tests="3" time="1"/></testsuites>')).toEqual({
		tests: 5, failures: 1, errors: 0, skipped: 0, duration: "1.50 s (file sum)",
	});
	expect(() => parseJunit("<testsuites>")).toThrow();
	expect(() => parseJunit("<testsuites></testsuites>")).toThrow();
	expect(() => parseJunit('<testsuites tests="1"><testsuite tests="1"></testsuites>')).toThrow();
	expect(() => parseJunit('<testsuites te<!-- comment -->sts="1"></testsuites>')).toThrow();
	expect(() => parseJunit('<testsuites tests="1" tests="2"/>')).toThrow();
	expect(parseJunit('<?xml version="1.0"?><testsuites tests="1" time="0.5"><!-- <testsuite tests="99"/> --><testsuite tests="1"><testcase name="a > b"><failure><![CDATA[</testsuite><testsuite tests="99"/>]]></failure></testcase></testsuite></testsuites>')).toEqual({
		tests: 1, failures: 0, errors: 0, skipped: 0, duration: "0.50 s",
	});
});

test("JUnit accepts Bun nested suites without double counting", () => {
	expect(parseJunit('<testsuites tests="3" time="1"><testsuite tests="3"><testsuite tests="2"/><testcase name="outer"/></testsuite></testsuites>')).toEqual({
		tests: 3, failures: 0, errors: 0, skipped: 0, duration: "1.00 s",
	});
	expect(parseJunit('<testsuites><testsuite tests="3" time="1"><testsuite tests="2" time="0.5"/></testsuite><testsuite tests="1" time="0.2"/></testsuites>')).toEqual({
		tests: 4, failures: 0, errors: 0, skipped: 0, duration: "1.20 s (file sum)",
	});
});

test("inventory excludes tests and declarations and matches cross-package sources", () => {
	const workspace = process.cwd();
	const measured = new Set([
		normalizeSource(workspace, "ui", "src/a.ts"),
		normalizeSource(workspace, "ui", "../shared/catalog-contract/src/index.js"),
	]);
	expect(missingSources([
		"ui/src/a.ts",
		"ui/src/b.tsx",
		"ui/src/a.test.ts",
		"ui/src/types.d.ts",
		"ui/src/test/helper.ts",
		"shared/catalog-contract/src/index.js",
	], measured)).toEqual(["ui/src/b.tsx"]);
});

const lcov = "SF:src/a.ts\nDA:1,1\nend_of_record\n";
const junit = '<testsuites tests="1" failures="1" time="0.1"><testsuite tests="1" failures="1"/></testsuites>';

function runSummary(uiOutcome: string, snapshotOutcome: string, groups: string[], missingJunit = false, contractOutcome = "skipped") {
	const workspace = mkdtempSync(join(tmpdir(), "coverage-summary-"));
	try {
		const summaryPath = join(workspace, "summary.md");
		const git = (args: string[]) => {
			const result = Bun.spawnSync(["git", ...args], { cwd: workspace });
			if (result.exitCode !== 0) throw new Error(result.stderr.toString());
		};
		git(["init", "-q"]);
		mkdirSync(join(workspace, "ui/src"), { recursive: true });
		writeFileSync(join(workspace, "ui/src/a.ts"), "export const a = 1;");
		writeFileSync(join(workspace, "ui/src/b.ts"), "export const b = 2;");
		git(["add", "ui/src"]);
		if (groups.includes("shared/catalog-contract/coverage/test")) {
			mkdirSync(join(workspace, "shared/catalog-contract/src"), { recursive: true });
			writeFileSync(join(workspace, "shared/catalog-contract/src/index.js"), "export const contract = true;");
			git(["add", "shared/catalog-contract/src"]);
		}
		for (const group of groups) {
			const dir = join(workspace, group);
			mkdirSync(dir, { recursive: true });
			const report = group === "shared/catalog-contract/coverage/test"
				? lcov.replace("src/a.ts", "src/index.js")
				: lcov;
			writeFileSync(join(dir, "lcov.info"), report);
			if (!missingJunit) writeFileSync(join(dir, "junit.xml"), junit);
		}
		const result = Bun.spawnSync([process.execPath, join(import.meta.dir, "coverage-summary.ts"), "app"], {
			cwd: workspace,
			env: {
				...process.env,
				UI_COVERAGE_OUTCOME: uiOutcome,
				SNAPSHOT_COVERAGE_OUTCOME: snapshotOutcome,
				CONTRACT_COVERAGE_OUTCOME: contractOutcome,
				GITHUB_STEP_SUMMARY: summaryPath,
			},
		});
		return { exitCode: result.exitCode, summary: readFileSync(summaryPath, "utf8") };
	} finally {
		rmSync(workspace, { recursive: true, force: true });
	}
}

test("app coverage reports the standalone shared catalog contract suite", () => {
	const result = runSummary("skipped", "skipped", ["shared/catalog-contract/coverage/test"], false, "success");
	expect(result.exitCode).toBe(0);
	expect(result.summary).toContain("| shared/catalog-contract/test | 1 total; 1 failed;");
	expect(result.summary).toContain("1/1 (100.0%)");
	expect(result.summary).not.toContain("- shared/catalog-contract/src/index.js");
});

test("failed coverage keeps available reports and marks unstarted suites", () => {
	const result = runSummary("failure", "skipped", ["ui/coverage/unit"]);
	expect(result.exitCode).toBe(0);
	expect(result.summary).toContain("## Bun coverage (partial run)");
	expect(result.summary).toContain("Not evaluated: incomplete test run.");
	expect(result.summary).toContain("| ui/unit | 1 total; 1 failed;");
	expect(result.summary).toContain("| ui/catalog-data | unavailable / not run");
	expect(result.summary).toContain("| shared/catalog-snapshot/test | skipped |");
	expect(result.summary).toContain("1/2");
	expect(result.summary).toContain("- ui/src/b.ts");
	expect(result.summary).not.toContain("- ui/src/a.ts");
});

test("successful coverage with a missing LCOV report fails after writing summary", () => {
	const result = runSummary("success", "skipped", ["ui/coverage/unit", "ui/coverage/catalog-data"]);
	expect(result.exitCode).toBe(1);
	expect(result.summary).toContain("## Bun coverage (partial run)");
	expect(result.summary).toContain("ui/coverage/scripts/lcov.info");
	expect(result.summary).toContain("| ui/unit | 1 total;");
});

test("successful coverage with missing JUnit reports fails but retains LCOV", () => {
	const result = runSummary("success", "skipped", ["ui/coverage/unit", "ui/coverage/catalog-data", "ui/coverage/scripts"], true);
	expect(result.exitCode).toBe(1);
	expect(result.summary).toContain("ui/coverage/unit/junit.xml");
	expect(result.summary).toContain("| ui/unit | unavailable / not run | n/a | 1/1 (100.0%)");
});

test("coverage gate merges unique lines across suites and enforces the exact minimum", () => {
	const merged = new Map<string, Map<number, boolean>>();
	const workspace = process.cwd();
	const lines = Array.from({ length: 20 }, (_, i) => `DA:${i + 1},${i < 16 ? 1 : 0}`).join("\n");
	mergeLines(merged, parseLcov("unit", `SF:src/a.ts\n${lines}\nend_of_record\n`), workspace, "crawler");
	const tracked = ["crawler/src/a.ts", "crawler/src/missing.ts"];
	expect(evaluateGate("crawler", merged, tracked)[0]).toMatchObject({
		counts: { covered: 16, total: 20 }, passed: false, minimum: 95, missing: ["crawler/src/missing.ts"],
	});
	mergeLines(merged, parseLcov("integration", "SF:crawler/src/a.ts\nDA:1,0\nDA:17,1\nend_of_record\n"), workspace, "crawler");
	expect(evaluateGate("crawler", merged, tracked)[0]).toMatchObject({
		counts: { covered: 17, total: 20 }, passed: false,
	});
	mergeLines(merged, parseLcov("development", "SF:src/a.ts\nDA:18,1\nend_of_record\n"), workspace, "crawler");
	expect(evaluateGate("crawler", merged, tracked)[0]).toMatchObject({
		counts: { covered: 18, total: 20 }, passed: false,
	});
	mergeLines(merged, parseLcov("boundary", "SF:src/a.ts\nDA:19,1\nend_of_record\n"), workspace, "crawler");
	expect(evaluateGate("crawler", merged, tracked)[0]).toMatchObject({
		counts: { covered: 19, total: 20 }, passed: true,
	});
});

test("app gates isolate business logic, frontend and shared sources; empty scopes fail", () => {
	const tracked = ["ui/src/lib/a.ts", "ui/src/components/b.tsx", "shared/catalog-contract/src/index.js", "shared/catalog-snapshot/src/index.js"];
	const merged = new Map<string, Map<number, boolean>>([
		["ui/src/lib/a.ts", new Map([[1, true]])],
		["ui/src/components/b.tsx", new Map([[1, false]])],
		["shared/catalog-contract/src/index.js", new Map([[1, true]])],
		["crawler/src/foreign.ts", new Map([[1, true]])],
	]);
	expect(evaluateGate("app", merged, tracked)).toMatchObject([
		{ name: "Frontend overall", minimum: 95, passed: false, counts: { covered: 1, total: 2 } },
		{ name: "Frontend business logic", minimum: 95, passed: true },
		{ name: "Shared packages", minimum: 95, passed: false, hasAllShared: false },
	]);
	merged.set("shared/catalog-snapshot/src/index.js", new Map([[1, true]]));
	expect(evaluateGate("app", merged, tracked)[2]).toMatchObject({ passed: true, counts: { covered: 2, total: 2 } });
	expect(evaluateGate("crawler", new Map(), tracked)[0]).toMatchObject({ passed: false, counts: { total: 0 } });
});

test("all four gates enforce 95% without rounding up", () => {
	const cases = [
		{ job: "crawler" as const, scope: "Crawler", sources: ["crawler/src/a.ts"] },
		{ job: "app" as const, scope: "Frontend overall", sources: ["ui/src/lib/a.ts"] },
		{ job: "app" as const, scope: "Frontend business logic", sources: ["ui/src/lib/a.ts"] },
		{ job: "app" as const, scope: "Shared packages", sources: ["shared/catalog-contract/src/index.js", "shared/catalog-snapshot/src/index.js"] },
	];
	for (const { job, scope, sources } of cases) {
		const linesPerFile = 1000 / sources.length;
		const merged = new Map(sources.map((source, index) => [
			source,
			new Map(Array.from({ length: linesPerFile }, (_, i) => [i + 1, index * linesPerFile + i < 949] as const)),
		]));
		const gate = () => evaluateGate(job, merged, sources).find((result) => result.name === scope);
		expect(gate()).toMatchObject({ minimum: 95, passed: false, counts: { covered: 949, total: 1000 } });
		const lastSource = sources.at(-1);
		if (!lastSource) throw new Error("Missing test source");
		const lastLines = merged.get(lastSource);
		if (!lastLines) throw new Error("Missing test coverage");
		lastLines.set(linesPerFile - 50, true);
		expect(gate()).toMatchObject({ passed: true, counts: { covered: 950, total: 1000 } });
		lastLines.set(linesPerFile - 49, true);
		expect(gate()).toMatchObject({ passed: true, counts: { covered: 951, total: 1000 } });
	}
});
