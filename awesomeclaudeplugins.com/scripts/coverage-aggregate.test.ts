import { describe, expect, it } from "bun:test";
import { fileURLToPath } from "node:url";
import { buildAggregateReport, parseLcov } from "./coverage-aggregate.ts";

const root = fileURLToPath(new URL("..", import.meta.url));

describe("LCOV aggregation", () => {
	it("validates counters and unions duplicate source lines without summing suite percentages", async () => {
		const reports = [
			{
				path: "ui/coverage/unit/lcov.info",
				contents: [
					"SF:src\\lib\\catalogDates.ts",
					"FNF:2",
					"FNH:1",
					"DA:1,1",
					"DA:2,0",
					"LF:2",
					"LH:1",
					"end_of_record",
				].join("\n"),
			},
			{
				path: "ui/coverage/catalog-data/lcov.info",
				contents: [
					"SF:src/lib/catalogDates.ts",
					"FNF:2",
					"FNH:1",
					"DA:1,0",
					"DA:2,1",
					"LF:2",
					"LH:1",
					"end_of_record",
				].join("\n"),
			},
		];
		const { markdown, modules } = await buildAggregateReport(root, reports);

		expect(markdown).toContain(
			"| Frontend | 2/2 (100.0%) | 1–2/2 (50.0%–100.0%; bound); 1 files have FNF/FNH only | ",
		);
		const frontend = modules.find((module) => module.name === "Frontend");
		expect(frontend?.measuredFiles).toBe(1);
		expect(frontend?.lineTotal).toBe(2);
		expect(frontend?.lineHitsMin).toBe(2);
	});

	it("accepts native LCOV function names and checks aggregate fields", () => {
		const [source] = parseLcov(
			"fixture",
			[
				"SF:src/sample.ts",
				"FN:1,first",
				"FN:4,second",
				"FNDA:2,first",
				"FNDA:0,second",
				"FNF:2",
				"FNH:1",
				"DA:1,2",
				"LF:1",
				"LH:1",
				"end_of_record",
			].join("\n"),
		);

		expect(source.functions).toHaveLength(2);
		expect(source.functionTotal).toBe(2);
		expect(source.functionHits).toBe(1);
	});

	it("derives missing aggregate fields from FN/FNDA records", () => {
		const [source] = parseLcov(
			"partial-functions",
			[
				"SF:src/sample.ts",
				"FN:1,first",
				"FNDA:1,first",
				"FNF:1",
				"end_of_record",
			].join("\n"),
		);

		expect(source.functionTotal).toBe(1);
		expect(source.functionHits).toBe(1);
	});

	it("marks a module function metric unavailable when one suite omits function records", async () => {
		const reports = [
			{
				path: "ui/coverage/unit/lcov.info",
				contents: [
					"SF:src/lib/catalogDates.ts",
					"FNF:2",
					"FNH:1",
					"DA:1,1",
					"LF:1",
					"LH:1",
					"end_of_record",
				].join("\n"),
			},
			{
				path: "ui/coverage/scripts/lcov.info",
				contents: [
					"SF:src/lib/catalogDates.ts",
					"DA:1,0",
					"LF:1",
					"LH:0",
					"end_of_record",
				].join("\n"),
			},
		];
		const { modules } = await buildAggregateReport(root, reports);
		const frontend = modules.find((module) => module.name === "Frontend");

		expect(frontend?.lineTotal).toBe(1);
		expect(frontend?.lineHitsMin).toBe(1);
		expect(frontend?.functionTotal).toBe(0);
		expect(frontend?.functionFilesMissingData).toBe(1);
	});

	it("marks a module line metric unavailable when a source record has no line data", async () => {
		const reports = [
			{
				path: "ui/coverage/unit/lcov.info",
				contents: [
					"SF:src/lib/catalogDates.ts",
					"FNF:2",
					"FNH:1",
					"DA:1,1",
					"LF:1",
					"LH:1",
					"end_of_record",
				].join("\n"),
			},
			{
				path: "ui/coverage/scripts/lcov.info",
				contents: [
					"SF:src/lib/catalogDates.ts",
					"FNF:2",
					"FNH:1",
					"end_of_record",
				].join("\n"),
			},
		];
		const { modules } = await buildAggregateReport(root, reports);
		const frontend = modules.find((module) => module.name === "Frontend");

		expect(frontend?.lineTotal).toBe(0);
		expect(frontend?.lineFilesMissingData).toBe(1);
		expect(frontend?.functionTotal).toBe(2);
	});

	it("shows unavailable metrics even when a module has no usable counters", async () => {
		const { markdown } = await buildAggregateReport(root, [
			{
				path: "ui/coverage/unit/lcov.info",
				contents: ["SF:src/lib/catalogDates.ts", "end_of_record"].join("\n"),
			},
		]);

		expect(markdown).toContain(
			"| Frontend | n/a; 1 loaded file lacks line records | n/a; 1 loaded file lacks function counts |",
		);
	});

	it("rejects inconsistent LF/LH and FNF/FNH records", () => {
		expect(() =>
			parseLcov(
				"bad-lines",
				["SF:src/sample.ts", "DA:1,1", "LF:2", "LH:1", "end_of_record"].join(
					"\n",
				),
			),
		).toThrow("LF: count does not match DA:");
		expect(() =>
			parseLcov(
				"bad-functions",
				["SF:src/sample.ts", "FNF:1", "FNH:2", "end_of_record"].join("\n"),
			),
		).toThrow("FNH: exceeds FNF:");
	});
});
