import type { Database } from 'bun:sqlite'
import { sqlitePragma } from '@awesome-claude-plugins/catalog-snapshot/sqlitePragma'

const schemaVersion = 26

function createSchema(db: Database): void {
  db.exec(`
    CREATE TABLE repositories (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      html_url TEXT UNIQUE,
      stargazers_count INTEGER,
      forks_count INTEGER,
      subscribers_count INTEGER,
      description TEXT,
      owner TEXT,
      owner_url TEXT,
      repo_name TEXT,
      repo_updated TEXT,
      plugins_count INTEGER,
      catalog_updated_at TEXT,
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL
    );
    CREATE TABLE runs (
      run_id TEXT PRIMARY KEY,
      status TEXT NOT NULL CHECK(status IN ('running', 'completed', 'failed', 'published')),
      started_at TEXT NOT NULL,
      heartbeat_at TEXT NOT NULL,
      completed_at TEXT,
      published_at TEXT,
      commit_sha TEXT,
      pending_commit_sha TEXT,
      warning_count INTEGER NOT NULL DEFAULT 0 CHECK(warning_count >= 0),
      last_error TEXT
    );
    CREATE UNIQUE INDEX runs_single_active ON runs(status) WHERE status = 'running';
    CREATE TABLE stats (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      date TEXT NOT NULL UNIQUE,
      size INTEGER NOT NULL CHECK(size >= 0),
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL,
      run_id TEXT UNIQUE REFERENCES runs(run_id)
    );
    CREATE TABLE settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE run_errors (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id TEXT NOT NULL REFERENCES runs(run_id),
      phase TEXT NOT NULL,
      repository_id INTEGER,
      range_start INTEGER,
      range_end INTEGER,
      error_type TEXT NOT NULL,
      retry_count INTEGER NOT NULL DEFAULT 0 CHECK(retry_count >= 0),
      occurred_at TEXT NOT NULL
    );
    CREATE INDEX run_errors_by_run ON run_errors(run_id, id);
    PRAGMA user_version = 1;
  `)
}

function migrateTo2(db: Database): void {
  db.exec(`
    ALTER TABLE runs ADD COLUMN draft_date TEXT;
    ALTER TABLE runs ADD COLUMN draft_id INTEGER CHECK(draft_id > 0);
    ALTER TABLE runs ADD COLUMN draft_size INTEGER CHECK(draft_size >= 0);
    ALTER TABLE runs ADD COLUMN draft_hash TEXT;
    PRAGMA user_version = 2;
  `)
}

function migrateTo3(db: Database): void {
  const pending = db.prepare('SELECT run_id, status FROM runs WHERE pending_commit_sha IS NOT NULL').all() as {
    run_id: string
    status: string
  }[]
  const singlePending = pending[0]
  if (pending.length > 1 || (singlePending !== undefined && singlePending.status !== 'completed')) {
    throw new Error('Cannot migrate ambiguous pending Git publication; reconcile the runs before upgrading')
  }
  db.exec(`
    CREATE TABLE publication_lease (
      slot INTEGER PRIMARY KEY CHECK(slot = 1),
      run_id TEXT NOT NULL REFERENCES runs(run_id),
      owner TEXT NOT NULL
    );
    INSERT INTO publication_lease (slot, run_id, owner)
      SELECT 1, run_id, 'migration_recovery' FROM runs WHERE pending_commit_sha IS NOT NULL;
    PRAGMA user_version = 3;
  `)
}

type RepositoryMigrationRow = {
  id: number
  html_url: string
  stargazers_count: number | null
  forks_count: number | null
  subscribers_count: number | null
  description: string | null
  owner: string | null
  owner_url: string | null
  repo_name: string | null
  repo_updated: string | null
  plugins_count: number | null
}

