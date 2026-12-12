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

The shared catalog contract has standalone `bun test` and `test:coverage` scripts. Run them from the workspace root with `bun run --filter @awesome-claude-plugins/catalog-contract test` and `bun run --filter @awesome-claude-plugins/catalog-contract test:coverage`; its LCOV and JUnit reports go to `shared/catalog-contract/coverage/test`. The root `test:coverage` command includes this suite, and CI includes it in the app coverage summary.

The existing UI test groups remain separate: parallel unit tests keep `setupSmallCatalog.ts`, catalog-data tests stay serial, and script tests run independently. Reports go to `ui/coverage/unit`, `ui/coverage/catalog-data`, and `ui/coverage/scripts`.

Crawler coverage builds first, then reports its unit, integration, and `NODE_ENV=development` suites to `crawler/coverage/unit`, `crawler/coverage/integration`, and `crawler/coverage/development`. `catalog-snapshot` writes to `shared/catalog-snapshot/coverage/test`. The root command runs packages sequentially. CI enforces aggregate line thresholds after complete successful coverage runs; Bun's native per-file thresholds are not used.

The shared catalog contract suite directly tests package-level validation and identity behavior. Its source also appears in the UI and crawler LCOV reports when their in-process tests import it. Crawler CLI tests launch the built `dist/cli.js` in a separate Bun process. That child process does not contribute to its parent's coverage profile, and `dist/**` stays excluded. The in-process `runCli` tests do contribute coverage for source modules they execute.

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
| Crawler | 95% | `crawler/src`, `crawler/scripts` | crawler |
| Frontend overall | 95% | `ui/src` | app |
| Frontend business logic | 95% | `ui/src/lib`, `ui/src/hooks`, `ui/src/schemas`, `ui/src/app/api` | app |
| Shared packages | 95% | both shared package source roots | app |

The gate uses the existing LCOV reports, normalizes paths, restricts to eligible tracked files and unions unique file/line pairs across suites (a line is covered if any suite hits it). The shared gate deliberately uses only the app job's UI, catalog-contract, and catalog-snapshot reports so it does not depend on cross-job uploads; both shared packages must be represented. Frontend scripts are not frontend application code. Thresholds compare exact counts before display rounding. Missing and zero-hit files are separately reported; unmeasured files do not have known executable line counts and are not independently blocking. Thus the gate is measured-line coverage, not a whole-inventory guarantee. Empty scopes fail closed. Partial test runs preserve existing reporting and do not evaluate the gate; successful steps with missing or malformed reports still fail. Path-skipped jobs do not run the gate.

The first CI run of PR #481 measured 2706/4805 frontend lines (56.316%), 87.2% frontend business logic, 91.9% shared and 88.8% crawler. PR #482 subsequently measured 3815/4850 frontend lines (78.7%) and 88.9% frontend business logic with additional SSR and HTTP contract tests. All four scopes require at least 95% measured line coverage. This is the owner-selected target, not a verified current baseline; CI will fail below it. Never lower the floor automatically or change exclusions to pass. No branch protection, function or branch gate, base-commit retest or new runtime dependency is introduced.
