import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { dirname, join } from 'node:path'
import { parseArgs } from 'node:util'
import Database from 'better-sqlite3'
import { createBackupService } from './backup.js'
import { latestMigrationVersion, openPlatformDatabase, recordedMigrationVersion } from './database.js'
import { createPlatformApp } from './http/app.js'
import { trustedKeysFrom } from './licensing/claims.js'
import { assertKeysMatchDatabase, loadRegionKeys } from './people/region-keys.js'
import { parseProductionConfig, readProductionSecrets } from './production-config.js'
import { readRegion } from './regions.js'

// D-60: production entry. Run by systemd (see ops/platform.service):
//   node dist/src/server/main.js --config /etc/platform/platform.json [--migrate]
// Secrets come from $CREDENTIALS_DIRECTORY (LoadCredential); the configuration file holds none. The service listens on
// the loopback address behind the reverse proxy that terminates TLS. A database behind the code's migrations is not
// upgraded unless --migrate is given, and then only after a consistent backup (VACUUM INTO) has been written.
const { values } = parseArgs({ options: { config: { type: 'string' }, migrate: { type: 'boolean', default: false } } })
if (!values.config) throw new Error('Usage: main --config <file> [--migrate]')
const config = parseProductionConfig(readFileSync(values.config, 'utf8'))
const credentialsDirectory = process.env.CREDENTIALS_DIRECTORY
if (!credentialsDirectory) throw new Error('CREDENTIALS_DIRECTORY is not set; start the service through systemd LoadCredential')
const secrets = readProductionSecrets(config, credentialsDirectory)
const identityKeys = loadRegionKeys({ regionUid: config.regionUid, credentialsDirectory })

if (existsSync(config.database)) {
  // Validate region UID and region key against the existing database read-only BEFORE writing backups or migrating,
  // so a wrong --config or wrong region key never upgrades the database file.
  const probe = new Database(config.database, { readonly: true, fileMustExist: true })
  try {
    const hasTable = (name: string) => Boolean(probe.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(name))
    if (hasTable('region_profile') && hasTable('region_settings')) {
      const existingRegion = readRegion(probe)
      if (existingRegion && existingRegion.uid !== config.regionUid) {
        throw new Error('The database belongs to another region than the configuration')
      }
    }
    if (hasTable('people_key_state') && hasTable('people_persons')) {
      assertKeysMatchDatabase(probe, identityKeys)
    }
  } finally {
    probe.close()
  }

  const recorded = recordedMigrationVersion(config.database)
  if (recorded > latestMigrationVersion) throw new Error(`The database is at migration ${recorded}, newer than this release (${latestMigrationVersion})`)
  if (recorded < latestMigrationVersion) {
    if (!values.migrate) throw new Error(`The database is at migration ${recorded}; this release needs ${latestMigrationVersion}. Back up, then start once with --migrate`)
    if (!config.backup) throw new Error('--migrate needs backup.directory so a copy is written before the upgrade')
    mkdirSync(config.backup.directory, { recursive: true })
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    const target = join(config.backup.directory, `pre-migration-${recorded}-to-${latestMigrationVersion}-${stamp}.sqlite`)
    const source = new Database(config.database, { fileMustExist: true })
    try { source.prepare('VACUUM INTO ?').run(target) } finally { source.close() }
    if (config.invoices?.enabled && existsSync(config.invoices.database)) {
      const invTarget = join(config.backup.directory, `pre-migration-invoice-${recorded}-to-${latestMigrationVersion}-${stamp}.sqlite`)
      const invSource = new Database(config.invoices.database, { fileMustExist: true })
      try { invSource.prepare('VACUUM INTO ?').run(invTarget) } finally { invSource.close() }
    }
    console.log(`Backup written before migrating ${recorded} -> ${latestMigrationVersion}: ${target}`)
  }
} else if (!values.migrate) {
  throw new Error('The database file does not exist; start once with --migrate to create it')
}

const db = openPlatformDatabase(config.database, latestMigrationVersion)
const region = readRegion(db)
if (region && region.uid !== config.regionUid) throw new Error('The database belongs to another region than the configuration')
assertKeysMatchDatabase(db, identityKeys)
let invoiceDb: Database.Database | undefined
if (config.invoices?.enabled) {
  if (!existsSync(config.invoices.database)) {
    if (!values.migrate) throw new Error('The invoice database file does not exist; start once with --migrate to create it')
    mkdirSync(dirname(config.invoices.database), { recursive: true })
  }
  invoiceDb = new Database(config.invoices.database, { fileMustExist: !values.migrate })
  invoiceDb.pragma('journal_mode = WAL')
}
const attachmentDirs = [
  ...(config.attachmentDir ? [{ name: 'attachments', directory: config.attachmentDir }] : []),
  ...(config.invoices?.enabled ? [{ name: 'invoice-attachments', directory: config.invoices.attachmentDir }] : []),
]
const backup = config.backup
  ? createBackupService(db, {
    ...config.backup,
    now: Date.now,
    ...(invoiceDb ? { extraDatabases: [{ name: 'invoice', db: invoiceDb as never }] } : {}),
    ...(attachmentDirs.length ? { attachmentDirs } : {}),
  })
  : undefined