function migrateDuplicateGroup(db: Database, htmlUrl: string): void {
  const rows = db
    .prepare(`
      SELECT id, html_url, stargazers_count, forks_count, subscribers_count, description, owner, owner_url,
             repo_name, repo_updated, plugins_count
      FROM repositories
      WHERE html_url = ? COLLATE NOCASE
      ORDER BY
        ((owner IS NOT NULL) + (repo_name IS NOT NULL) + (owner_url IS NOT NULL) +
         (stargazers_count IS NOT NULL) + (forks_count IS NOT NULL) +
         (subscribers_count IS NOT NULL) + (repo_updated IS NOT NULL) +
         (plugins_count IS NOT NULL)) DESC,
        repo_updated DESC,
        id ASC
    `)
    .all(htmlUrl) as RepositoryMigrationRow[]
  const preferred = rows[0]
  if (!preferred) return
  const keeper = rows.reduce((oldest, row) => (row.id < oldest.id ? row : oldest))

  for (const duplicate of rows) {
    if (duplicate.id === keeper.id) continue
    db.prepare('UPDATE run_errors SET repository_id = ? WHERE repository_id = ?').run(keeper.id, duplicate.id)
    db.prepare('DELETE FROM repositories WHERE id = ?').run(duplicate.id)
  }

  db.prepare(`
    UPDATE repositories SET
      html_url = ?,
      stargazers_count = ?,
      forks_count = ?,
      subscribers_count = ?,
      description = ?,
      owner = ?,
      owner_url = ?,
      repo_name = ?,
      repo_updated = ?,
      plugins_count = ?
    WHERE id = ?
  `).run(
    preferred.html_url,
    preferred.stargazers_count,
    preferred.forks_count,
    preferred.subscribers_count,
    preferred.description,
    preferred.owner,
    preferred.owner_url,
    preferred.repo_name,
    preferred.repo_updated,
    preferred.plugins_count,
    keeper.id,
  )
}

function migrateTo4(db: Database): void {
  const duplicateGroups = db
    .prepare(`
      SELECT html_url
      FROM repositories
      WHERE html_url IS NOT NULL
      GROUP BY html_url COLLATE NOCASE
      HAVING COUNT(*) > 1
    `)
    .all() as { html_url: string }[]

  for (const { html_url: htmlUrl } of duplicateGroups) migrateDuplicateGroup(db, htmlUrl)

  db.exec(`
    CREATE UNIQUE INDEX repositories_html_url_nocase_unique
      ON repositories(html_url COLLATE NOCASE)
      WHERE html_url IS NOT NULL;
    PRAGMA user_version = 4;
  `)
}

function migrateTo5(db: Database): void {
  db.exec(`
    ALTER TABLE repositories ADD COLUMN marketplace_etag TEXT;
    PRAGMA user_version = 5;
  `)
}

function hasColumn(db: Database, name: string): boolean {
  return (sqlitePragma(db, 'table_info(repositories)') as Array<{ name: string }>).some((column) => column.name === name)
}

function migrateTo6(db: Database): void {
  for (const column of ['github_node_id', 'marketplace_oid', 'repository_etag']) {
    if (!hasColumn(db, column)) db.exec(`ALTER TABLE repositories ADD COLUMN ${column} TEXT`)
  }
  sqlitePragma(db, 'user_version = 6')
}

function migrateTo7(db: Database): void {
  if (!hasColumn(db, 'marketplace_parser_version')) {
    db.exec('ALTER TABLE repositories ADD COLUMN marketplace_parser_version INTEGER CHECK(marketplace_parser_version >= 1)')
  }
  sqlitePragma(db, 'user_version = 7')
}

