import { resolve } from 'node:path'

const coverage = Bun.argv.includes('--coverage')
const sequential = Bun.argv.includes('--sequential-groups')
const parallel = !sequential && (Bun.argv.includes('--parallel-groups') || (coverage && !!process.env.CI))
const requestedGroups = Bun.argv
  .slice(2)
  .filter((argument) => !['--coverage', '--parallel-groups', '--sequential-groups'].includes(argument))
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

const selectedGroups = [...new Set(requestedGroups.length ? requestedGroups : Object.keys(groups))]
for (const group of selectedGroups) {
  if (!Object.hasOwn(groups, group)) {
    console.error(`Unknown test group: ${group}. Use unit, catalog-data, or scripts.`)
    process.exit(2)
  }
}

const packageRoot = resolve(import.meta.dir, '..')
const configPath = resolve(packageRoot, '../bunfig.toml')

function runGroup(group: keyof typeof groups) {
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
  const result = Bun.spawn([process.execPath, `--config=${configPath}`, 'test', ...coverageArgs, ...groups[group]], {
    cwd: packageRoot,
    stdout: 'inherit',
    stderr: 'inherit',
  })

  return result.exited
}

const testGroups = selectedGroups as (keyof typeof groups)[]
if (parallel) {
  const results = await Promise.all(testGroups.map(runGroup))
  process.exitCode = results.find((code) => code !== 0) ?? 0
} else {
  for (const group of testGroups) {
    const code = await runGroup(group)
    if (code !== 0) process.exit(code)
  }
}
