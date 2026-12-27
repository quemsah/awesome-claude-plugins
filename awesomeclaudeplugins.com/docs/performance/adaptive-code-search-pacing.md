# adapt Code Search pacing to secondary rate limits

## Goal

Increase successful GitHub Code Search pages per wall-clock hour by reducing secondary rate-limit responses and avoidable retry waits. Optimize effective throughput, not the raw attempted-request rate. Keep a single authorized crawler identity and respect GitHub guidance.

Implementation is available behind a fixed-by-default configuration. Live throughput validation is required before adaptive pacing is enabled in production.

## Production evidence (2026-12-19)

The crawler spent about 11h 26m on its full run. Code Search made 2,634 HTTP requests / 2,373 logical page attempts; all 261 recorded Code Search retries were attributed to secondary rate limiting. Its accumulated rate-budget wait was 27,786,742 ms (7h 43m), including 15,798,063 ms (4h 23m) of recorded retry wait. These are accumulated timing counters, not an additive estimate of wall-clock savings. End-of-run remaining core and GraphQL budgets were 4,870 requests and 4,968 points respectively; this does not prove they were never constrained during the run, but increasing their primary quota is not the first priority for Code Search.

Current `crawler/src/github/rateBudget.ts` enforces 10 Code Search requests per 60 seconds with a fixed 6,200 ms minimum spacing, plus existing response-based defer logic. `crawler/src/github/client.ts` already detects secondary limits, processes Retry-After, applies exponential backoff and implements a Code Search circuit breaker.

Evidence: `github.rate_summary` and `crawl.completed` in Railway, run ID `000dc1e2-c944-46a1-a822-2a0a965ea8be`.

## Implementation requirements

- Audit limiter/client behavior before modifying it. Verify the classification of 403/429 responses, primary remaining/reset headers, Retry-After seconds/date parsing, repeated failure thresholds, timing counter definitions and where sleeps occur. Ensure that reported retry waits are not counted as separate additive savings if already included in budget waits.
- Add a narrowly scoped, configurable pacing strategy for `code_search`. Start conservatively and adapt toward sustainable successful throughput. Comparing fixed intervals of 8, 10 and 12 seconds is an appropriate controlled initial experiment, not a requirement to choose them for production. A simple bounded adaptive increase-on-throttle / slow decrease-on-success policy is acceptable. Document the defaults and thresholds, and retain an explicit fixed-spacing rollback mode.
- Enforce the rolling 10-per-minute primary cap and never reduce spacing below the existing conservative 6.2-second floor unless an independently validated safer policy explicitly permits it; use monotonic/well-tested reservation semantics and bounded backoff. Do not create simultaneous Code Search workers or rotate credentials to evade throttling.
- Respect Retry-After and x-ratelimit-reset deadlines, use at least the documented cooldown when the secondary limit lacks explicit guidance, retain exponential backoff for repeated failures, and suspend/reschedule work safely when the circuit opens. Avoid sending other requests to circumvent a documented or ambiguous cooldown. Keep abort/shutdown and heartbeat handling intact. A successful response should not instantly erase evidence of repeated throttling.
- Measure per-run and, if useful, rolling-window metrics: attempts, successful pages, elapsed wall time, pages/hour, spacing, 403/429/secondary/primary counts, effective retry-wait time, circuit state, incomplete partitions. Do not log secrets or authorization headers. Compare like-for-like search workloads so shorter runs due to skipped queries do not look like improved pacing.
- Leave REST core, Repository Search and GraphQL primary policies unchanged unless a narrowly justified shared-cooldown safety fix is necessary. Preserve fixed test clocks and avoid real sleeps or live API calls in CI.
- Keep this PR restricted to pacing, retry handling/telemetry, and the associated tests. Do not change discovery family cadence or repository-search request budget.

Official guidance: [Search API rate limits](https://docs.github.com/en/rest/search/search#rate-limit), [REST API best practices](https://docs.github.com/en/rest/using-the-rest-api/best-practices-for-using-the-rest-api), [REST API rate limits](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api).

## Acceptance criteria and validation

- [x] Fake-clock tests verify the 10/60-second cap, configurable spacing, adaptation after success/throttle, sufficient cooldown, Retry-After handling, primary reset, bounded retries, circuit-open behavior and abort/shutdown.
- [x] The retry and wait telemetry can distinguish ordinary pacing from throttling without misleading double-counting; all existing limiter and client tests continue to pass.
- [x] Use deterministic replay/simulation for development. Produce a controlled experiment plan with baseline and candidate pacing profiles, identical or normalized workload, results tables and stop conditions. Never intentionally hammer the API to find its abuse threshold.
- [ ] A controlled, authorized rollout demonstrates fewer secondary limits and/or higher successful pages per hour without sacrificing coverage. If not demonstrated, retain the original or safer strategy and report the inconclusive result.
- [x] Run crawler lint, typecheck, unit tests (especially `github/rateBudget.test.ts`, `github/client.test.ts`, discovery and run-crawl tests), and relevant integration/fixture tests. No production config changes or deployments without explicit approval.

## Rollback and scope

Switch back to the original conservative fixed-spacing policy while continuing to honor all primary and secondary limits. The goal is compliant, reliable throughput, not evasion of GitHub protections. The implementation preserves the original fixed spacing as the default.

## Implementation and benchmark

- The default remains `CODE_SEARCH_PACING=fixed` with `CODE_SEARCH_INTERVAL_MS=6200`. Opt in to adaptive mode explicitly. It begins at 10,000 ms unless overridden, increases by 1,500 ms on secondary limits and decreases by 500 ms after 20 complete responses. Spacing stays between 6,200 and 20,000 ms. Primary quotas, circuit breaker, and Retry-After deadlines still apply. Repeated secondary limits in adaptive mode require at least 60/120 seconds of cooldown, and a Code Search secondary cooldown is shared across authenticated API buckets.
- The Code Search rate summary now counts successfully parsed pages, incomplete pages, primary/secondary limit responses and HTTP 403/429 counts (including exhausted retries), effective spacing, and separate blocked vs local pacing waits. Retry wait is an additional diagnostic counter overlapping the blocked wait and is not additive.
- Run a bounded, discovery-only benchmark from the crawler directory using `bun scripts/benchmark-code-search.ts`, with `GITHUB_READ_TOKEN`, `CODE_SEARCH_BENCHMARK_PAGES` (default 240, maximum 500 per profile), and `CODE_SEARCH_BENCHMARK_DEADLINE_UTC` (required, within four hours). Use an isolated Railway service in the same region and ensure the production crawler is idle until the benchmark finishes. No database or publication credentials are needed. The fixed baseline collects query/page pairs from all three discovery families, and the adaptive profile replays those same pairs with the same client and quota state. The benchmark stops on a circuit break or deadline. Inspect `benchmark.phase_completed` in the logs for throughput, throttle counts, incomplete/failed pages and returned candidates.
- Compare complete pages per hour, secondary responses per HTTP request, failed/incomplete pages, and candidate counts. This sample measures pacing, not full index coverage. GitHub results can change between profiles; confirm the selected profile on a complete crawl before changing the default. Roll back by unsetting the pacing variables or selecting the fixed 6,200 ms interval.

Local validation (2026-12-27): crawler lint, typecheck, 957 unit tests and 4 integration tests passed. The live comparison and full-crawl validation remain pending.
