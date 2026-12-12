import { resolve } from 'node:path'

const packageRoot = resolve(import.meta.dir, '..')
const configPath = resolve(packageRoot, '../bunfig.toml')
const groups = {
  unit: ['--path-ignore-patterns=dist/**', '--path-ignore-patterns=test/integration/**'],
  integration: ['--path-ignore-patterns=dist/**', 'test/integration'],
  development: ['--path-ignore-patterns=dist/**', 'src/publish/publishRun.test.ts'],
} as const

const requestedGroups = Bun.argv.slice(2)
const selectedGroups = requestedGroups.length ? requestedGroups : Object.keys(groups)
for (const group of selectedGroups) {
  if (!Object.hasOwn(groups, group)) {
    console.error(`Unknown crawler test group: ${group}. Use unit, integration, or development.`)
    process.exit(2)
  }
}

function run(label: string, args: string[], env?: Record<string, string | undefined>) {
  console.log(`\n${label}`)
  const result = Bun.spawnSync([process.execPath, ...args], {
    cwd: packageRoot,
    ...(env === undefined ? {} : { env }),
    stdout: 'inherit',
    stderr: 'inherit',
  })
  if (result.exitCode !== 0) process.exit(result.exitCode || 1)
}

// Match the normal test commands: always build before measuring tests.
run('Building crawler before coverage tests', ['run', 'build'])

for (const group of selectedGroups as (keyof typeof groups)[]) {
  const coverageDir = `coverage/${group}`
  const testArgs = [
    `--config=${configPath}`,
    'test',
    '--coverage',
    '--coverage-reporter=lcov',
    `--coverage-dir=${coverageDir}`,
    '--reporter=junit',
    '--reporter-junit-suites=flat',
    `--reporter-outfile=${coverageDir}/junit.xml`,
    ...groups[group],
  ]
  const env = group === 'development' ? { ...process.env, NODE_ENV: 'development' } : undefined
  run(`Running crawler ${group} tests with coverage`, testArgs, env)
}
