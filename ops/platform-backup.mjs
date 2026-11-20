import { createRequire } from 'node:module'
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync, chmodSync } from 'node:fs'
import { join } from 'node:path'

const require = createRequire(import.meta.url)
const Database = require('/opt/platform/node_modules/better-sqlite3')

const dataDir = '/var/lib/platform'
const backupRoot = '/var/backups/platform/daily'
const keepCount = 14
mkdirSync(backupRoot, { recursive: true, mode: 0o750 })

const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)

function backupDb(name) {
  const src = join(dataDir, name)
  if (!existsSync(src)) return
  const base = name.replace(/\.db$/, '')
  const dest = join(backupRoot, `${base}-${stamp}.sqlite`)
  const db = new Database(src, { readonly: true, fileMustExist: true })
  try {
    db.pragma('busy_timeout = 10000')
    db.exec(`VACUUM INTO '${dest.replace(/'/g, "''")}'`)
  } finally {
    db.close()
  }
  chmodSync(dest, 0o600)
  const checkDb = new Database(dest, { readonly: true, fileMustExist: true })
  try {
    const res = checkDb.pragma('integrity_check', { simple: true })
    if (res !== 'ok') throw new Error(`${dest} integrity_check failed: ${res}`)
  } finally {
    checkDb.close()
  }
  const files = readdirSync(backupRoot)
    .filter(f => f.startsWith(`${base}-`) && f.endsWith('.sqlite'))
    .sort()
    .reverse()
  for (const old of files.slice(keepCount)) {
    rmSync(join(backupRoot, old), { force: true })
  }
  console.log(`OK ${dest} (integrity_check=ok)`)
}

backupDb('platform.db')
backupDb('invoice.db')

for (const dirName of ['attachments', 'invoice-attachments']) {
  const srcDir = join(dataDir, dirName)
  if (existsSync(srcDir)) {
    const destDir = join(backupRoot, dirName)
    cpSync(srcDir, destDir, { recursive: true, force: true })
    console.log(`OK mirror ${destDir}`)
  }
}
