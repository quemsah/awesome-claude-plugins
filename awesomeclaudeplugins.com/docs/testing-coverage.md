# Bun test coverage

Coverage uses Bun 1.4.5's built-in test runner and is opt-in. From the workspace root, run:

```sh
bun run test:coverage
```

Run coverage for one package from its directory with `bun run test:coverage`. The UI also exposes individual test groups:

```sh
cd ui
bun run test:coverage:unit
bun run test:coverage:catalog-data
bun run test:coverage:scripts
```

The existing UI test groups remain separate: parallel unit tests keep `setupSmallCatalog.ts`, catalog-data tests stay serial, and script tests run independently. Reports go to `ui/coverage/unit`, `ui/coverage/catalog-data`, and `ui/coverage/scripts`.

Crawler coverage builds first, then reports its unit, integration, and `NODE_ENV=development` suites to `crawler/coverage/unit`, `crawler/coverage/integration`, and `crawler/coverage/development`. `catalog-snapshot` writes to `shared/catalog-snapshot/coverage/test`. The root command runs packages sequentially, then measures root scripts and writes the aggregate baseline. CI enforces aggregate line thresholds after complete successful coverage runs; Bun's native per-file thresholds are not used.

`catalog-contract` has no standalone suite; its source appears in the UI and crawler LCOV reports when their in-process tests import it. Crawler CLI tests also launch the built `dist/cli.js` in a separate Bun process. That child process does not contribute to its parent's coverage profile, and `dist/**` stays excluded. The in-process `runCli` tests do contribute coverage for source modules they execute.

The workspace `bunfig.toml` is passed explicitly because Bun resolves configuration from the current working directory. UI additionally has a test-only `bunfig.toml` so Bun 1.4.5 `--parallel` workers running from the UI directory receive the same coverage exclusions. Keep its coverage options aligned with the workspace file. `coverage = false` is intentionally omitted: coverage is disabled by default, and Bun 1.4.5 otherwise silently ignores `--coverage`.

Coverage artifacts are ignored by Git. The UI catalog-data and scripts suites that use the production SQLite snapshot require `bun run prepare:catalog` before running locally; CI prepares the snapshot before tests.

CI validates each expected LCOV file for non-empty content, source (`SF:`) and line (`DA:`) records. The native Bun JUnit reporter records per-suite test counts and reported time (the sum of file times is explicitly labeled when wall time is unavailable). The job summary shows measured line coverage and function coverage when all source records provide `FNF`/`FNH`; otherwise functions are `n/a`. Coverage percentages are not whole-project percentages.

Each job lists tracked JS/TS source files absent from the union of its available LCOV reports. The inventory includes that package's `src` and `scripts` plus both shared packages' `src`, excluding tests, declarations, fixtures and generated output. Shared files can appear in both jobs; these are not global totals. Unmeasured files are not assigned invented executable-line counts. A partial run can include files belonging to suites that did not start. If a test step fails, the summary still reports available data without masking the original failure. A successful test step with an absent or invalid expected report fails reporting. JUnit and LCOV files stay in ignored coverage directories and are not uploaded as workflow artifacts.

## Runtime and memory impact

On a warm Windows run with Bun 1.4.5, the three UI test groups took 63.3 seconds without coverage and 64.7 seconds with coverage (about 2% longer). For the crawler unit suite, one warm run reported 23.35 seconds without coverage and 20.00 seconds with coverage; this variation means the single-run timings do not show a reliable time increase. Sampling the aggregate working set of the Bun test process and its workers every 250 ms showed a peak of 290 MiB without coverage and 447 MiB with coverage (+157 MiB, about 54%). These are local observations from one run per mode, not CI performance guarantees; the memory figures are Windows process working-set samples.

## Aggregate coverage gate

The fixed minimums are in `scripts/coverage-thresholds.json`.

| Scope | Minimum | Source roots | Job |
| --- | ---: | --- | --- |
| Crawler | 85% | `crawler/src`, `crawler/scripts` | crawler |
| Frontend overall | 56.3% (target 75%) | `ui/src` | app |
| Frontend business logic | 85% | `ui/src/lib`, `ui/src/hooks`, `ui/src/schemas`, `ui/src/app/api` | app |
| Shared packages | 90% | both shared package source roots | app |

The gate uses the existing LCOV reports, normalizes paths, restricts to eligible tracked files and unions unique file/line pairs across suites (a line is covered if any suite hits it). The shared gate deliberately uses only the app job's UI and catalog-snapshot reports so it does not depend on cross-job uploads; both shared packages must be represented. Frontend scripts are not frontend application code. Thresholds compare exact counts before display rounding. Missing and zero-hit files are separately reported; unmeasured files do not have known executable line counts and are not independently blocking. Thus the gate is measured-line coverage, not a whole-inventory guarantee. Empty scopes fail closed. Partial test runs preserve existing reporting and do not evaluate the gate; successful steps with missing or malformed reports still fail. Path-skipped jobs do not run the gate.

