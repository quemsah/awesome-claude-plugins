# Bun migration on Railway

Keep both services on Railpack and keep the existing root directory `/awesomeclaudeplugins.com`, build/start commands, cron and crawler volume `/data`. Railpack selects Bun from `packageManager` and `.bun-version`. No Docker configuration or service switch is required.

## Required before merging/deploying

- Wait for CI and both catalog A/B jobs to pass. Baseline selects Node only while its `.nvmrc` exists; later comparisons use Bun on both sides.
- Check that the crawler is idle and stop scheduled/manual runs during the cutover. Take a verified backup of the existing `/data` volume and retain the previous successful Railway deployment for rollback.
- Using the currently deployed Node runtime, inspect the existing database read-only (e.g. SQLite CLI or the existing `better-sqlite3` dependency). The following queries must return no rows before switching runtimes:

```sql
SELECT run_id, status, pending_commit_sha FROM runs
WHERE status = 'running' OR pending_commit_sha IS NOT NULL;
SELECT a.run_id, a.state, a.artifact_path, a.artifact_sha256
FROM artifact_publications a JOIN runs r USING (run_id)
WHERE r.status <> 'published';
SELECT run_id FROM publication_lease;
```

Resolve any outstanding publication using the old runtime first. If an artifact must be recovered, preserve its original SQLite file and verify its recorded SHA-256. A logically identical snapshot rebuilt by another SQLite version can have different bytes. Never edit the recorded SHA or disable validation. Do not deploy if outstanding publication state has not been reconciled.
- After deploy, confirm UI catalog API, sitemap and release metrics, crawler schema integrity and volume mount; verify the next crawl/publish and compare actual resource usage. Roll back to the previous deployment if necessary; do not restore a stale database over newer successful writes.
