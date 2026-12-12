import { Database } from 'bun:sqlite'
import { afterEach, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { sqlitePragma } from '@awesome-claude-plugins/catalog-snapshot/sqlitePragma'
import { openDatabase } from './db.js'
import { initializeSchema } from './schema.js'

const directories: string[] = []

function database() {
  const directory = mkdtempSync(join(import.meta.dirname, '.schema-'))
  directories.push(directory)
  return openDatabase(join(directory, 'catalog.sqlite'))
}

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

it('upgrades an existing v20 catalog to v21 without resetting marketplace metadata', () => {
  const db = new Database(':memory:')
  try {
    initializeSchema(db)
    db.exec('DROP INDEX IF EXISTS repositories_health_queue')
    const columns = sqlitePragma(db, 'table_info(repositories)') as Array<{ name: string }>
    if (columns.some(({ name }) => name === 'last_health_check_at')) db.exec('ALTER TABLE repositories DROP COLUMN last_health_check_at')
    db.prepare(`
      INSERT INTO repositories (html_url, plugins_count, marketplace_etag, marketplace_oid, createdAt, updatedAt)
      VALUES ('https://github.com/example/large', 75, 'recrawled-etag', 'recrawled-oid', 'before', 'before')
    `).run()
    sqlitePragma(db, 'user_version = 20')
    initializeSchema(db)
    expect(sqlitePragma(db, 'user_version', { simple: true })).toBe(26)
    expect(db.prepare('SELECT html_url, last_health_check_at, marketplace_etag, marketplace_oid FROM repositories').get()).toEqual({
      html_url: 'https://github.com/example/large',
      last_health_check_at: null,
      marketplace_etag: 'recrawled-etag',
      marketplace_oid: 'recrawled-oid',
    })
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'repositories_health_queue'").get()).toEqual({
      name: 'repositories_health_queue',
    })
  } finally {
    db.close(true)
  }
})

it('upgrades a populated #404 v16 catalog without losing its catalog timestamps', () => {
  const db = new Database(':memory:')
  try {
    initializeSchema(db)
    db.prepare(
      'INSERT INTO repositories (html_url, plugins_count, catalog_updated_at, createdAt, updatedAt, license, archived, repo_updated, plugins_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      'https://github.com/example/older-marketplace',
      2,
      '2026-01-01T00:00:00.000Z',
      'before',
      'before',
      'MIT',
      1,
      '2026-01-01T01:00:00Z',
      '[{"name":"sample-plugin"}]',
    )
    db.exec(
      'DROP TABLE discovery_candidates; DROP TABLE repository_search_partitions; DROP TABLE rejected_repository_candidates; PRAGMA user_version = 16;',
    )
    initializeSchema(db)
    expect(sqlitePragma(db, 'user_version', { simple: true })).toBe(26)
    expect(
      db.prepare('SELECT catalog_updated_at, plugins_count, license, archived, repo_updated, plugins_json FROM repositories').get(),
    ).toEqual({
      catalog_updated_at: '2026-01-01T00:00:00.000Z',
      plugins_count: 2,
      license: 'MIT',
      archived: 1,
      repo_updated: '2026-01-01T01:00:00Z',
      plugins_json: '[{"name":"sample-plugin"}]',
    })
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'repository_search_partitions'").get()).toEqual({
      name: 'repository_search_partitions',
    })
    expect(
      (sqlitePragma(db, 'table_info(repository_search_partitions)') as Array<{ name: string }>).some(({ name }) => name === 'next_page'),
    ).toBe(true)
  } finally {
    db.close(true)
  }
})

it('persists rejected candidates across reopened database connections and migration from v18', () => {
  const db = new Database(':memory:')
  try {
    initializeSchema(db)
    db.exec('DROP TABLE rejected_repository_candidates; PRAGMA user_version = 18;')
    initializeSchema(db)
    db.prepare('INSERT INTO rejected_repository_candidates (html_url, github_node_id, rejected_at) VALUES (?, ?, ?)').run(
      'https://github.com/example/rejected',
      'node-rejected',
      '2026-10-30T12:00:00Z',
    )
    initializeSchema(db)
    expect(sqlitePragma(db, 'user_version', { simple: true })).toBe(26)
    expect(db.prepare('SELECT github_node_id FROM rejected_repository_candidates').get()).toEqual({
      github_node_id: 'node-rejected',
    })
  } finally {
    db.close(true)
  }
})