function migrateTo8(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS discovery_ranges (
      root_start INTEGER NOT NULL CHECK(root_start >= 0),
      root_end INTEGER NOT NULL CHECK(root_end >= root_start),
      range_start INTEGER NOT NULL CHECK(range_start >= root_start),
      range_end INTEGER NOT NULL CHECK(range_end >= range_start AND range_end <= root_end),
      PRIMARY KEY (root_start, root_end, range_start, range_end)
    );
    PRAGMA user_version = 8;
  `)
}

function hasRunColumn(db: Database, name: string): boolean {
  return (sqlitePragma(db, 'table_info(runs)') as Array<{ name: string }>).some((column) => column.name === name)
}

function migrateTo9(db: Database): void {
  if (!hasRunColumn(db, 'phase')) {
    db.exec(`
      ALTER TABLE runs ADD COLUMN phase TEXT NOT NULL DEFAULT 'startup'
        CHECK(phase IN ('startup', 'discovery', 'enrichment', 'finalize'))
    `)
  }
  if (!hasRunColumn(db, 'phase_started_at')) db.exec('ALTER TABLE runs ADD COLUMN phase_started_at TEXT')
  if (!hasRunColumn(db, 'phase_total')) {
    db.exec('ALTER TABLE runs ADD COLUMN phase_total INTEGER CHECK(phase_total IS NULL OR phase_total >= 0)')
  }
  if (!hasRunColumn(db, 'phase_processed')) {
    db.exec('ALTER TABLE runs ADD COLUMN phase_processed INTEGER NOT NULL DEFAULT 0 CHECK(phase_processed >= 0)')
  }
  db.exec(`
    UPDATE runs SET phase = 'finalize' WHERE status != 'running';
    PRAGMA user_version = 9;
  `)
}

function migrateTo10(db: Database): void {
  if (!hasRunColumn(db, 'phase')) {
    db.exec(`
      ALTER TABLE runs ADD COLUMN phase TEXT NOT NULL DEFAULT 'startup'
        CHECK(phase IN ('startup', 'discovery', 'enrichment', 'finalize'))
    `)
  }
  if (!hasRunColumn(db, 'phase_started_at')) db.exec('ALTER TABLE runs ADD COLUMN phase_started_at TEXT')
  if (!hasRunColumn(db, 'phase_total')) {
    db.exec('ALTER TABLE runs ADD COLUMN phase_total INTEGER CHECK(phase_total IS NULL OR phase_total >= 0)')
  }
  if (!hasRunColumn(db, 'phase_processed')) {
    db.exec('ALTER TABLE runs ADD COLUMN phase_processed INTEGER NOT NULL DEFAULT 0 CHECK(phase_processed >= 0)')
  }
  db.exec("UPDATE runs SET phase = 'finalize' WHERE status != 'running'")

  if (!hasColumn(db, 'marketplace_failed_oid')) db.exec('ALTER TABLE repositories ADD COLUMN marketplace_failed_oid TEXT')
  if (!hasColumn(db, 'marketplace_failed_parser_version')) {
    db.exec('ALTER TABLE repositories ADD COLUMN marketplace_failed_parser_version INTEGER CHECK(marketplace_failed_parser_version >= 1)')
  }
  sqlitePragma(db, 'user_version = 10')
}

function migrateTo11(db: Database): void {
  if (hasColumn(db, 'plugins_count')) {
    if (hasColumn(db, 'marketplace_etag')) {
      db.exec(`
        UPDATE repositories
        SET plugins_count = NULL, marketplace_etag = NULL
        WHERE plugins_count IS NOT NULL
      `)
    } else {
      db.exec('UPDATE repositories SET plugins_count = NULL WHERE plugins_count IS NOT NULL')
    }
  }
  sqlitePragma(db, 'user_version = 11')
}

function migrateTo12(db: Database): void {
  db.exec(`
    ALTER TABLE discovery_ranges RENAME TO discovery_ranges_v10;
    CREATE TABLE discovery_ranges (
      query_family TEXT NOT NULL,
      root_start INTEGER NOT NULL CHECK(root_start >= 0),
      root_end INTEGER NOT NULL CHECK(root_end >= root_start),
      range_start INTEGER NOT NULL CHECK(range_start >= root_start),
      range_end INTEGER NOT NULL CHECK(range_end >= range_start AND range_end <= root_end),
      PRIMARY KEY (query_family, root_start, root_end, range_start, range_end)
    );
    INSERT INTO discovery_ranges (query_family, root_start, root_end, range_start, range_end)
      SELECT 'marketplace_filename_path', root_start, root_end, range_start, range_end
      FROM discovery_ranges_v10;
    DROP TABLE discovery_ranges_v10;
    ALTER TABLE run_errors ADD COLUMN query_family TEXT;
    PRAGMA user_version = 12;
  `)
}

function migrateTo13(db: Database): void {
  if (hasColumn(db, 'plugins_count')) {
    if (hasColumn(db, 'marketplace_etag')) {
      db.exec('UPDATE repositories SET plugins_count = NULL, marketplace_etag = NULL WHERE plugins_count IS NOT NULL')
    } else {
      db.exec('UPDATE repositories SET plugins_count = NULL WHERE plugins_count IS NOT NULL')
    }
  }
  sqlitePragma(db, 'user_version = 13')
}

function migrateTo14(db: Database): void {
  if (!hasColumn(db, 'catalog_updated_at')) db.exec('ALTER TABLE repositories ADD COLUMN catalog_updated_at TEXT')
  db.exec(`
    UPDATE repositories
    SET catalog_updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
    WHERE catalog_updated_at IS NULL;

    CREATE TRIGGER IF NOT EXISTS repositories_catalog_timestamp_after_insert
    AFTER INSERT ON repositories
    WHEN NEW.catalog_updated_at IS NULL
    BEGIN
      UPDATE repositories
      SET catalog_updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
      WHERE id = NEW.id;
    END;

    CREATE TRIGGER IF NOT EXISTS repositories_catalog_timestamp_after_update
    AFTER UPDATE OF stargazers_count, forks_count, subscribers_count, description, owner, repo_name, plugins_count
    ON repositories
    WHEN OLD.stargazers_count IS NOT NEW.stargazers_count
      OR OLD.forks_count IS NOT NEW.forks_count
      OR OLD.subscribers_count IS NOT NEW.subscribers_count
      OR OLD.description IS NOT NEW.description
      OR OLD.owner IS NOT NEW.owner
      OR OLD.repo_name IS NOT NEW.repo_name
      OR OLD.plugins_count IS NOT NEW.plugins_count
    BEGIN
      UPDATE repositories
      SET catalog_updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
      WHERE id = NEW.id;
    END;

    PRAGMA user_version = 14;
  `)
}

function migrateTo15(db: Database): void {
  if (!hasColumn(db, 'plugins_json')) db.exec('ALTER TABLE repositories ADD COLUMN plugins_json TEXT')
  // Plugin descriptions are part of the public catalog and must advance its sitemap lastmod.
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS repositories_plugin_summary_timestamp_after_update
    AFTER UPDATE OF plugins_json ON repositories
    WHEN OLD.plugins_json IS NOT NEW.plugins_json
    BEGIN
      UPDATE repositories
      SET catalog_updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
      WHERE id = NEW.id;
    END;
  `)
  sqlitePragma(db, 'user_version = 15')
}

