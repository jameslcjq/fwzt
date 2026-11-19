import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { openPlatformDatabase } from '../src/server/database.js'
import { initializeRegion } from '../src/server/regions.js'
import { registerSchool } from '../src/server/schools.js'
import { createAttachments } from '../src/server/people/attachments.js'

test('attachment storage validates type and magic, deduplicates by hash and verifies integrity', async t => {
  const db = openPlatformDatabase(':memory:', 24)
  const dir = mkdtempSync(join(tmpdir(), 'hr-attachments-'))
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }) })
  initializeRegion(db, { uid: 'attachments', name: '虚构地区', administrativeCode: '000000', preferredSchoolScheme: 'finance_code' })
  registerSchool(db, { uid: 's1', name: '虚构学校一', sources: [{ system: 'travel', table: 'schools', id: '1' }], identifiers: [{ scheme: 'finance_code', value: '100001' }] })
  const attachments = createAttachments(db, dir)
  const pdf = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34])
  assert.throws(() => attachments.save('s1', { accountUid: null, name: 'tester' }, 'bad.txt', pdf), /仅支持 PDF/)
  assert.throws(() => attachments.save('s1', { accountUid: null, name: 'tester' }, 'fake.pdf', Buffer.from('not a pdf')), /类型不匹配/)
  const first = attachments.save('s1', { accountUid: null, name: 'tester' }, 'proof.pdf', pdf)
  const second = attachments.save('s1', { accountUid: null, name: 'tester' }, 'proof.pdf', pdf)
  assert.equal(second.fileUid, first.fileUid)
  assert.equal(db.prepare<[], { n: number }>('SELECT count(*) AS n FROM file_objects').get()?.n, 1)
  assert.equal(attachments.readFile('s1', first.fileUid)?.data.equals(pdf), true)
  assert.equal(attachments.readFile('other', first.fileUid), null)

  // P2-18: failed DB insert cleans up the newly written file so no orphan remains on disk
  const freshPdf = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x35, 0x0a])
  const freshHash = createHash('sha256').update(freshPdf).digest('hex')
  assert.throws(() => attachments.save('missing-school', { accountUid: null, name: 'tester' }, 'orphan.pdf', freshPdf))
  assert.equal(existsSync(join(dir, 'missing-school', freshHash.slice(0, 2), freshHash)), false, 'orphan disk file removed on DB insert failure')
})