The first CI run of PR #481 measured 2706/4805 frontend lines (56.316%), 87.2% frontend business logic, 91.9% shared and 88.8% crawler. The frontend overall blocking floor is 56.3% (rounded down), with an explicit 75% target shown in the summary. Increase the floor in a follow-up when meaningful tests reach the target. All other owner-selected thresholds remain blocking. Never lower the floor automatically or change exclusions to pass. No branch protection, function or branch gate, base-commit retest or new runtime dependency is introduced.

## Full merged baseline

Run the full baseline twice from this workspace to check reproducibility:

```sh
bun install --frozen-lockfile
bun run prepare:catalog
bun run test:coverage
# Repeat bun run test:coverage, then compare coverage/summary.md.
```

The root command runs the UI unit, catalog-data, and scripts groups; crawler unit, integration, and development groups; shared catalog-snapshot tests; and the root scripts suite with Bun's native LCOV reporter. It then aggregates the reports into the ignored `coverage/summary.md`. Run `bun run coverage:summary` to regenerate the aggregate from existing reports.

The aggregator normalizes `SF` paths relative to each report's package root and the workspace. It unions `DA` line identities, so a line hit in any group counts once. `LF`/`LH` and `FNF`/`FNH` are validated when present; `FN`/`FNDA` names are used for exact function unions when Bun provides them. Bun 1.4.5 emitted function totals without identities in these reports, so compatible overlaps are reported as mathematically valid lower and upper bounds. Missing `DA` or function counters are called out and excluded from that metric's denominator. A probe confirmed Bun 1.4.5 omits files that tests never load; all inventoried production source files absent from LCOV are listed separately and never assigned guessed line or function counts. Shared source files are attributed only to their own module row.

The measured baseline below used Bun 1.4.5 on 2026-12-12. Percentages use unions of compatible LCOV records, not averages of suite percentages.

| Module | Lines | Functions | Files outside report |
| --- | ---: | ---: | ---: |
| Frontend | 2,706/4,805 (56.3%) | 194–197/280 (69.3–70.4%, bound; 5 files lack counts) | 27 |
| Crawler | 8,282/9,327 (88.8%) | 145/150 (96.7%; 19 files lack counts) | 3 |
| Catalog Contract | 272/277 (98.2%) | 26–27/27 (96.3–100.0%, bound; 1 file lacks counts) | 0 |
| Catalog Snapshot | 724/757 (95.6%) | 15/15 (100.0%; 2 files lack counts) | 0 |
| Scripts | 1,320/1,723 (76.6%) | 128/149 (85.9%; 6 totals-only files) | 7 |

This run used the locally cached and checksum-verified snapshot `crawl-2736f94c-f4a1-4e4f-9ac4-47ebabe28469` (54,236 records). The release pointer is `crawl-06bff4af-e53f-4c2e-beed-229605f442f8` (90,208 records); its 242 MB asset timed out while downloading locally. All coverage suites passed with the cached snapshot, but rerun catalog preparation and coverage before treating this as a fresh-data baseline. Two full coverage runs produced identical measurements; their summary files had the same SHA-256: `af22f87a934fa6601192f087b67b2adbf0d7534db15a33d87e4f9d1750232d49`.

Highest-priority gaps from this run:

1. `crawler/src/logging.ts`
2. `crawler/scripts/audit-standalone-plugins.ts`
3. `crawler/scripts/run-test-coverage.ts`
4. `crawler/scripts/smoke-sqlite.mjs`
5. `crawler/src/fetch.ts`
6. `crawler/src/github/sizeRanges.ts`
7. `ui/scripts/benchmark-catalog-coldstart.mjs`
8. `ui/scripts/benchmark-catalog-memory.mjs`
9. `ui/scripts/benchmark-catalog-search.mjs`
10. `ui/scripts/run-test-groups.ts`

These are triage priorities among uncovered or unmeasured files. The full set of 37 files outside LCOV is in the ignored generated report. Initial non-regression suggestions, rounded down to five percentage points from the observed lower bounds, are Frontend 55% lines, Crawler 85%, Catalog Contract 95%, Catalog Snapshot 95%, and Scripts 75%; defer function thresholds for modules with missing function data. Scripts has an 85% function lower-bound suggestion. These suggestions do not change the separately documented CI gates above.

Child-only execution from `crawler/test/cli.test.ts`, `ui/src/lib/prepareCatalog.test.ts`, and `ui/scripts/benchmark-catalog-memory.test.mjs` is not merged into parent-process LCOV; those children run with Bun's `process.execPath`. Playwright coverage is not measured by these test-runner commands. Branch coverage is unsupported by this baseline.
