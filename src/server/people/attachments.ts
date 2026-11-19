import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, extname, join } from 'node:path'
import { hasPlatformMigration, type PlatformDatabase } from '../database.js'

export interface AttachmentMeta {
  fileUid: string; fileName: string; mimeType: string; fileSize: number; sha256: string
}
export type AttachmentOwner = 'hr_record' | 'travel_application'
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
  const readByHash = db.prepare<[string, string], { file_uid: string; original_name: string; mime_type: string; file_size: number; sha256: string; storage_key: string; school_uid: string }>('SELECT file_uid, original_name, mime_type, file_size, sha256, storage_key, school_uid FROM file_objects WHERE sha256 = ? AND school_uid = ?')

  function save(schoolUid: string, actor: { accountUid: string | null; name: string }, fileName: string, buffer: Buffer) {
    if (!has('file_objects')) throw new Error('附件表未初始化')
    const cleanName = basename(fileName).replace(/[<>:\"|?*\x00-\x1F]/g, '_')
    if (/(?:^|[^\d])\d{17}[\dXx](?!\d)/.test(cleanName)) throw new Error('附件文件名不能包含疑似身份证号码')
    const spec = allowedTypes.get(extname(cleanName).toLowerCase() as '.pdf' | '.png' | '.jpg' | '.jpeg')
    if (!spec) throw new Error('仅支持 PDF、PNG、JPEG 图片')
    if (!buffer.length || buffer.length > 5 * 1024 * 1024) throw new Error('附件文件大小须为 1 字节至 5MB')
    if (spec.magic.some((byte, index) => buffer[index] !== byte)) throw new Error('附件文件类型不匹配')
    const sha256 = createHash('sha256').update(buffer).digest('hex')
    const existing = readByHash.get(sha256, schoolUid)
    if (existing) return map(existing)
    const fileUid = 'file_' + randomUUID()
    // One stored file per school: the same content uploaded by two schools never shares a row or a path.
    const storageKey = schoolUid.replace(/[^A-Za-z0-9_-]/g, '_') + '/' + sha256.slice(0, 2) + '/' + sha256
    const destination = join(root, storageKey)
    mkdirSync(join(root, storageKey, '..'), { recursive: true })
    const existedOnDisk = existsSync(destination)
    const temporary = destination + '.tmp-' + randomUUID()
    writeFileSync(temporary, buffer, { mode: 0o600 })
    renameSync(temporary, destination)
    const stamp = new Date().toISOString()
    try {
      db.prepare('INSERT INTO file_objects (file_uid, school_uid, original_name, mime_type, file_size, sha256, storage_key, created_by_account_uid, created_by_name, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(fileUid, schoolUid, cleanName, spec.mime, buffer.length, sha256, storageKey, actor.accountUid, actor.name, stamp)
    } catch (error) {
      if (existsSync(temporary)) rmSync(temporary, { force: true })
      if (!existedOnDisk && existsSync(destination)) rmSync(destination, { force: true })
      throw error
    }
    const saved = read!.get(fileUid)
    if (!saved) throw new Error('附件保存失败')
    return map(saved)
  }

  function map(row: NonNullable<ReturnType<typeof read.get>>): AttachmentMeta { return { fileUid: row.file_uid, fileName: row.original_name, mimeType: row.mime_type, fileSize: row.file_size, sha256: row.sha256 } }
  // Owners an attachment can belong to (migration 026). Each must be a record of the same school.
  const ownerOfSchool: Record<AttachmentOwner, string> = {
    hr_record: 'SELECT 1 AS one FROM hr_records WHERE record_uid = ? AND school_uid = ?',
    travel_application: 'SELECT 1 AS one FROM travel_applications WHERE uid = ? AND school_uid = ?',
  }
  function requireLinks() { if (!has('file_links') || !hasPlatformMigration(db, 26)) throw new Error('附件表未初始化') }
  function list(schoolUid: string, ownerType: AttachmentOwner, ownerUid: string): AttachmentMeta[] {
    requireLinks()
    return db.prepare<[string, string, string], { file_uid: string; original_name: string; mime_type: string; file_size: number; sha256: string; storage_key: string; school_uid: string }>(`
      SELECT f.file_uid, f.original_name, f.mime_type, f.file_size, f.sha256, f.storage_key, f.school_uid FROM file_links l
      JOIN file_objects f ON f.file_uid = l.file_uid WHERE l.school_uid = ? AND l.owner_type = ? AND l.owner_uid = ? ORDER BY l.created_at, l.link_uid`)
      .all(schoolUid, ownerType, ownerUid).map(map)
  }
  function link(schoolUid: string, ownerType: AttachmentOwner, ownerUid: string, fileUid: string) {
    requireLinks()
    const row = read.get(fileUid)
    if (!row || row.school_uid !== schoolUid) throw new Error('附件不属于本校')
    if (!db.prepare(ownerOfSchool[ownerType]).get(ownerUid, schoolUid)) throw new Error('要关联的记录不存在')
    const count = db.prepare<[string, string], { n: number }>('SELECT count(*) AS n FROM file_links WHERE owner_type = ? AND owner_uid = ?').get(ownerType, ownerUid)?.n ?? 0
    if (count >= 20) throw new Error('每条记录最多关联 20 个附件')
    db.prepare('INSERT OR IGNORE INTO file_links (link_uid, school_uid, owner_type, owner_uid, file_uid, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run('link_' + randomUUID(), schoolUid, ownerType, ownerUid, fileUid, new Date().toISOString())
    return list(schoolUid, ownerType, ownerUid)
  }
  // Unlinking keeps the stored file (other records may use it, and history must stay readable); only the link goes.
  function unlink(schoolUid: string, ownerType: AttachmentOwner, ownerUid: string, fileUid: string) {
    requireLinks()
    const removed = db.prepare('DELETE FROM file_links WHERE school_uid = ? AND owner_type = ? AND owner_uid = ? AND file_uid = ?').run(schoolUid, ownerType, ownerUid, fileUid).changes
    if (!removed) throw new Error('附件不在这条记录上')
    return list(schoolUid, ownerType, ownerUid)
  }
  function isLinked(schoolUid: string, ownerType: AttachmentOwner, ownerUid: string, fileUid: string) {
    requireLinks()
    return Boolean(db.prepare('SELECT 1 FROM file_links WHERE school_uid = ? AND owner_type = ? AND owner_uid = ? AND file_uid = ?').get(schoolUid, ownerType, ownerUid, fileUid))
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
  return { save, list, link, unlink, isLinked, readFile }
}