/** Preserve existing discovery times while adding nullable GitHub metadata. */
function migrateTo16(db: Database): void {
  if (!hasColumn(db, 'license')) db.exec('ALTER TABLE repositories ADD COLUMN license TEXT')
  if (!hasColumn(db, 'archived')) db.exec('ALTER TABLE repositories ADD COLUMN archived INTEGER CHECK(archived IN (0, 1))')
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS repositories_metadata_timestamp_after_update
    AFTER UPDATE OF repo_updated, license, archived ON repositories
    WHEN OLD.repo_updated IS NOT NEW.repo_updated OR OLD.license IS NOT NEW.license OR OLD.archived IS NOT NEW.archived
    BEGIN
      UPDATE repositories SET catalog_updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = NEW.id;
    END;
  `)
  sqlitePragma(db, 'user_version = 16')
}

function migrateTo17(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS repository_search_partitions (
      query_version INTEGER NOT NULL CHECK(query_version >= 1),
      query_id TEXT NOT NULL,
      partition_key TEXT NOT NULL,
      date_field TEXT NOT NULL CHECK(date_field IN ('created', 'pushed')),
      date_start TEXT NOT NULL,
      date_end TEXT NOT NULL CHECK(date_end >= date_start),
      status TEXT NOT NULL CHECK(status IN ('pending', 'incomplete', 'complete', 'split')),
      last_attempt_at TEXT,
      last_completed_at TEXT,
      total_count INTEGER NOT NULL DEFAULT 0 CHECK(total_count >= 0),
      pages_fetched INTEGER NOT NULL DEFAULT 0 CHECK(pages_fetched >= 0),
      candidate_count INTEGER NOT NULL DEFAULT 0 CHECK(candidate_count >= 0),
      incomplete_results INTEGER NOT NULL DEFAULT 0 CHECK(incomplete_results IN (0, 1)),
      saturated INTEGER NOT NULL DEFAULT 0 CHECK(saturated IN (0, 1)),
      PRIMARY KEY (query_version, query_id, partition_key)
    );
    -- repository_id deliberately survives enrichment deleting rejected candidates.
    CREATE TABLE IF NOT EXISTS discovery_candidates (
      run_id TEXT NOT NULL REFERENCES runs(run_id),
      repository_id INTEGER NOT NULL,
      source TEXT NOT NULL CHECK(source IN ('code_search', 'repo_search')),
      query_id TEXT NOT NULL,
      PRIMARY KEY (run_id, repository_id, source, query_id)
    );
    PRAGMA user_version = 17;
  `)
}