const app = createPlatformApp({
  db, trustedOrigin: config.trustedOrigin, sessionTtlMs: config.sessionTtlHours * 3_600_000, webDirectory: config.webDirectory,
  bureauArchive: config.bureau.archive, bureauCollect: config.bureau.collect, bureauSchools: config.bureau.schools,
  bureauRegistryAuth: config.bureau.registryAuth, bureauBackup: backup,
  ...(config.bureau.deadline ? { bureauSupervision: { deadline: config.bureau.deadline } } : {}),
  hr: config.hr, identityKeys, ...(config.attachmentDir ? { attachmentDir: config.attachmentDir } : {}),
  travel: config.travel.enabled, travelIntegrationToken: secrets.travelIntegrationToken,
  ...(secrets.fundApiToken ? { fund: { apiToken: secrets.fundApiToken, schoolTokenSecret: secrets.fundSchoolTokenSecret, ...(config.fund.publicBaseUrl ? { publicBaseUrl: config.fund.publicBaseUrl } : {}) } } : {}),
  ...(invoiceDb && config.invoices && secrets.invoice ? { invoices: {
    db: invoiceDb as never, sessionSecret: secrets.invoice.sessionSecret, desktopToken: secrets.invoice.desktopToken,
    webBridgeSecret: secrets.invoice.webBridgeSecret, attachmentDir: config.invoices.attachmentDir,
    ...(config.invoices.wechatAppId ? { wechatAppId: config.invoices.wechatAppId } : {}),
    ...(secrets.invoice.wechatAppSecret ? { wechatAppSecret: secrets.invoice.wechatAppSecret } : {}),
    ...(secrets.invoice.shulianyunAppCode ? { shulianyunAppCode: secrets.invoice.shulianyunAppCode } : {}),
    verifyOnCapture: config.invoices.verifyOnCapture,
  } } : {}),
  ...(Object.keys(config.licensing.claimKeys).length ? { licenseClaims: trustedKeysFrom(config.licensing.claimKeys) } : {}),
  licenseEnforcement: config.licensing.enforcement,
  licenseAdminUrl: config.licensing.adminUrl,
  ...(config.licensing.verifyUrl ? { licenseVerifyUrl: config.licensing.verifyUrl } : {}),
  ...(config.archiveImages?.enabled && secrets.archiveImages
    ? {
      archiveImages: {
        enabled: true,
        config: {
          accountId: config.archiveImages.accountId,
          bucket: config.archiveImages.bucket,
          imageBaseUrl: config.archiveImages.imageBaseUrl,
          accessKeyId: secrets.archiveImages.accessKeyId,
          secretAccessKey: secrets.archiveImages.secretAccessKey,
          signingSecret: secrets.archiveImages.signingSecret,
          maxBytes: config.archiveImages.maxBytes,
          uploadTtlSeconds: config.archiveImages.uploadTtlSeconds,
          viewTtlSeconds: config.archiveImages.viewTtlSeconds,
        },
        maxBytes: config.archiveImages.maxBytes,
        uploadTtlSeconds: config.archiveImages.uploadTtlSeconds,
        viewTtlSeconds: config.archiveImages.viewTtlSeconds,
        maxMaskConcurrency: config.archiveImages.maxMaskConcurrency,
      },
    }
    : {}),
})

const timer = backup?.startScheduler(error => console.error('Scheduled backup failed:', error instanceof Error ? error.message : 'unknown error'))
const server = createServer(app)
server.on('error', error => { console.error('Unable to start:', error.message); process.exitCode = 1 })
server.on('close', () => { if (timer) clearInterval(timer); invoiceDb?.close(); db.close() })
for (const signal of ['SIGTERM', 'SIGINT'] as const) process.once(signal, () => server.close())
server.listen(config.listen.port, config.listen.host, () =>
  console.log(`Platform ${config.regionUid} listening on ${config.listen.host}:${config.listen.port}, key check ${identityKeys.check}, migration ${latestMigrationVersion}`))