it('upgrades v13 without changing Code Search checkpoints or existing enrichment', () => {
  const db = new Database(':memory:')
  try {
    initializeSchema(db)
    db.exec(`
      DROP TABLE IF EXISTS discovery_candidates;
      DROP TABLE IF EXISTS repository_search_partitions;
      INSERT INTO discovery_ranges VALUES ('marketplace_filename_path', 0, 400000, 0, 50);
      INSERT INTO discovery_ranges VALUES ('marketplace_path_literal', 0, 400000, 51, 400000);
      INSERT INTO repositories (html_url, plugins_count, marketplace_etag, createdAt, updatedAt)
        VALUES ('https://github.com/example/catalog', 3, 'etag', 'before', 'before');
      PRAGMA user_version = 13;
    `)
    initializeSchema(db)
    expect(sqlitePragma(db, 'user_version', { simple: true })).toBe(26)
    expect(db.prepare('SELECT * FROM discovery_ranges ORDER BY query_family').all()).toEqual([
      { query_family: 'marketplace_filename_path', root_start: 0, root_end: 400000, range_start: 0, range_end: 50 },
      { query_family: 'marketplace_path_literal', root_start: 0, root_end: 400000, range_start: 51, range_end: 400000 },
    ])
    expect(db.prepare('SELECT plugins_count, marketplace_etag FROM repositories').get()).toEqual({
      plugins_count: 3,
      marketplace_etag: 'etag',
    })
  } finally {
    db.close(true)
  }
})

it('adds a page cursor to existing v17 repository search partitions without resetting coverage', () => {
  const db = new Database(':memory:')
  try {
    initializeSchema(db)
    db.exec(`
      DROP TABLE repository_search_partitions;
      CREATE TABLE repository_search_partitions (
        query_version INTEGER NOT NULL,
        query_id TEXT NOT NULL,
        partition_key TEXT NOT NULL,
        date_field TEXT NOT NULL,
        date_start TEXT NOT NULL,
        date_end TEXT NOT NULL,
        status TEXT NOT NULL,
        last_attempt_at TEXT,
        last_completed_at TEXT,
        total_count INTEGER NOT NULL DEFAULT 0,
        pages_fetched INTEGER NOT NULL DEFAULT 0,
        candidate_count INTEGER NOT NULL DEFAULT 0,
        incomplete_results INTEGER NOT NULL DEFAULT 0,
        saturated INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (query_version, query_id, partition_key)
      );
      INSERT INTO repository_search_partitions VALUES (
        2, 'topic_claude_plugin', 'pushed:2026-10-30..2026-10-30', 'pushed',
        '2026-10-30', '2026-10-30', 'incomplete', '2026-10-30T12:00:00Z', NULL,
        291, 1, 100, 0, 0
      );
      PRAGMA user_version = 17;
    `)

    initializeSchema(db)

    expect(sqlitePragma(db, 'user_version', { simple: true })).toBe(26)
    expect(
      db.prepare('SELECT status, total_count, pages_fetched, candidate_count, next_page FROM repository_search_partitions').get(),
    ).toEqual({
      status: 'incomplete',
      total_count: 291,
      pages_fetched: 1,
      candidate_count: 100,
      next_page: 1,
    })
  } finally {
    db.close(true)
  }
})

it('initializes all tables and remains idempotent on reopen', () => {
  const db = database()
  const path = db.filename
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all()
  expect(tables).toEqual([
    { name: 'artifact_publications' },
    { name: 'discovery_candidates' },
    { name: 'discovery_ranges' },
    { name: 'publication_lease' },
    { name: 'rejected_repository_candidates' },
    { name: 'repositories' },
    { name: 'repository_search_partitions' },
    { name: 'run_errors' },
    { name: 'runs' },
    { name: 'settings' },
    { name: 'stats' },
  ])
  expect(sqlitePragma(db, 'user_version', { simple: true })).toBe(26)
  const columns = db.prepare('PRAGMA table_info(repositories)').all() as Array<{ name: string }>
  expect(columns.map((row) => row.name)).toEqual(
    expect.arrayContaining([
      'github_node_id',
      'marketplace_oid',
      'repository_etag',
      'marketplace_etag',
      'marketplace_parser_version',
      'marketplace_failed_oid',
      'marketplace_failed_parser_version',
      'catalog_updated_at',
      'plugins_json',
      'license',
      'archived',
      'blocked_at',
      'blocked_reason',
    ]),
  )
  const runColumns = db.prepare('PRAGMA table_info(runs)').all() as Array<{ name: string }>
  expect(runColumns.map((row) => row.name)).toEqual(expect.arrayContaining(['phase', 'phase_started_at', 'phase_total', 'phase_processed']))
  db.prepare("INSERT INTO repositories (id, html_url, createdAt, updatedAt) VALUES (400, NULL, '2024-01-01', '2024-01-02')").run()
  db.close(true)

  const reopened = openDatabase(path)
  expect(reopened.prepare('SELECT id, html_url, createdAt, updatedAt FROM repositories').all()).toEqual([
    { id: 400, html_url: null, createdAt: '2024-01-01', updatedAt: '2024-01-02' },
  ])
  reopened.close(true)
})

