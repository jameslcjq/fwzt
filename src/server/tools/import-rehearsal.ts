import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { openPlatformDatabase } from '../database.js'
import { fundSpecs, hrWorksheetSpecs, invoiceSpecs, travelSpecs } from '../legacy/specs.js'
import { previewTableImport, type TableSpec } from '../legacy/table-import.js'

// Import rehearsal on COPIES of the legacy databases. It never writes to anything you point it at:
//   - legacy files are opened read-only;
//   - the platform database is first copied (VACUUM INTO) into a temporary folder, the rehearsal runs on that copy
//     (real inserts inside a transaction that is rolled back), and the copy is deleted at the end.
// The output is counts and issue codes only, never row contents.
//
//   node dist/src/server/tools/import-rehearsal.js <platform.db> <region-uid> [--travel f] [--fund f] [--invoice f] [--hr f]
//
// Exit code 0: every row is ready or already present. 1: something needs review. 2: bad arguments.
const [platformFile, regionUid, ...rest] = process.argv.slice(2)
const flags = new Map<string, string>()
for (let index = 0; index < rest.length; index += 2) flags.set(rest[index], rest[index + 1] ?? '')
const systems: [string, string, TableSpec[]][] = [['--hr', '人事（教师管理库）', hrWorksheetSpecs], ['--travel', '差旅', travelSpecs], ['--invoice', '发票（授权库中的 fpgl_* 表）', invoiceSpecs], ['--fund', '经费年报（采集库）', fundSpecs]]

if (!platformFile || !regionUid || [...flags.keys()].some(flag => !systems.some(([name]) => name === flag)) || flags.size === 0) {
  console.error('Usage: import-rehearsal <platform.db> <region-uid> [--hr file] [--travel file] [--invoice file] [--fund file]')
  process.exit(2)
}
if (!existsSync(platformFile)) throw new Error('The platform database file does not exist')

const workDirectory = mkdtempSync(join(tmpdir(), 'import-rehearsal-'))
const copyFile = join(workDirectory, 'platform-copy.db')
let needsReview = false
try {
  const source = openPlatformDatabase(platformFile, 1)
  try { source.prepare('VACUUM INTO ?').run(copyFile) } finally { source.close() }
  const db = openPlatformDatabase(copyFile, 1)
  try {
    for (const [flag, label, specs] of systems) {
      const file = flags.get(flag)
      if (!file) continue
      if (!existsSync(file)) throw new Error(`${label}: the file does not exist`)
      const legacy = new Database(file, { readonly: true, fileMustExist: true })
      try {
        const tables: { spec: TableSpec; rows: Record<string, unknown>[] }[] = []
        const missing: string[] = []
        for (const spec of specs) {
          const exists = legacy.prepare<[string], { one: number }>("SELECT 1 AS one FROM sqlite_schema WHERE type = 'table' AND name = ?").get(spec.sourceTable)
          if (!exists) { missing.push(spec.sourceTable); continue }
          tables.push({ spec, rows: legacy.prepare(`SELECT * FROM "${spec.sourceTable.replaceAll('"', '""')}"`).all() as Record<string, unknown>[] })
        }
        if (tables.length === 0) { console.log(`
== ${label} ==
This file has none of the expected tables (${missing.join(', ')}). Is it the right database?`); needsReview = true; continue }
        const report = previewTableImport(db, { regionUid, tables })
        console.log(`\n== ${label} ==`)
        for (const { spec, rows } of tables) {
          const mine = report.rows.filter(row => row.table === spec.id)
          const count = (status: string) => mine.filter(row => row.status === status).length
          const issues = new Map<string, number>()
          for (const row of mine) for (const issue of row.issues) issues.set(issue, (issues.get(issue) ?? 0) + 1)
          console.log(`${spec.id.padEnd(32)} rows ${String(rows.length).padStart(7)}  ready ${String(count('ready')).padStart(7)}  existing ${String(count('existing')).padStart(7)}  review ${String(count('needs-review')).padStart(7)}` +
            (issues.size ? '  [' + [...issues].map(([code, n]) => `${code}:${n}`).join(' ') + ']' : ''))
        }
        if (missing.length) { console.log('Source tables not found in this file: ' + missing.join(', ')); }
        if (report.duplicateRows) console.log('Duplicate rows in the source: ' + report.duplicateRows)
        if (report.rows.some(row => row.status === 'needs-review')) needsReview = true
      } finally { legacy.close() }
    }
  } finally { db.close() }
} finally {
  rmSync(workDirectory, { recursive: true, force: true })
}
console.log(needsReview ? '\nResult: some rows need review. Nothing was written.' : '\nResult: every row is ready or already present. Nothing was written.')
process.exitCode = needsReview ? 1 : 0
