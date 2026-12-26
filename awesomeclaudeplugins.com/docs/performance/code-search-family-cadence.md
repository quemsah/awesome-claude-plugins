# reduce redundant daily Code Search scans

## Goal

Reduce daily Code Search request volume and crawl duration by scheduling two near-duplicate marketplace query families at different cadences, without permanently dropping any discovery source or losing catalog coverage.

This is a planning-only draft. Implement and validate the changes on this branch before requesting review.

## Production evidence (2026-12-19)

The crawl finished in 11h 26m with 102,896 repositories in the catalog. It made 2,634 Code Search HTTP requests, including 261 secondary-rate-limit retries, and fetched 2,373 successful search pages.

| Query family | Pages fetched | Distinct candidates | Exclusive ready repositories | Exclusive newly ready repositories |
|---|---:|---:|---:|---:|
| `marketplace_filename_path` | 867 | 72,999 | 27 | 0 |
| `marketplace_path_literal` | 965 | 72,992 | 21 | 19 |
| `plugin_filename_path` | 541 | 46,359 | 9,973 | 64 |

The two marketplace families shared 72,950 candidate repositories (approximately 99.9% of each family). They are not interchangeable: each produces some exclusive ready repositories, and a single run is not proof of long-term equivalence. Making one supplementary family weekly instead of daily could remove roughly 36–41% of successful Code Search pages on non-weekly runs at this baseline volume. Actual runtime savings must be measured, not assumed.

Evidence: crawler's `crawl.completed`, `github.rate_summary`, and `crawl.discovery_yield` events in Railway; run ID `000dc1e2-c944-46a1-a822-2a0a965ea8be`.

## Implementation requirements

- Inspect `crawler/src/github/searchFamilies.ts`, `crawler/src/crawl/discover.ts`, `crawler/src/crawl/discovery.ts`, `crawler/src/storage/discoveryRanges.ts`, discovery-source/candidate storage, config, CLI, and their tests. Preserve current query syntax, expected-path validation, partition splitting, pagination limits, candidate identity/deduplication and enrichment behavior.
- Select a primary marketplace family using several recent comparable runs, if available. The path-literal family is a reasonable starting hypothesis because it contributed 19 exclusive newly ready repositories in the baseline; do not make a permanent choice based on one run alone.
- Run the primary marketplace and standalone plugin families on every normal discovery run. Run the supplementary marketplace family at least once per seven days (configurable or with a documented stable default). Provide an explicit, safe full-discovery/manual override so operators can run all three families when needed.
- Persist the supplementary family's last successful full coverage timestamp in durable crawler state. The first run with no trustworthy prior state should run the family. Restarting, a failed/partial scan, an open circuit, a rate limit, cancellation or a crash must not falsely advance the success timestamp. Do not lose existing cached size partitions or overwrite incomplete coverage on an intentional skip. Choose and document UTC scheduling semantics and migration behavior.
- Distinguish intentional cadence skips (not due) from actually attempted but incomplete or never attempted due to a failure. Update per-family and overall coverage reports, query/page counts, logs, status and any consumers. Never claim that all configured families were exhaustively searched on a day when one was skipped; keep daily catalog publication safe without treating an intentional skip as a failed discovery.
- Schedule sufficiently valuable daily families before supplementary work when a run is constrained; avoid starvation of standalone discovery or the weekly audit. Preserve the existing circuit breaker and shutdown behavior.
- Continue to retain and refresh previously discovered valid catalog entries. Never delete entries merely because a query family was not executed. Compare daily and weekly unique candidate, newly ready, and exclusive yield; periodically reassess cadence. If overlap changes materially or freshness/coverage regresses, restore the original full-daily schedule.
- Keep this PR limited to discovery-family scheduling and reporting. Do not bundle the adaptive rate limiter or repository-search-budget changes.

## Acceptance criteria and validation

- [ ] Deterministic tests cover first run, subsequent run before due time, seven-day boundary, full override, restart/persisted state, partial/error/cancelled runs, and retrying an overdue family.
- [ ] Existing searches continue to split saturated partitions, validate manifest paths, deduplicate candidates and retain cached range state; scheduled skips issue zero requests for that family.
- [ ] Reporting clearly distinguishes not-due from incomplete and does not inflate coverage or exclusive-yield comparisons based on missing families.
- [ ] Validate daily vs full coverage using replay/fixtures; collect several comparable production runs after a controlled rollout, reporting pages, successful requests, 403/429 retries, discovery duration, unique newly ready entries and exclusive weekly yield. No claim of exact speedup until measured.
- [ ] Document configuration, rollback to all-daily discovery, and the rationale for the preferred primary family. Do not deploy or alter production settings without explicit approval.
- [ ] Run crawler lint, typecheck and unit tests from `awesomeclaudeplugins.com/crawler` (including affected discovery and run-crawl integration/fixture tests as applicable). Keep CI green.

## Rollback and scope

Re-enable all query families every run through the supported override/configuration without removing persisted candidates or partition state. No credential rotation or additional GitHub accounts; comply with existing API limits. This draft contains only a planning document, not a completed implementation.
