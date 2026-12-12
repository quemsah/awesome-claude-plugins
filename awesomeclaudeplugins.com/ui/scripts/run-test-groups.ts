import { resolve } from 'node:path'

const coverage = Bun.argv.includes('--coverage')
const requestedGroups = Bun.argv.slice(2).filter((argument) => argument !== '--coverage')
const groups = {
  unit: [
    '--parallel',
    '--preload=./src/test/setupSmallCatalog.ts',
    '--path-ignore-patterns=src/app/api/catalog/contract.test.ts',
    '--path-ignore-patterns=src/app/api/catalog/route.test.ts',
    '--path-ignore-patterns=src/lib/catalogFixtureStore.test.ts',
    '--path-ignore-patterns=src/lib/catalogStore.test.ts',
    '--path-ignore-patterns=src/lib/markdownPaths.test.ts',
    '--path-ignore-patterns=src/schemas/catalogData.test.ts',
    '--path-ignore-patterns=src/lib/sqliteEquivalence.test.ts',
    '--path-ignore-patterns=src/lib/sqliteBackendIntegration.test.ts',
    'src',
    './src/app/.well-known/api-catalog/route.test.ts',
  ],
  'catalog-data': [
    '--max-concurrency=1',
    'src/app/api/catalog/contract.test.ts',
    'src/app/api/catalog/route.test.ts',
    'src/lib/catalogFixtureStore.test.ts',
    'src/lib/catalogStore.test.ts',
    'src/lib/markdownPaths.test.ts',
    'src/schemas/catalogData.test.ts',
    'src/lib/sqliteEquivalence.test.ts',
    'src/lib/sqliteBackendIntegration.test.ts',
  ],
  scripts: ['scripts'],
} as const

const selectedGroups = requestedGroups.length ? requestedGroups : Object.keys(groups)
for (const group of selectedGroups) {
  if (!Object.hasOwn(groups, group)) {
    console.error(`Unknown test group: ${group}. Use unit, catalog-data, or scripts.`)
    process.exit(2)
  }
}

const packageRoot = resolve(import.meta.dir, '..')
const configPath = resolve(packageRoot, '../bunfig.toml')

for (const group of selectedGroups as (keyof typeof groups)[]) {
  console.log(`\nRunning UI ${group} tests${coverage ? ' with coverage' : ''}`)
  const coverageArgs = coverage
    ? [
        '--coverage',
        '--coverage-reporter=lcov',
        `--coverage-dir=coverage/${group}`,
        '--reporter=junit',
        '--reporter-junit-suites=flat',
        `--reporter-outfile=coverage/${group}/junit.xml`,
      ]
    : []
  const result = Bun.spawnSync([process.execPath, `--config=${configPath}`, 'test', ...coverageArgs, ...groups[group]], {
    cwd: packageRoot,
    stdout: 'inherit',
    stderr: 'inherit',
  })

  if (result.exitCode !== 0) process.exit(result.exitCode || 1)
}
