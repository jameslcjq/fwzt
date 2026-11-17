import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, extname, join } from 'node:path'
import type { PlatformDatabase } from '../database.js'

export interface AttachmentMeta {
  fileUid: string; fileName: string; mimeType: string; fileSize: number; sha256: string
}
const allowedTypes = new Map([
  ['.pdf', { mime: 'application/pdf', magic: [0x25, 0x50, 0x44, 0x46] }],
  ['.png', { mime: 'image/png', magic: [0x89, 0x50, 0x4e, 0x47] }],
  ['.jpg', { mime: 'image/jpeg', magic: [0xff, 0xd8, 0xff] }],
  ['.jpeg', { mime: 'image/jpeg', magic: [0xff, 0xd8, 0xff] }],
] as const)

export function createAttachments(db: PlatformDatabase, attachmentDir: string) {
  const root = attachmentDir
  mkdirSync(root, { recursive: true })
  const has = (name: string) => Boolean(db.prepare('SELECT 1 FROM sqlite_schema WHERE name = ?').get(name))
  const read = db.prepare<[string], { file_uid: string; original_name: string; mime_type: string; file_size: number; sha256: string; storage_key: string; school_uid: string }>('SELECT file_uid, original_name, mime_type, file_size, sha256, storage_key, school_uid FROM file_objects WHERE file_uid = ?')
  const readByHash = db.prepare<[string], { file_uid: string; original_name: string; mime_type: string; file_size: number; sha256: string; storage_key: string; school_uid: string }>('SELECT file_uid, original_name, mime_type, file_size, sha256, storage_key, school_uid FROM file_objects WHERE sha256 = ?')

  function save(schoolUid: string, actor: { accountUid: string | null; name: string }, fileName: string, buffer: Buffer) {
    if (!has('file_objects')) throw new Error('附件表未初始化')
    const cleanName = basename(fileName).replace(/[<>:\"|?*\x00-\x1F]/g, '_')
    const spec = allowedTypes.get(extname(cleanName).toLowerCase() as '.pdf' | '.png' | '.jpg' | '.jpeg')
    if (!spec) throw new Error('仅支持 PDF、PNG、JPEG 图片')
    if (!buffer.length || buffer.length > 5 * 1024 * 1024) throw new Error('附件文件大小须为 1 字节至 5MB')
    if (spec.magic.some((byte, index) => buffer[index] !== byte)) throw new Error('附件文件类型不匹配')
    const sha256 = createHash('sha256').update(buffer).digest('hex')
    const existing = readByHash.get(sha256)
    if (existing) return map(existing)
    const fileUid = 'file_' + randomUUID()
    const storageKey = sha256.slice(0, 2) + '/' + sha256
    const destination = join(root, storageKey)
    mkdirSync(join(root, storageKey.slice(0, 2)), { recursive: true })
    const temporary = destination + '.tmp-' + randomUUID()
    writeFileSync(temporary, buffer, { mode: 0o600 })
    renameSync(temporary, destination)
    const stamp = new Date().toISOString()
    try {
      db.prepare('INSERT INTO file_objects (file_uid, school_uid, original_name, mime_type, file_size, sha256, storage_key, created_by_account_uid, created_by_name, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(fileUid, schoolUid, cleanName, spec.mime, buffer.length, sha256, storageKey, actor.accountUid, actor.name, stamp)
    } catch (error) {
      if (existsSync(temporary)) rmSync(temporary, { force: true })
      throw error
    }
    const saved = read!.get(fileUid)
    if (!saved) throw new Error('附件保存失败')
    return map(saved)
  }

  function map(row: NonNullable<ReturnType<typeof read.get>>): AttachmentMeta { return { fileUid: row.file_uid, fileName: row.original_name, mimeType: row.mime_type, fileSize: row.file_size, sha256: row.sha256 } }
  function list(recordUid: string) {
    if (!has('file_links')) return []
    return db.prepare<[string], { file_uid: string; original_name: string; mime_type: string; file_size: number; sha256: string }>(`
      SELECT f.file_uid, f.original_name, f.mime_type, f.file_size, f.sha256 FROM file_links l
      JOIN file_objects f ON f.file_uid = l.file_uid WHERE l.owner_type = 'hr_record' AND l.owner_uid = ? ORDER BY l.created_at`).all(recordUid).map(row => ({ fileUid: row.file_uid, fileName: row.original_name, mimeType: row.mime_type, fileSize: row.file_size, sha256: row.sha256 }))
  }
  function link(schoolUid: string, recordUid: string, fileUid: string) {
    if (!has('file_links') || !has('file_objects')) throw new Error('附件表未初始化')
    const row = read!.get(fileUid)
    if (!row || row.school_uid !== schoolUid) throw new Error('附件不属于本校')
    const record = db.prepare<[string, string], { one: number }>('SELECT 1 AS one FROM hr_records WHERE record_uid = ? AND school_uid = ?').get(recordUid, schoolUid)
    if (!record) throw new Error('档案记录不存在')
    const count = db.prepare<[string], { n: number }>("SELECT count(*) AS n FROM file_links WHERE owner_type = 'hr_record' AND owner_uid = ?").get(recordUid)?.n ?? 0
    if (count >= 20) throw new Error('每条档案最多关联 20 个附件')
    db.prepare("INSERT OR IGNORE INTO file_links (link_uid, owner_type, owner_uid, file_uid, created_at) VALUES (?, 'hr_record', ?, ?, ?)").run('link_' + randomUUID(), recordUid, fileUid, new Date().toISOString())
    return list(recordUid)
  }
  function readFile(schoolUid: string, fileUid: string) {
    const row = read.get(fileUid)
    if (!row || row.school_uid !== schoolUid) return null
    const path = join(root, row.storage_key)
    if (!existsSync(path)) return null
    const data = readFileSync(path)
    if (createHash('sha256').update(data).digest('hex') !== row.sha256) throw new Error('附件完整性校验失败')
    return { meta: map(row), data }
  }
  return { save, list, link, readFile }
}