it('migrates populated v1 runs, imported IDs and historical stats atomically and only once', () => {
  const directory = mkdtempSync(join(import.meta.dirname, '.migration-'))
  directories.push(directory)
  const db = new Database(join(directory, 'catalog.sqlite'))
  try {
    db.exec(`
      CREATE TABLE repositories (id INTEGER PRIMARY KEY, html_url TEXT, createdAt TEXT, updatedAt TEXT);
      CREATE TABLE runs (
        run_id TEXT PRIMARY KEY, status TEXT, started_at TEXT, heartbeat_at TEXT,
        completed_at TEXT, published_at TEXT, commit_sha TEXT, pending_commit_sha TEXT,
        warning_count INTEGER, last_error TEXT
      );
      CREATE TABLE stats (
        id INTEGER PRIMARY KEY, date TEXT UNIQUE, size INTEGER, createdAt TEXT,
        updatedAt TEXT, run_id TEXT
      );
      CREATE TABLE run_errors (
        id INTEGER PRIMARY KEY, run_id TEXT, phase TEXT, repository_id INTEGER,
        range_start INTEGER, range_end INTEGER, error_type TEXT, retry_count INTEGER, occurred_at TEXT
      );
      INSERT INTO repositories VALUES (53000, NULL, 'before', 'after');
      INSERT INTO runs VALUES ('old', 'completed', 'start', 'beat', 'done', NULL, NULL, NULL, 3, NULL);
      INSERT INTO stats VALUES (264, '2024-01-01', 42, 'before', 'after', NULL);
      PRAGMA user_version = 1;
    `)
    initializeSchema(db)
    initializeSchema(db)
    expect(sqlitePragma(db, 'user_version', { simple: true })).toBe(26)
    expect(db.prepare('SELECT id, createdAt FROM repositories').all()).toEqual([{ id: 53000, createdAt: 'before' }])
    expect(db.prepare('SELECT catalog_updated_at FROM repositories WHERE id = 53000').get()).toMatchObject({
      catalog_updated_at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/),
    })
    expect(db.prepare('SELECT id, date, size FROM stats').all()).toEqual([{ id: 264, date: '2024-01-01', size: 42 }])
    expect(db.prepare('SELECT run_id, warning_count, draft_date, draft_id, draft_size, draft_hash FROM runs').all()).toEqual([
      { run_id: 'old', warning_count: 3, draft_date: null, draft_id: null, draft_size: null, draft_hash: null },
    ])
  } finally {
    db.close(true)
  }
})

it('upgrades a populated v2 database without changing drafts or pending commit SHAs', () => {
  const db = database()
  const path = db.filename
  db.prepare(
    "INSERT INTO runs (run_id, status, started_at, heartbeat_at, completed_at, draft_hash, pending_commit_sha) VALUES ('pending', 'completed', 'now', 'now', 'now', ?, ?)",
  ).run('a'.repeat(64), 'b'.repeat(40))
  db.close(true)
  const old = new Database(path)
  old.exec(`
    DROP INDEX repositories_html_url_nocase_unique;
    DROP TABLE publication_lease;
    ALTER TABLE repositories DROP COLUMN marketplace_failed_parser_version;
    ALTER TABLE repositories DROP COLUMN marketplace_failed_oid;
    ALTER TABLE repositories DROP COLUMN marketplace_parser_version;
    ALTER TABLE repositories DROP COLUMN marketplace_etag;
    ALTER TABLE repositories DROP COLUMN repository_etag;
    ALTER TABLE repositories DROP COLUMN marketplace_oid;
    ALTER TABLE repositories DROP COLUMN github_node_id;
    DROP TABLE discovery_ranges;
    ALTER TABLE run_errors DROP COLUMN query_family;
    PRAGMA user_version = 2;
  `)
  old.close(true)
  const migrated = openDatabase(path)
  expect(sqlitePragma(migrated, 'user_version', { simple: true })).toBe(26)
  expect(migrated.prepare("SELECT draft_hash, pending_commit_sha FROM runs WHERE run_id = 'pending'").get()).toEqual({
    draft_hash: 'a'.repeat(64),
    pending_commit_sha: 'b'.repeat(40),
  })
  expect(migrated.prepare('SELECT run_id FROM publication_lease').get()).toEqual({ run_id: 'pending' })
  migrated.close(true)
})

