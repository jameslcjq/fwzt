import { copyFileSync, mkdirSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

// Copies the vendored legacy modules next to the compiled server so they are loaded byte for byte as vendored.
// (File by file: fs.cpSync crashes the process on Node 24.11 / Windows.)
const root = join(dirname(fileURLToPath(import.meta.url)), '..')
for (const sub of ['invoice-legacy', 'reimbursement']) {
  const source = join(root, 'vendor', sub)
  const target = join(root, 'dist', 'vendor', sub)
  mkdirSync(target, { recursive: true })
  for (const name of readdirSync(source)) copyFileSync(join(source, name), join(target, name))
}
