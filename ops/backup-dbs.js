// Daily consistent backups of the three legacy databases that had none (D-25).
// VACUUM INTO produces one self-contained file (the write-ahead log is folded in); each copy is then opened and checked.
// Read-only on the source databases. Keeps the newest KEEP files per database. Exit code 1 on any failure so the
// systemd unit shows as failed instead of silently leaving a gap.
'use strict'
const fs = require('node:fs')
const path = require('node:path')
const Database = require('/opt/travel-web/node_modules/better-sqlite3')

const TARGET = '/var/backups/gzbz-db'
const KEEP = 14
const sources = [
  { name: 'travel', file: '/opt/travel-web/data/travel.sqlite' },
  { name: 'hr-collaboration', file: '/opt/travel-web/data/hr-collaboration.sqlite' },
  { name: 'license', file: '/opt/stcw-license-server/license.db' },
]

fs.mkdirSync(TARGET, { recursive: true, mode: 0o700 })
const stamp = new Date().toISOString().replace(/[:.]/g, '-')
let failed = false

for (const { name, file } of sources) {
  try {
    if (!fs.existsSync(file)) throw new Error('source database is missing')
    const dest = path.join(TARGET, `${name}-${stamp}.db`)
    const source = new Database(file, { readonly: true })
    try { source.exec(`VACUUM INTO '${dest.replace(/'/g, "''")}'`) } finally { source.close() }
    fs.chmodSync(dest, 0o600)
    const copy = new Database(dest, { readonly: true })
    try {
      const result = copy.pragma('integrity_check', { simple: true })
      if (result !== 'ok') throw new Error('integrity check failed: ' + result)
    } finally { copy.close() }
    console.log(`ok ${name} ${fs.statSync(dest).size} bytes -> ${dest}`)
    const mine = fs.readdirSync(TARGET).filter(item => item.startsWith(name + '-') && item.endsWith('.db')).sort()
    for (const old of mine.slice(0, Math.max(0, mine.length - KEEP))) { fs.unlinkSync(path.join(TARGET, old)); console.log(`removed ${old}`) }
  } catch (error) {
    failed = true
    console.error(`FAILED ${name}: ${error.message}`)
  }
}
process.exit(failed ? 1 : 0)
