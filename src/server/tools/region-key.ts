import { readFileSync, writeFileSync } from 'node:fs'
import { generateRegionKeyLine, parseRegionKeyLine } from '../people/region-keys.js'

// Usage:
//   node dist/src/server/tools/region-key.js generate <region-uid> <new-file>
//   node dist/src/server/tools/region-key.js check <region-uid> <file>
// The secret is only ever written to the file. Output shows the check code, which is safe to print and compare.
const [command, regionUid, file] = process.argv.slice(2)

if (command === 'generate' && regionUid && file) {
  const line = generateRegionKeyLine(regionUid)
  writeFileSync(file, line + '\n', { flag: 'wx', mode: 0o400 })
  console.log('Region key written to ' + file + '. Check code: ' + line.slice(-8))
  console.log('Make the two offline copies now, then confirm both with the check command before going live.')
} else if (command === 'check' && regionUid && file) {
  console.log('Check code: ' + parseRegionKeyLine(readFileSync(file, 'utf8'), regionUid).check)
} else {
  console.error('Usage: region-key generate|check <region-uid> <file>')
  process.exitCode = 2
}
