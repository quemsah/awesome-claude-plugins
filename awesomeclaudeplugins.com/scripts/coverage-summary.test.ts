import { expect, test } from "bun:test";
import { missingSources, normalizeSource, parseJunit, parseLcov } from "./coverage-summary";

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
