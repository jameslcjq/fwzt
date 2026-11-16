import { openPlatformDatabase } from './database.js'
import { initializeRegion } from './regions.js'
import { buildSchoolImportPreview } from './school-import-preview.js'
import { registerSchool } from './schools.js'

const regionUid = 'fixture-region'
const db = openPlatformDatabase(':memory:')
try {
  initializeRegion(db, {
    uid: regionUid, name: '虚构地区', administrativeCode: '000001', preferredSchoolScheme: 'finance_code',
  })
  registerSchool(db, {
    uid: 'fixture-school-a', name: '示例学校',
    identifiers: [{ scheme: 'finance_code', value: '000123' }],
    sources: [{ system: 'fixture-travel', table: 'schools', id: '001' }],
  })
  registerSchool(db, {
    uid: 'fixture-school-b', name: '示例学校',
    identifiers: [{ scheme: 'finance_code', value: '123' }],
    sources: [],
  })
  const importedSource = { system: 'fixture-fund', table: 'schools', id: '1001' }
  const knownRow = {
    source: importedSource, name: '示例学校', identifiers: [{ scheme: 'finance_code', value: '000123' }],
  }
  const preview = buildSchoolImportPreview(db, { regionUid, rows: [
    knownRow,
    knownRow,
    { source: { ...importedSource, id: '1002' }, name: '示例学校', identifiers: [] },
    { source: { ...importedSource, id: '1003' }, name: '另一所虚构学校', identifiers: [{ scheme: 'bureau_code', value: 'B-999' }] },
  ] })
  process.stdout.write(JSON.stringify(preview, null, 2) + '\n')
} finally {
  db.close()
}
