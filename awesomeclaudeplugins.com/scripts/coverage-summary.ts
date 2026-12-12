import { appendFile, readFile } from "node:fs/promises";

const dataRecordPattern = /^DA:(\d+),(\d+)(?:,.*)?$/;
const lineBreakPattern = /\r?\n/;

type SourceRecord = {
	source: string;
	executableLines: number;
	coveredLines: number;
};

type Report = {
	path: string;
	sourceFiles: number;
	executableLines: number;
	coveredLines: number;
};

function startSource(path: string, line: string, current?: SourceRecord): SourceRecord {
	if (current)
		throw new Error(`${path}: source record is missing end_of_record`);
	const source = line.slice(3).trim();
	if (!source)
		throw new Error(`${path}: SF: record has an empty source path`);
	return { source, executableLines: 0, coveredLines: 0 };
}

function addLine(path: string, line: string, current: SourceRecord | undefined, seenLines: Set<number>) {
	if (!current)
		throw new Error(`${path}: DA: record appears before an SF: record`);
	const match = dataRecordPattern.exec(line);
	if (!match) throw new Error(`${path}: malformed DA: record: ${line}`);
	const lineNumber = Number(match[1]);
	if (seenLines.has(lineNumber))
		throw new Error(
			`${path}: duplicate DA: line ${lineNumber} in ${current.source}`,
		);
	seenLines.add(lineNumber);
	current.executableLines++;
	if (Number(match[2]) > 0) current.coveredLines++;
}

function finishSource(path: string, current?: SourceRecord): SourceRecord {
	if (!current)
		throw new Error(`${path}: end_of_record appears without an SF: record`);
	if (current.executableLines === 0)
		throw new Error(`${path}: ${current.source} has no DA: records`);
	return current;
}

function readRecords(path: string, contents: string): SourceRecord[] {
	const records: SourceRecord[] = [];
	let current: SourceRecord | undefined;
	const seenLines = new Set<number>();

	for (const rawLine of contents.split(lineBreakPattern)) {
		const line = rawLine.trim();
		if (!line || line.startsWith("TN:")) continue;

		if (line.startsWith("SF:")) {
			current = startSource(path, line, current);
			seenLines.clear();
		} else if (line.startsWith("DA:")) {
			addLine(path, line, current, seenLines);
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

function parseLcov(path: string, contents: string): Report {
	if (!contents.trim()) throw new Error(`${path}: LCOV report is empty`);
	const records = readRecords(path, contents);
	if (records.length === 0)
		throw new Error(`${path}: no SF: source records found`);

	return {
		path,
		sourceFiles: records.length,
		executableLines: records.reduce(
			(sum, record) => sum + record.executableLines,
			0,
		),
		coveredLines: records.reduce((sum, record) => sum + record.coveredLines, 0),
	};
}

function percentage(covered: number, total: number): string {
	return total ? `${((covered / total) * 100).toFixed(1)}%` : "n/a";
}

async function main() {
	const paths = process.argv.slice(2);
	if (paths.length === 0)
		throw new Error(
			"Pass one or more LCOV report paths to validate and summarize.",
		);

	const reports: Report[] = [];
	for (const path of paths) {
		reports.push(parseLcov(path, await readFile(path, "utf8")));
	}

	const markdown = [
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

	console.log(markdown);
	const summaryPath = process.env.GITHUB_STEP_SUMMARY;
	if (summaryPath) await appendFile(summaryPath, markdown, "utf8");
}

try {
	await main();
} catch (error) {
	console.error(error instanceof Error ? error.message : error);
	process.exitCode = 1;
}