function migrateTo18(db: Database): void {
  const partitionColumns = sqlitePragma(db, 'table_info(repository_search_partitions)') as Array<{ name: string }>
  if (!partitionColumns.some(({ name }) => name === 'next_page')) {
    db.exec(`
      ALTER TABLE repository_search_partitions ADD COLUMN next_page INTEGER NOT NULL DEFAULT 1
        CHECK(next_page BETWEEN 1 AND 11);
    `)
  }
  sqlitePragma(db, 'user_version = 18')
}

function migrateTo19(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS rejected_repository_candidates (
      html_url TEXT NOT NULL PRIMARY KEY COLLATE NOCASE,
      github_node_id TEXT,
      rejected_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS rejected_repository_candidates_node_id
      ON rejected_repository_candidates(github_node_id) WHERE github_node_id IS NOT NULL;
    PRAGMA user_version = 19;
  `)
}

function migrateTo20(db: Database): void {
  if (hasColumn(db, 'plugins_count')) {
    db.exec(`
      UPDATE repositories
      SET marketplace_etag = NULL, marketplace_oid = NULL
      WHERE plugins_count > 30;
    `)
  }
  sqlitePragma(db, 'user_version = 20')
}

function migrateTo21(db: Database): void {
  if (!hasColumn(db, 'last_health_check_at')) db.exec('ALTER TABLE repositories ADD COLUMN last_health_check_at TEXT')
  db.exec(`
    CREATE INDEX IF NOT EXISTS repositories_health_queue ON repositories(last_health_check_at, id);
    PRAGMA user_version = 21;
  `)
}

function migrateTo22(db: Database): void {
  if (!hasColumn(db, 'manifest_kind'))
    db.exec("ALTER TABLE repositories ADD COLUMN manifest_kind TEXT CHECK(manifest_kind IN ('marketplace', 'standalone-plugin'))")
  if (!hasColumn(db, 'plugin_manifest_etag')) db.exec('ALTER TABLE repositories ADD COLUMN plugin_manifest_etag TEXT')
  if (!hasColumn(db, 'plugin_manifest_parser_version'))
    db.exec('ALTER TABLE repositories ADD COLUMN plugin_manifest_parser_version INTEGER CHECK(plugin_manifest_parser_version >= 1)')
  const columns = sqlitePragma(db, 'table_info(rejected_repository_candidates)') as Array<{ name: string }>
  if (!columns.some(({ name }) => name === 'eligibility_version'))
    db.exec('ALTER TABLE rejected_repository_candidates ADD COLUMN eligibility_version INTEGER NOT NULL DEFAULT 1')
  // Legacy fixtures can already contain the v22 trigger; remove it before the
  // provenance backfill so existing catalog timestamps are not advanced.
  db.exec('DROP TRIGGER IF EXISTS repositories_manifest_kind_timestamp_after_update')
  // Pre-v22 manifests were marketplaces. Pending rows remain unknown until enriched.
  // Very old imported schemas may not yet have plugins_count.
  if (hasColumn(db, 'plugins_count'))
    db.exec("UPDATE repositories SET manifest_kind = 'marketplace' WHERE manifest_kind IS NULL AND plugins_count IS NOT NULL")
  db.exec(`CREATE TRIGGER IF NOT EXISTS repositories_manifest_kind_timestamp_after_update
    AFTER UPDATE OF manifest_kind ON repositories WHEN OLD.manifest_kind IS NOT NEW.manifest_kind
    BEGIN UPDATE repositories SET catalog_updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = NEW.id; END;`)
  sqlitePragma(db, 'user_version = 22')
}

function hasArtifactPubColumn(db: Database, name: string): boolean {
  return (sqlitePragma(db, 'table_info(artifact_publications)') as Array<{ name: string }>).some((column) => column.name === name)
}

function migrateTo23(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS artifact_publications (
      run_id TEXT PRIMARY KEY REFERENCES runs(run_id),
      snapshot_id TEXT NOT NULL,
      catalog_fingerprint TEXT NOT NULL,
      artifact_sha256 TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('prepared', 'uploaded', 'failed')),
      byte_size INTEGER NOT NULL CHECK(byte_size >= 0),
      artifact_path TEXT,
      diagnostic_code TEXT,
      prepared_at TEXT NOT NULL,
      uploaded_at TEXT
    );
    CREATE INDEX IF NOT EXISTS artifact_publications_state ON artifact_publications(state);
    PRAGMA user_version = 23;
  `)
}

