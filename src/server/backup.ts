import { existsSync, mkdirSync, readdirSync, statSync, unlinkSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { PlatformDatabase } from './database.js'

export type BackupReason = 'manual' | 'scheduled' | 'startup'

export interface BackupOptions {
  directory: string
  intervalHours: number
  retention: number
  now: () => number
}

export interface BackupFile { name: string; size: number; created_at: string }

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
  let running = false

  function files(): BackupFile[] {
    if (!existsSync(directory)) return []
    return readdirSync(directory, { withFileTypes: true })
      .filter(entry => entry.isFile() && entry.name.startsWith(prefix) && entry.name.endsWith(extension))
      .map(entry => {
        const info = statSync(join(directory, entry.name))
        return { name: entry.name, size: info.size, created_at: info.mtime.toISOString() }
      })
      .sort((a, b) => b.created_at.localeCompare(a.created_at) || b.name.localeCompare(a.name))
  }

  function prune() {
    for (const file of files().slice(options.retention)) {
      try { unlinkSync(join(directory, file.name)) } catch { /* a locked old copy is retried on the next run */ }
    }
  }

  function status() {
    const all = files()
    const latest = all[0]
    return {
      running, interval_hours: options.intervalHours, retention_count: options.retention, file_count: all.length,
      last_backup_at: latest?.created_at ?? null,
      next_backup_due_at: latest ? new Date(Date.parse(latest.created_at) + options.intervalHours * 3_600_000).toISOString() : null,
      files: all.slice(0, 20),
    }
  }

  function runNow(reason: BackupReason): BackupFile {
    if (running) throw new BackupBusyError()
    running = true
    try {
      mkdirSync(directory, { recursive: true })
      let name = `${prefix}${stamp(options.now())}-${reason}${extension}`
      for (let n = 1; existsSync(join(directory, name)); n += 1) {
        name = `${prefix}${stamp(options.now())}-${reason}-${n}${extension}`
      }
      const target = join(directory, name)
      db.prepare('VACUUM INTO ?').run(target)
      prune()
      const info = statSync(target)
      return { name, size: info.size, created_at: info.mtime.toISOString() }
    } finally {
      running = false
    }
  }

  function runIfDue(reason: Exclude<BackupReason, 'manual'>): BackupFile | null {
    const latest = files()[0]
    if (latest && options.now() - Date.parse(latest.created_at) < options.intervalHours * 3_600_000) return null
    return runNow(reason)
  }

  return {
    status, runNow, runIfDue,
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