it('upgrades main schema v5 while preserving its marketplace ETag', () => {
  const db = database()
  const path = db.filename
  db.prepare(
    "INSERT INTO repositories (html_url, createdAt, updatedAt) VALUES ('https://github.com/acme/catalog', 'before', 'before')",
  ).run()
  db.prepare('UPDATE repositories SET marketplace_etag = \'W/"marketplace"\'').run()
  db.exec(`
    ALTER TABLE repositories DROP COLUMN marketplace_failed_parser_version;
    ALTER TABLE repositories DROP COLUMN marketplace_failed_oid;
    ALTER TABLE repositories DROP COLUMN marketplace_parser_version;
    ALTER TABLE repositories DROP COLUMN repository_etag;
    ALTER TABLE repositories DROP COLUMN marketplace_oid;
    ALTER TABLE repositories DROP COLUMN github_node_id;
    DROP TABLE discovery_ranges;
    ALTER TABLE run_errors DROP COLUMN query_family;
    PRAGMA user_version = 5;
  `)
  db.close(true)

  const migrated = openDatabase(path)
  expect(sqlitePragma(migrated, 'user_version', { simple: true })).toBe(26)
  expect(migrated.prepare('SELECT marketplace_etag FROM repositories').get()).toEqual({ marketplace_etag: 'W/"marketplace"' })
  expect((sqlitePragma(migrated, 'table_info(repositories)') as Array<{ name: string }>).map((column) => column.name)).toEqual(
    expect.arrayContaining([
      'github_node_id',
      'marketplace_oid',
      'repository_etag',
      'marketplace_parser_version',
      'marketplace_failed_oid',
      'marketplace_failed_parser_version',
    ]),
  )
  migrated.close(true)
})

it('permits multiple absent URLs, but enforces case-insensitive distinct populated URLs and preserves imported IDs', () => {
  const db = database()
  try {
    const insert = db.prepare('INSERT INTO repositories (id, html_url, createdAt, updatedAt) VALUES (?, ?, ?, ?)')
    insert.run(27, null, 'original creation', 'original update')
    insert.run(99, null, 'later', 'later')
    insert.run(101, 'https://github.com/example/repo', 'later', 'later')
    expect(() => insert.run(105, 'https://github.com/example/repo', 'later', 'later')).toThrow(/UNIQUE/)
    expect(() => insert.run(106, 'https://github.com/EXAMPLE/REPO', 'later', 'later')).toThrow(/UNIQUE/)
    db.prepare("INSERT INTO repositories (html_url, createdAt, updatedAt) VALUES ('https://github.com/example/new', 'now', 'now')").run()
    expect(db.prepare('SELECT id, html_url FROM repositories ORDER BY id').all()).toEqual([
      { id: 27, html_url: null },
      { id: 99, html_url: null },
      { id: 101, html_url: 'https://github.com/example/repo' },
      { id: 102, html_url: 'https://github.com/example/new' },
    ])
  } finally {
    db.close(true)
  }
})