function migrateTo24(db: Database): void {
  if (!hasArtifactPubColumn(db, 'artifact_url')) db.exec('ALTER TABLE artifact_publications ADD COLUMN artifact_url TEXT')
  if (!hasArtifactPubColumn(db, 'release_pointer')) db.exec('ALTER TABLE artifact_publications ADD COLUMN release_pointer TEXT')
  db.exec('PRAGMA user_version = 24;')
}

function hasRepoColumn(db: Database, name: string): boolean {
  return (sqlitePragma(db, 'table_info(repositories)') as Array<{ name: string }>).some((column) => column.name === name)
}

function migrateTo25(db: Database): void {
  if (!hasRepoColumn(db, 'blocked_at')) db.exec('ALTER TABLE repositories ADD COLUMN blocked_at TEXT')
  if (!hasRepoColumn(db, 'blocked_reason')) db.exec('ALTER TABLE repositories ADD COLUMN blocked_reason TEXT')
  db.exec(`
    CREATE INDEX IF NOT EXISTS repositories_blocked_at ON repositories(blocked_at) WHERE blocked_at IS NOT NULL;
    PRAGMA user_version = 25;
  `)
}

function migrateTo26(db: Database): void {
  if (!hasRepoColumn(db, 'pending_since')) db.exec('ALTER TABLE repositories ADD COLUMN pending_since TEXT')
  if (!hasRepoColumn(db, 'pending_since_estimated'))
    db.exec(
      'ALTER TABLE repositories ADD COLUMN pending_since_estimated INTEGER NOT NULL DEFAULT 0 CHECK(pending_since_estimated IN (0, 1))',
    )
  if (!hasRepoColumn(db, 'plugin_manifest_failed_etag')) db.exec('ALTER TABLE repositories ADD COLUMN plugin_manifest_failed_etag TEXT')
  if (!hasRepoColumn(db, 'plugin_manifest_failed_parser_version'))
    db.exec(
      'ALTER TABLE repositories ADD COLUMN plugin_manifest_failed_parser_version INTEGER CHECK(plugin_manifest_failed_parser_version >= 1)',
    )
  if (!hasRepoColumn(db, 'plugin_manifest_failed_checked_at'))
    db.exec('ALTER TABLE repositories ADD COLUMN plugin_manifest_failed_checked_at TEXT')

  if (hasRepoColumn(db, 'plugins_count')) {
    // The true entry time of an already-pending legacy row cannot be recovered.
    // Its age is a lower bound starting at this migration, not its discovery date.
    db.exec(`
      UPDATE repositories
      SET pending_since = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), pending_since_estimated = 1
      WHERE plugins_count IS NULL AND pending_since IS NULL;
      CREATE TRIGGER IF NOT EXISTS repositories_pending_since_after_insert
      AFTER INSERT ON repositories WHEN NEW.plugins_count IS NULL
      BEGIN
        UPDATE repositories SET
          pending_since = CASE WHEN julianday(NEW.createdAt) IS NOT NULL THEN NEW.createdAt
            ELSE strftime('%Y-%m-%dT%H:%M:%fZ', 'now') END,
          pending_since_estimated = CASE WHEN julianday(NEW.createdAt) IS NULL THEN 1 ELSE 0 END
        WHERE id = NEW.id;
      END;
      CREATE TRIGGER IF NOT EXISTS repositories_pending_since_after_update
      AFTER UPDATE OF plugins_count ON repositories
      WHEN (OLD.plugins_count IS NULL) != (NEW.plugins_count IS NULL)
      BEGIN
        UPDATE repositories SET
          pending_since = CASE WHEN NEW.plugins_count IS NULL THEN strftime('%Y-%m-%dT%H:%M:%fZ', 'now') ELSE NULL END,
          pending_since_estimated = 0
        WHERE id = NEW.id;
      END;
    `)
  }
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'run_errors'").get()) {
    db.exec('CREATE INDEX IF NOT EXISTS run_errors_by_repository ON run_errors(repository_id, id)')
  }
  sqlitePragma(db, 'user_version = 26')
}

// Keep the migration sequence explicit while avoiding a growing chain of conditional branches.
const migrations: readonly ((db: Database) => void)[] = [
  migrateTo2,
  migrateTo3,
  migrateTo4,
  migrateTo5,
  migrateTo6,
  migrateTo7,
  migrateTo8,
  migrateTo9,
  migrateTo10,
  migrateTo11,
  migrateTo12,
  migrateTo13,
  migrateTo14,
  migrateTo15,
  migrateTo16,
  migrateTo17,
  migrateTo18,
  migrateTo19,
  migrateTo20,
  migrateTo21,
  migrateTo22,
  migrateTo23,
  migrateTo24,
  migrateTo25,
  migrateTo26,
]

function migrateSchema(db: Database, version: number): void {
  if (version === 0) createSchema(db)
  for (const [index, migrate] of migrations.entries()) {
    if (version < index + 2) migrate(db)
  }
}

export function initializeSchema(db: Database): void {
  const version = sqlitePragma(db, 'user_version', { simple: true }) as number
  if (version > schemaVersion) throw new Error(`Unsupported SQLite schema version: ${version}`)
  if (version === schemaVersion) return
  db.transaction(() => migrateSchema(db, version))()
}
