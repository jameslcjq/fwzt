import { randomUUID } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readdirSync, renameSync, statSync, unlinkSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import type { PlatformDatabase } from './database.js'

export type BackupReason = 'manual' | 'scheduled' | 'startup'

export interface ExtraBackupDatabase {
  name: string
  db: PlatformDatabase
}

export interface AttachmentBackupDir {
  name: string
  directory: string
}

export interface BackupOptions {
  directory: string
  intervalHours: number
  retention: number
  now: () => number
  extraDatabases?: readonly ExtraBackupDatabase[]
  attachmentDirs?: readonly AttachmentBackupDir[]
}

export interface BackupFile { name: string; size: number; created_at: string }
export interface AttachmentMirrorStatus { name: string; file_count: number; total_bytes: number; last_synced_at: string | null }

const prefix = 'platform-backup-'
const extension = '.sqlite'

function stamp(time: number) {
  return new Date(time).toISOString().replace(/[-:]/g, '').replace('T', '-').replace('Z', '').replace('.', '-')
}

// Backups use VACUUM INTO so rows still sitting in the WAL are included (AGENTS.md section 6).
// Files are never copied from a running database. Absolute paths are not exposed by the status.
export function createBackupService(db: PlatformDatabase, options: BackupOptions) {
  if (!Number.isSafeInteger(options.intervalHours) || options.intervalHours < 1 || options.intervalHours > 168 ||
      !Number.isSafeInteger(options.retention) || options.retention < 1 || options.retention > 365) {
    throw new Error('Invalid backup interval or retention')
  }
  if (db.memory === false && resolve(options.directory) === resolve(db.name, '..')) {
    throw new Error('The backup directory must not be the live database directory')
  }
  const directory = resolve(options.directory)
  const extraDatabases = options.extraDatabases ?? []
  const seenExtras = new Set<string>()
  for (const extra of extraDatabases) {
    if (!/^[a-z0-9_-]{1,32}$/i.test(extra.name) || seenExtras.has(extra.name)) throw new Error('Invalid extra backup database name')
    seenExtras.add(extra.name)
    if (extra.db.memory === false && resolve(options.directory) === resolve(extra.db.name, '..')) {
      throw new Error('The backup directory must not be the live database directory')
    }
  }
  const attachmentDirs = (options.attachmentDirs ?? []).map(item => ({ name: item.name, directory: resolve(item.directory) }))
  const seenAttachmentNames = new Set<string>()
  for (const item of attachmentDirs) {
    if (!/^[a-z0-9_-]{1,32}$/i.test(item.name) || seenAttachmentNames.has(item.name)) throw new Error('Invalid attachment backup directory name')
    seenAttachmentNames.add(item.name)
    const relFromBackup = relative(directory, item.directory)
    const relToBackup = relative(item.directory, directory)
    if (relFromBackup === '' || (!relFromBackup.startsWith('..') && relFromBackup !== '') || (!relToBackup.startsWith('..') && relToBackup !== '')) {
      throw new Error('The backup directory must not overlap an attachment directory')
    }
  }
  let running = false
  const mirrorSyncedAt = new Map<string, string>()

  function mirrorRoot(name: string) {
    return join(directory, 'files', name)
  }

  function walkRegularFiles(rootDir: string, currentDir = rootDir): { fullPath: string; relPath: string; size: number }[] {
    if (!existsSync(currentDir)) return []
    const out: { fullPath: string; relPath: string; size: number }[] = []
    for (const entry of readdirSync(currentDir, { withFileTypes: true })) {
      if (entry.name.includes('.tmp-')) continue
      const fullPath = join(currentDir, entry.name)
      if (entry.isDirectory()) {
        out.push(...walkRegularFiles(rootDir, fullPath))
      } else if (entry.isFile()) {
        const info = statSync(fullPath)
        out.push({ fullPath, relPath: relative(rootDir, fullPath), size: info.size })
      }
    }
    return out
  }

  function syncAttachmentMirrors(syncTimeIso: string) {
    for (const item of attachmentDirs) {
      const targetRoot = mirrorRoot(item.name)
      mkdirSync(targetRoot, { recursive: true })
      for (const file of walkRegularFiles(item.directory)) {
        const dest = join(targetRoot, file.relPath)
        if (existsSync(dest)) {
          const existing = statSync(dest)
          if (existing.isFile() && existing.size === file.size) continue
        }
        mkdirSync(dirname(dest), { recursive: true })
        const temp = dest + '.tmp-' + randomUUID()
        try {
          copyFileSync(file.fullPath, temp)
          renameSync(temp, dest)
        } catch (error) {
          try { if (existsSync(temp)) unlinkSync(temp) } catch { /* ignore temp cleanup */ }
          throw error
        }
      }
      mirrorSyncedAt.set(item.name, syncTimeIso)
    }
  }

  function attachmentMirrorStatuses(): AttachmentMirrorStatus[] {
    return attachmentDirs.map(item => {
      const targetRoot = mirrorRoot(item.name)
      const list = walkRegularFiles(targetRoot)
      const totalBytes = list.reduce((sum, f) => sum + f.size, 0)
      return { name: item.name, file_count: list.length, total_bytes: totalBytes, last_synced_at: mirrorSyncedAt.get(item.name) ?? null }
    })
  }

  function filesForPrefix(filePrefix: string): BackupFile[] {
    if (!existsSync(directory)) return []
    return readdirSync(directory, { withFileTypes: true })
      .filter(entry => entry.isFile() && entry.name.startsWith(filePrefix) && entry.name.endsWith(extension))
      .map(entry => {
        const info = statSync(join(directory, entry.name))
        return { name: entry.name, size: info.size, created_at: info.mtime.toISOString() }
      })
      .sort((a, b) => b.created_at.localeCompare(a.created_at) || b.name.localeCompare(a.name))
  }

  function files(): BackupFile[] {
    return filesForPrefix(prefix)
  }

  function extraFiles(extraName: string): BackupFile[] {
    return filesForPrefix(`${extraName}-backup-`)
  }

  function prune() {
    for (const file of files().slice(options.retention)) {
      try { unlinkSync(join(directory, file.name)) } catch { /* a locked old copy is retried on the next run */ }
    }
    for (const extra of extraDatabases) {
      for (const file of extraFiles(extra.name).slice(options.retention)) {
        try { unlinkSync(join(directory, file.name)) } catch { /* a locked old copy is retried on the next run */ }
      }
    }
  }

  function status() {
    const all = files()
    const latest = all[0]
    const extras = extraDatabases.map(extra => {
      const list = extraFiles(extra.name)
      return { name: extra.name, file_count: list.length, last_backup_at: list[0]?.created_at ?? null, files: list.slice(0, 20) }
    })
    const mirrors = attachmentMirrorStatuses()
    return {
      running, interval_hours: options.intervalHours, retention_count: options.retention, file_count: all.length,
      last_backup_at: latest?.created_at ?? null,
      next_backup_due_at: latest ? new Date(Date.parse(latest.created_at) + options.intervalHours * 3_600_000).toISOString() : null,
      files: all.slice(0, 20),
      ...(extras.length ? { extra_databases: extras } : {}),
      ...(mirrors.length ? { attachment_mirrors: mirrors } : {}),
    }
  }

  function runNow(reason: BackupReason): BackupFile {
    if (running) throw new BackupBusyError()
    running = true
    const written: string[] = []
    try {
      mkdirSync(directory, { recursive: true })
      let name = `${prefix}${stamp(options.now())}-${reason}${extension}`
      for (let n = 1; existsSync(join(directory, name)); n += 1) {
        name = `${prefix}${stamp(options.now())}-${reason}-${n}${extension}`
      }
      const target = join(directory, name)
      db.prepare('VACUUM INTO ?').run(target)
      written.push(target)
      const suffix = name.slice(prefix.length)
      for (const extra of extraDatabases) {
        const extraTarget = join(directory, `${extra.name}-backup-${suffix}`)
        extra.db.prepare('VACUUM INTO ?').run(extraTarget)
        written.push(extraTarget)
      }
      syncAttachmentMirrors(new Date(options.now()).toISOString())
      prune()
      const info = statSync(target)
      return { name, size: info.size, created_at: info.mtime.toISOString() }
    } catch (error) {
      // Roll back partial backup files from this run so runIfDue() will retry instead of skipping a whole interval.
      for (const filePath of written) {
        try { if (existsSync(filePath)) unlinkSync(filePath) } catch { /* ignore cleanup error */ }
      }
      throw error
    } finally {
      running = false
    }
  }

  function runIfDue(reason: Exclude<BackupReason, 'manual'>): BackupFile | null {
    const nowMs = options.now()
    const intervalMs = options.intervalHours * 3_600_000
    const latest = files()[0]
    const primaryFresh = Boolean(latest && nowMs - Date.parse(latest.created_at) < intervalMs)
    const extrasFresh = extraDatabases.every(extra => {
      const latestExtra = extraFiles(extra.name)[0]
      return Boolean(latestExtra && nowMs - Date.parse(latestExtra.created_at) < intervalMs)
    })
    if (primaryFresh && extrasFresh) return null
    return runNow(reason)
  }

  return {
    status, runNow, runIfDue, extraFiles,
    startScheduler(onError: (error: unknown) => void): NodeJS.Timeout {
      try { runIfDue('startup') } catch (error) { onError(error) }
      const timer = setInterval(() => {
        try { runIfDue('scheduled') } catch (error) { onError(error) }
      }, Math.min(options.intervalHours * 3_600_000, 3_600_000))
      timer.unref()
      return timer
    },
  }
}

export class BackupBusyError extends Error {
  constructor() { super('A backup is already running') }
}