it('deduplicates case-variant repository URLs without mixing identity or reviving a stale description', () => {
  const db = database()
  const path = db.filename
  db.exec(`
    DROP INDEX repositories_html_url_nocase_unique;
    ALTER TABLE repositories DROP COLUMN marketplace_failed_parser_version;
    ALTER TABLE repositories DROP COLUMN marketplace_failed_oid;
    ALTER TABLE repositories DROP COLUMN marketplace_parser_version;
    ALTER TABLE repositories DROP COLUMN marketplace_etag;
    ALTER TABLE repositories DROP COLUMN repository_etag;
    ALTER TABLE repositories DROP COLUMN marketplace_oid;
    ALTER TABLE repositories DROP COLUMN github_node_id;
    DROP TABLE discovery_ranges;
    ALTER TABLE run_errors DROP COLUMN query_family;
    PRAGMA user_version = 3;
  `)
  db.prepare(`
    INSERT INTO repositories (
      id, html_url, stargazers_count, forks_count, subscribers_count, description,
      owner, owner_url, repo_name, repo_updated, plugins_count, createdAt, updatedAt
    ) VALUES (
      700, 'https://github.com/Team/Repo', 5, 1, 1, 'stale description',
      'Team', 'https://github.com/Team', 'Repo', '2026-09-22T00:00:00Z', 1, 'old', 'old'
    )
  `).run()
  db.prepare(`
    INSERT INTO repositories (
      id, html_url, stargazers_count, forks_count, subscribers_count, description,
      owner, owner_url, repo_name, repo_updated, plugins_count, createdAt, updatedAt
    ) VALUES (
      701, 'https://github.com/team/repo', 10, 2, 1, NULL,
      'team', 'https://github.com/team', 'repo', '2026-09-23T00:00:00Z', 3, 'new', 'new'
    )
  `).run()
  db.prepare(
    "INSERT INTO runs (run_id, status, started_at, heartbeat_at, completed_at) VALUES ('migration-run', 'completed', 'start', 'beat', 'done')",
  ).run()
  db.prepare(`
    INSERT INTO run_errors (run_id, phase, repository_id, error_type, retry_count, occurred_at)
    VALUES ('migration-run', 'enrich', 701, 'temporary_error', 1, 'now')
  `).run()
  db.close(true)

  const migrated = openDatabase(path)
  expect(sqlitePragma(migrated, 'user_version', { simple: true })).toBe(26)
  expect(
    migrated
      .prepare(
        'SELECT id, html_url, stargazers_count, description, owner, owner_url, repo_name, repo_updated, plugins_count FROM repositories',
      )
      .all(),
  ).toEqual([
    {
      id: 700,
      html_url: 'https://github.com/team/repo',
      stargazers_count: 10,
      description: null,
      owner: 'team',
      owner_url: 'https://github.com/team',
      repo_name: 'repo',
      repo_updated: '2026-09-23T00:00:00Z',
      plugins_count: null,
    },
  ])
  expect(migrated.prepare("SELECT repository_id FROM run_errors WHERE run_id = 'migration-run'").get()).toEqual({
    repository_id: 700,
  })
  expect(() =>
    migrated
      .prepare("INSERT INTO repositories (html_url, createdAt, updatedAt) VALUES ('https://github.com/TEAM/REPO', 'later', 'later')")
      .run(),
  ).toThrow(/UNIQUE/)
  migrated.close(true)
})

it('invalidates cached marketplace counts when upgrading from v10', () => {
  const db = database()
  const path = db.filename
  db.prepare(`
    INSERT INTO repositories (
      html_url, plugins_count, marketplace_oid, marketplace_etag, createdAt, updatedAt
    ) VALUES (
      'https://github.com/acme/catalog', 3, 'marketplace-oid', 'W/"marketplace"', 'before', 'before'
    )
  `).run()
  db.exec(`
    DROP TABLE discovery_ranges;
    CREATE TABLE discovery_ranges (
      root_start INTEGER NOT NULL CHECK(root_start >= 0),
      root_end INTEGER NOT NULL CHECK(root_end >= root_start),
      range_start INTEGER NOT NULL CHECK(range_start >= root_start),
      range_end INTEGER NOT NULL CHECK(range_end >= range_start AND range_end <= root_end),
      PRIMARY KEY (root_start, root_end, range_start, range_end)
    );
    ALTER TABLE run_errors DROP COLUMN query_family;
    PRAGMA user_version = 10;
  `)
  db.close(true)

  const migrated = openDatabase(path)
  expect(sqlitePragma(migrated, 'user_version', { simple: true })).toBe(26)
  expect(
    migrated
      .prepare('SELECT plugins_count, marketplace_oid, marketplace_etag FROM repositories WHERE html_url = ?')
      .get('https://github.com/acme/catalog'),
  ).toEqual({
    plugins_count: null,
    marketplace_oid: 'marketplace-oid',
    marketplace_etag: null,
  })
  migrated.close(true)
})

it('invalidates cached marketplace counts when upgrading from v12', () => {
  const db = database()
  const path = db.filename
  db.prepare(`
    INSERT INTO repositories (
      html_url, plugins_count, marketplace_oid, marketplace_etag, createdAt, updatedAt
    ) VALUES (
      'https://github.com/acme/catalog', 3, 'marketplace-oid', 'W/"marketplace"', 'before', 'before'
    )
  `).run()
  sqlitePragma(db, 'user_version = 12')
  db.close(true)

  const migrated = openDatabase(path)
  try {
    expect(sqlitePragma(migrated, 'user_version', { simple: true })).toBe(26)
    expect(
      migrated
        .prepare('SELECT plugins_count, marketplace_oid, marketplace_etag FROM repositories WHERE html_url = ?')
        .get('https://github.com/acme/catalog'),
    ).toEqual({
      plugins_count: null,
      marketplace_oid: 'marketplace-oid',
      marketplace_etag: null,
    })
  } finally {
    migrated.close(true)
  }
})

