# improve Repository Search budget and candidate yield

## Goal

Increase relevant new marketplace/standalone-plugin candidates discovered per crawl by making better use of Repository Search's independent API resource category, while preserving the authoritative Code Search discovery path and manifest validation.

This is a planning-only draft. Implement and validate the changes on this branch before requesting review.

## Production evidence (2026-12-19)

| Metric | Code Search | Repository Search |
|---|---:|---:|
| Successful pages fetched | 2,373 | 120 |
| Newly discovered candidate URLs (not accepted plugins) | 503 | 1,492 |
| Distinct candidates | 83,028 | 7,243 |

Repository Search found 5,751 existing URLs in addition to the 1,492 new candidate URLs. The summary contained 432 incomplete partitions, 149 incomplete rolling partitions and warnings about short pages, result-count changes, a request-budget stop, and expired rolling gaps requiring reconciliation. Do not assume every new candidate is a valid plugin or that all accepted entries can be uniquely attributed to this source. The observed coarse candidate yield was higher than Code Search; incremental validated yield and enrichment cost are the real success metrics.

The runtime default `DEFAULT_REPOSITORY_SEARCH_MAX_REQUESTS` in `crawler/src/config.ts` is 120; the completed run fetched all 120 pages. The low-level discovery function has a separate fallback default; inspect actual caller/config usage. Discovery already has eight versioned topic, metadata and README query families; 30-day pushed windows, historical created-date partitions, pagination/checkpoints, fair scheduling and reconciliation mechanisms.

Evidence: `crawl.completed`, `crawl.discovery_yield`, and `github.rate_summary` events, Railway run ID `000dc1e2-c944-46a1-a822-2a0a965ea8be`.

## Implementation requirements

- Inspect `crawler/src/config.ts`, `crawler/src/crawl/discoverRepositories.ts`, `crawler/src/crawl/discovery.ts`, `crawler/src/github/repositorySearchQueries.ts`, partition/checkpoint storage, queue/enrichment code, CLI config wiring and related tests. First verify exactly how `REPOSITORY_SEARCH_MAX_REQUESTS`, `REPOSITORY_SEARCH_ENABLED`, and `RECONCILE_EXPIRED_GAPS` are consumed.
- Evaluate a larger bounded daily Repository Search page/request budget (e.g. 240 or 300 as controlled candidates) versus 120. Keep an explicit override and documented defaults; decide the eventual default from evidence. The budget must not imply a higher per-minute limit: preserve the 30 requests/min primary cap, spacing, response-based throttling and applicable cooldowns. Do not add tokens, accounts, or bypass secondary limits.
- Monitor and improve allocation among topic, metadata, README, fresh rolling windows, historical partitions and expired gaps. Prioritize useful fresh discoveries and fair query rotation while reserving enough work for historical and gap reconciliation. Avoid starvation, infinite rescans and accidental checkpoint resets. Retain the current query definitions initially for comparable experiments; only change them if data supports a separate clearly tested optimization.
- Preserve inclusive date boundaries and partition splitting, saturated/short/incomplete page handling, stable query versions and resume semantics. A budget-exhausted or failed run must resume correctly without advancing coverage past unfinished work. Never falsely mark a partition complete or treat incomplete search as grounds for catalog deletion.
- Deduplicate candidate identities across both discovery sources and across runs; retain provenance/metrics. A candidate is not a publishable plugin until existing manifest/enrichment validation passes. Report marginal newly accepted marketplace/standalone entries attributable to or exclusive to Repository Search, pending queue size/age, rejected candidates, enrichment failure/REST costs and duplicate yield.
- Coordinate the increased discovery volume with enrichment capacity: consider `ENRICHMENT_MAX_PENDING_CANDIDATES`, existing cooldowns and available run time. Do not accept runaway queue growth or consume all refresh capacity. Avoid increasing limits across other phases without measurement and separate justification.
- Keep the existing Code Search path and full catalog validation intact; do not fold in the other two performance PRs (family scheduling or adaptive Code Search pacing).

## Acceptance criteria and validation

- [ ] Tests verify the selected configuration/default, explicit budget override, invalid input handling, budget stopping, persisted resume, historical/rolling fairness, gap reconciliation, saturation/window splits, short-page/count-change handling and source deduplication.
- [ ] Repository Search fetches no more than its configured logical page/request budget; retries remain bounded, counted separately where applicable, and rate-limit policy remains unchanged.
- [ ] Compare 120 with candidate higher budgets using replay/fixtures and a controlled authorized rollout; record successful pages, newly found candidates, actual newly accepted unique repositories, marginal validated yield, requests/min, elapsed time, API retry counts, backlog size/age, and enrichment requests. Determine whether the additional requests deliver useful catalog growth rather than just noise.
- [ ] Preserve truthful incomplete/complete status, source coverage and published catalog validity. A low-yield or queue-regressing experiment is grounds to keep the smaller budget.
- [ ] Document the chosen configuration, safe rollback and interpretation of metrics; run crawler lint, typecheck, unit tests (including config/discovery/enrichment/run-crawl and Repository Search partition tests), and relevant integration/fixture tests. No live production configuration changes/deployments without approval.

## Rollback and scope

Restore `REPOSITORY_SEARCH_MAX_REQUESTS=120` (or the previously configured value), preserving all checkpoints and discovered candidates. Do not rotate credentials or evade GitHub API controls. The draft contains only the planning document; implementation is not complete.
