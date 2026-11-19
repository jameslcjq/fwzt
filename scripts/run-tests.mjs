import { spawnSync } from 'node:child_process'
import { readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

// Runs every compiled unit/integration test under dist/tests/ automatically (except bureau-legacy-contract.test.js,
// which runs via `npm run test:bureau-legacy` against external legacy fixtures).
const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const testDir = join(root, 'dist', 'tests')
const files = readdirSync(testDir)
  .filter(name => name.endsWith('.test.js') && name !== 'bureau-legacy-contract.test.js')
  .sort()
  .map(name => join('dist', 'tests', name))

if (!files.length) {
  console.error('No compiled test files found in', testDir)
  process.exit(1)
}

const result = spawnSync(process.execPath, ['--test', ...files], { cwd: root, stdio: 'inherit' })
process.exit(result.status ?? 1)