it.each([
  [
    'marketplace-retry branch',
    `
      ALTER TABLE runs DROP COLUMN phase_processed;
      ALTER TABLE runs DROP COLUMN phase_total;
      ALTER TABLE runs DROP COLUMN phase_started_at;
      ALTER TABLE runs DROP COLUMN phase;
    `,
  ],
  [
    'main branch',
    `
      ALTER TABLE repositories DROP COLUMN marketplace_failed_parser_version;
      ALTER TABLE repositories DROP COLUMN marketplace_failed_oid;
    `,
  ],
])('upgrades the v9 schema from the %s to v13', (_lineage, schemaChanges) => {
  const db = database()
  const path = db.filename
  db.close(true)
  const legacy = new Database(path)
  legacy.exec(`
    ${schemaChanges}
    DROP TABLE discovery_ranges;
    CREATE TABLE discovery_ranges (
      root_start INTEGER NOT NULL CHECK(root_start >= 0),
      root_end INTEGER NOT NULL CHECK(root_end >= root_start),
      range_start INTEGER NOT NULL CHECK(range_start >= root_start),
      range_end INTEGER NOT NULL CHECK(range_end >= range_start AND range_end <= root_end),
      PRIMARY KEY (root_start, root_end, range_start, range_end)
    );
    ALTER TABLE run_errors DROP COLUMN query_family;
    PRAGMA user_version = 9;
  `)
  legacy.close(true)

  const migrated = openDatabase(path)
  expect(sqlitePragma(migrated, 'user_version', { simple: true })).toBe(26)
  const repositoryColumns = (sqlitePragma(migrated, 'table_info(repositories)') as Array<{ name: string }>).map((column) => column.name)
  expect(repositoryColumns).toEqual(expect.arrayContaining(['marketplace_failed_oid', 'marketplace_failed_parser_version']))
  const runColumns = (sqlitePragma(migrated, 'table_info(runs)') as Array<{ name: string }>).map((column) => column.name)
  expect(runColumns).toEqual(expect.arrayContaining(['phase', 'phase_started_at', 'phase_total', 'phase_processed']))
  migrated.close(true)
})

it('migrates v10 discovery ranges to the current family and leaves old errors unclassified', () => {
  const db = database()
  const path = db.filename
  db.exec(`
    DROP TABLE discovery_ranges;
    CREATE TABLE discovery_ranges (
      root_start INTEGER NOT NULL CHECK(root_start >= 0),
      root_end INTEGER NOT NULL CHECK(root_end >= root_start),
      range_start INTEGER NOT NULL CHECK(range_start >= root_start),
      range_end INTEGER NOT NULL CHECK(range_end >= range_start AND range_end <= root_end),
      PRIMARY KEY (root_start, root_end, range_start, range_end)
    );
    ALTER TABLE run_errors DROP COLUMN query_family;
    PRAGMA user_version = 10;
    INSERT INTO discovery_ranges (root_start, root_end, range_start, range_end)
      VALUES (0, 3, 0, 1), (0, 3, 2, 3);
    INSERT INTO runs (run_id, status, started_at, heartbeat_at)
      VALUES ('old-search', 'completed', 'start', 'beat');
    INSERT INTO run_errors (run_id, phase, error_type, retry_count, occurred_at)
      VALUES ('old-search', 'search', 'temporary-error', 1, 'then');
  `)
  db.close(true)

  const migrated = openDatabase(path)
  try {
    expect(sqlitePragma(migrated, 'user_version', { simple: true })).toBe(26)
    expect(
      migrated
        .prepare('SELECT query_family, root_start, root_end, range_start, range_end FROM discovery_ranges ORDER BY range_start')
        .all(),
    ).toEqual([
      { query_family: 'marketplace_filename_path', root_start: 0, root_end: 3, range_start: 0, range_end: 1 },
      { query_family: 'marketplace_filename_path', root_start: 0, root_end: 3, range_start: 2, range_end: 3 },
    ])
    expect(migrated.prepare("SELECT query_family FROM run_errors WHERE run_id = 'old-search'").get()).toEqual({ query_family: null })
  } finally {
    migrated.close(true)
  }
})

