import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { openPlatformDatabase } from '../database.js'
import { rotateRegionKeys } from '../people/key-rotation.js'
import { generateRegionKeyLine, loadRegionKeys, parseRegionKeyLine } from '../people/region-keys.js'

// Usage:
//   node dist/src/server/tools/region-key.js generate <region-uid> <new-file>
//   node dist/src/server/tools/region-key.js check <region-uid> <file>
//   node dist/src/server/tools/region-key.js rotate <region-uid> <old-key> <new-key> <database> <backup-to-create>
// Rotation needs the service stopped. It first writes a full backup (VACUUM INTO, never overwriting), then re-encrypts
// and re-digests every identity number in one transaction. Output lists key ids and counts only.
// The secret is only ever written to the file. Output shows the check code, which is safe to print and compare.
const [command, regionUid, file, newFile, databaseFile, backupFile] = process.argv.slice(2)

if (command === 'generate' && regionUid && file) {
  const line = generateRegionKeyLine(regionUid)
  writeFileSync(file, line + '\n', { flag: 'wx', mode: 0o400 })
  console.log('Region key written to ' + file + '. Check code: ' + line.slice(-8))
  console.log('Make the two offline copies now, then confirm both with the check command before going live.')
} else if (command === 'check' && regionUid && file) {
  console.log('Check code: ' + parseRegionKeyLine(readFileSync(file, 'utf8'), regionUid).check)
} else if (command === 'rotate' && regionUid && file && newFile && databaseFile && backupFile) {
  if (!existsSync(databaseFile)) throw new Error('The database file does not exist')
  if (existsSync(backupFile)) throw new Error('The backup file already exists; choose a new name')
  const oldKeys = loadRegionKeys({ regionUid, file })
  const newKeys = loadRegionKeys({ regionUid, file: newFile })
  const db = openPlatformDatabase(databaseFile, 8)
  try {
    db.prepare('VACUUM INTO ?').run(backupFile)
    if (!existsSync(backupFile)) throw new Error('The backup was not created; nothing was changed')
    console.log('Backup written to ' + backupFile + ' (it is only readable with the OLD key).')
    const result = rotateRegionKeys(db, oldKeys, newKeys, Date.now(), 'region-key-tool')
    console.log('Rotated ' + result.rotated + ' people from key ' + result.fromKeyId + ' to key ' + result.toKeyId + '.')
    console.log('Next: install the new key file, replace both offline copies, then destroy the old key and the backup when verified.')
  } finally {
    db.close()
  }
} else {
  console.error('Usage: region-key generate|check|rotate ...')
  process.exitCode = 2
}