it('preserves stats dates and IDs, and prevents duplicate dates or negative sizes', () => {
  const db = database()
  try {
    const insert = db.prepare('INSERT INTO stats (id, date, size, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?)')
    insert.run(33, '2024-01-01T12:00:00+03:00', 20, 'original', 'updated')
    expect(() => insert.run(34, '2024-01-01T12:00:00+03:00', 21, 'original', 'updated')).toThrow(/UNIQUE/)
    expect(() => insert.run(35, '2024-01-02', -1, 'original', 'updated')).toThrow(/CHECK/)
    expect(db.prepare('SELECT id, date, size, createdAt, updatedAt, run_id FROM stats').get()).toEqual({
      id: 33,
      date: '2024-01-01T12:00:00+03:00',
      size: 20,
      createdAt: 'original',
      updatedAt: 'updated',
      run_id: null,
    })
  } finally {
    db.close(true)
  }
})

it('configures SQLite durability and enforces foreign keys', () => {
  const db = database()
  try {
    expect(sqlitePragma(db, 'journal_mode', { simple: true })).toBe('wal')
    expect(sqlitePragma(db, 'foreign_keys', { simple: true })).toBe(1)
    expect(sqlitePragma(db, 'busy_timeout', { simple: true })).toBeGreaterThanOrEqual(5000)
    expect(() =>
      db
        .prepare(
          "INSERT INTO run_errors (run_id, phase, error_type, retry_count, occurred_at) VALUES ('missing', 'search', 'quota', 0, 'now')",
        )
        .run(),
    ).toThrow(/FOREIGN KEY/)
  } finally {
    db.close(true)
  }
})

it('upgrades populated v15 repository metadata through v16 to v21 without resetting first-seen dates', () => {
  const db = new Database(':memory:')
  try {
    db.exec(`
      CREATE TABLE repositories (
        id INTEGER PRIMARY KEY,
        createdAt TEXT NOT NULL,
        updatedAt TEXT NOT NULL,
        repo_updated TEXT,
        catalog_updated_at TEXT
      );
      INSERT INTO repositories VALUES (1, '2024-01-01T00:00:00.000Z', '2024-01-02T00:00:00.000Z', '2024-01-03T00:00:00Z', '2024-01-04T00:00:00.000Z');
      PRAGMA user_version = 15;
    `)
    initializeSchema(db)
    expect(sqlitePragma(db, 'user_version', { simple: true })).toBe(26)
    expect(db.prepare('SELECT createdAt, repo_updated, license, archived FROM repositories').get()).toEqual({
      createdAt: '2024-01-01T00:00:00.000Z',
      repo_updated: '2024-01-03T00:00:00Z',
      license: null,
      archived: null,
    })
    db.exec("UPDATE repositories SET archived = 1, license = 'MIT'")
    expect(db.prepare('SELECT archived, license FROM repositories').get()).toEqual({ archived: 1, license: 'MIT' })
    expect(db.prepare('SELECT catalog_updated_at FROM repositories').get()).not.toEqual({
      catalog_updated_at: '2024-01-04T00:00:00.000Z',
    })
    initializeSchema(db)
    expect(sqlitePragma(db, 'user_version', { simple: true })).toBe(26)
  } finally {
    db.close(true)
  }
})

it('upgrades v19 to v20 by invalidating marketplace cache for repositories with > 30 plugins', () => {
  const db = new Database(':memory:')
  try {
    initializeSchema(db)
    db.prepare(`
      INSERT INTO repositories (html_url, plugins_count, marketplace_etag, marketplace_oid, createdAt, updatedAt)
      VALUES
        ('https://github.com/example/small', 5, 'etag-small', 'oid-small', 'before', 'before'),
        ('https://github.com/example/large', 45, 'etag-large', 'oid-large', 'before', 'before')
    `).run()
    sqlitePragma(db, 'user_version = 19')
    initializeSchema(db)
    expect(sqlitePragma(db, 'user_version', { simple: true })).toBe(26)

    const small = db.prepare('SELECT marketplace_etag, marketplace_oid FROM repositories WHERE plugins_count = 5').get()
    expect(small).toEqual({ marketplace_etag: 'etag-small', marketplace_oid: 'oid-small' })

    const large = db.prepare('SELECT marketplace_etag, marketplace_oid FROM repositories WHERE plugins_count = 45').get()
    expect(large).toEqual({ marketplace_etag: null, marketplace_oid: null })
  } finally {
    db.close(true)
  }
})

it('upgrades a populated v22 database to v24 creating artifact_publications with all columns', () => {
  const db = new Database(':memory:')
  try {
    initializeSchema(db)
    db.exec(`
      DROP TABLE IF EXISTS artifact_publications;
      PRAGMA user_version = 22;
    `)
    initializeSchema(db)
    expect(sqlitePragma(db, 'user_version', { simple: true })).toBe(26)
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'artifact_publications'").get()
    expect(tables).toEqual({ name: 'artifact_publications' })
    const columns = (sqlitePragma(db, 'table_info(artifact_publications)') as Array<{ name: string }>).map((c) => c.name)
    expect(columns).toEqual([
      'run_id',
      'snapshot_id',
      'catalog_fingerprint',
      'artifact_sha256',
      'state',
      'byte_size',
      'artifact_path',
      'diagnostic_code',
      'prepared_at',
      'uploaded_at',
      'artifact_url',
      'release_pointer',
    ])
  } finally {
    db.close(true)
  }
})

it('upgrades a v23 database missing artifact_url and release_pointer to v24', () => {
  const db = new Database(':memory:')
  try {
    initializeSchema(db)
    // Simulate v23 database that did not have artifact_url and release_pointer
    db.exec(`
      DROP TABLE IF EXISTS artifact_publications;
      CREATE TABLE artifact_publications (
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
      PRAGMA user_version = 23;
    `)
    initializeSchema(db)
    expect(sqlitePragma(db, 'user_version', { simple: true })).toBe(26)
    const columns = (sqlitePragma(db, 'table_info(artifact_publications)') as Array<{ name: string }>).map((c) => c.name)
    expect(columns).toContain('artifact_url')
    expect(columns).toContain('release_pointer')
  } finally {
    db.close(true)
  }
})

it('upgrades a v24 database missing blocked_at and blocked_reason to v25', () => {
  const db = new Database(':memory:')
  try {
    initializeSchema(db)
    db.exec('DROP INDEX IF EXISTS repositories_blocked_at')
    const columns = sqlitePragma(db, 'table_info(repositories)') as Array<{ name: string }>
    if (columns.some(({ name }) => name === 'blocked_at')) db.exec('ALTER TABLE repositories DROP COLUMN blocked_at')
    if (columns.some(({ name }) => name === 'blocked_reason')) db.exec('ALTER TABLE repositories DROP COLUMN blocked_reason')
    db.prepare(`
      INSERT INTO repositories (html_url, plugins_count, createdAt, updatedAt)
      VALUES ('https://github.com/example/repo', 1, 'before', 'before')
    `).run()
    sqlitePragma(db, 'user_version = 24')
    initializeSchema(db)
    expect(sqlitePragma(db, 'user_version', { simple: true })).toBe(26)
    expect(db.prepare('SELECT html_url, blocked_at, blocked_reason FROM repositories').get()).toEqual({
      html_url: 'https://github.com/example/repo',
      blocked_at: null,
      blocked_reason: null,
    })
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'repositories_blocked_at'").get()).toEqual({
      name: 'repositories_blocked_at',
    })
  } finally {
    db.close(true)
  }
})

it('tracks pending entry and exit without treating discovery time as legacy queue age', () => {
  const db = new Database(':memory:')
  try {
    initializeSchema(db)
    db.exec(`
      INSERT INTO repositories (html_url, createdAt, updatedAt)
      VALUES ('https://github.com/example/pending', '2026-04-30T00:00:00.000Z', '2026-04-30T00:00:00.000Z');
    `)
    const pending = () => db.prepare('SELECT pending_since, pending_since_estimated FROM repositories').get()
    expect(pending()).toEqual({ pending_since: '2026-04-30T00:00:00.000Z', pending_since_estimated: 0 })
    db.exec("UPDATE repositories SET plugins_count = 1")
    expect(pending()).toEqual({ pending_since: null, pending_since_estimated: 0 })
    db.exec("UPDATE repositories SET plugins_count = NULL")
    expect(pending()).toEqual({ pending_since: expect.any(String), pending_since_estimated: 0 })
    expect(pending()).not.toEqual({ pending_since: '2026-04-30T00:00:00.000Z', pending_since_estimated: 0 })
    db.exec('UPDATE repositories SET pending_since = NULL; PRAGMA user_version = 25;')
    initializeSchema(db)
    const legacy = pending()
    expect(legacy).toEqual({ pending_since: expect.any(String), pending_since_estimated: 1 })
    db.exec("UPDATE repositories SET updatedAt = 'later'")
    initializeSchema(db)
    expect(pending()).toEqual(legacy)
  } finally {
    db.close(true)
  }
})
