import { createHash, hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { PlatformDatabase } from '../database.js'
import { isCredentialModeAllowed } from '../production-config.js'
import { decryptIdentityNumber } from './identity-cipher.js'
import { identityNumberDigest } from './identity-number.js'
import { assertKeyId } from './key-state.js'
import type { PersonKeys } from './person-import.js'

// One 32-byte master secret per region (custody rules: doc/密钥保管方案-20261116.md). It is stored in a single
// line `v1:<region uid>:<64 hex>:<8 hex check>`. The region uid stops one region's key from being loaded into
// another region's instance; the check code catches typing mistakes when an offline copy is re-entered.
// The application never reads the key from an environment variable and never writes it into the database.
const lineFormat = /^v1:([^:\s]+):([0-9a-f]{64}):([0-9a-f]{8})$/
const credentialName = 'region-key'

const checkCode = (regionUid: string, master: Uint8Array) =>
  createHash('sha256').update('region-key-check-v1\n' + regionUid + '\n').update(master).digest('hex').slice(0, 8)

export function generateRegionKeyLine(regionUid: string, random: Uint8Array = randomBytes(32)): string {
  if (!regionUid.trim() || /[:\s]/.test(regionUid)) throw new Error('The region uid must be non-empty without spaces or colons')
  if (random.byteLength !== 32) throw new Error('The master secret must be 32 bytes')
  return ['v1', regionUid, Buffer.from(random).toString('hex'), checkCode(regionUid, random)].join(':')
}

export function parseRegionKeyLine(text: string, regionUid: string): { master: Buffer; check: string } {
  const match = lineFormat.exec(text.trim())
  if (!match) throw new Error('The region key has an unrecognized format')
  if (match[1] !== regionUid) throw new Error('The region key belongs to a different region')
  const master = Buffer.from(match[2], 'hex')
  const check = checkCode(regionUid, master)
  if (!timingSafeEqual(Buffer.from(check), Buffer.from(match[3]))) throw new Error('The region key check code does not match')
  return { master, check }
}

// Two independent keys are derived so that using one never reveals the other.
export function deriveRegionKeys(master: Uint8Array, regionUid: string): PersonKeys {
  const derive = (label: string) => new Uint8Array(hkdfSync('sha256', master, Buffer.from(regionUid), Buffer.from(label), 32))
  return { digestKey: derive('identity-digest-v1'), encryptionKey: derive('identity-encryption-v1'), keyId: checkCode(regionUid, master) }
}

export interface RegionKeySource {
  regionUid: string
  // Directory systemd provides through LoadCredential= (the CREDENTIALS_DIRECTORY variable).
  credentialsDirectory?: string
  // Explicit file for tools and tests.
  file?: string
}

export function loadRegionKeys(source: RegionKeySource): PersonKeys & { check: string } {
  const path = source.file ?? (source.credentialsDirectory ? join(source.credentialsDirectory, credentialName) : undefined)
  if (!path) throw new Error('No region key location was provided')
  const info = statSync(path)
  if (!info.isFile()) throw new Error('The region key location is not a file')
  if (process.platform !== 'win32') {
    const dirInfo = !source.file && source.credentialsDirectory ? statSync(source.credentialsDirectory) : undefined
    if (!isCredentialModeAllowed(info, { currentUid: process.getuid?.(), credentialsDir: dirInfo })) {
      throw new Error('The region key file must not be readable by group or others')
    }
  }
  const { master, check } = parseRegionKeyLine(readFileSync(path, 'utf8'), source.regionUid)
  return { ...deriveRegionKeys(master, source.regionUid), check }
}

// A wrong or substituted key must stop the service at start-up instead of silently failing to match people.
export function assertKeysMatchDatabase(db: PlatformDatabase, keys: PersonKeys): void {
  assertKeyId(db, keys.keyId)
  const sample = db.prepare<[], { identity_digest: string; identity_cipher: string }>(
    'SELECT identity_digest, identity_cipher FROM people_persons ORDER BY person_uid LIMIT 1').get()
  if (!sample) return
  let identity: string
  try {
    identity = decryptIdentityNumber(sample.identity_cipher, keys.encryptionKey)
  } catch {
    throw new Error('The region key does not decrypt the stored identity numbers')
  }
  if (identityNumberDigest(identity, keys.digestKey) !== sample.identity_digest) {
    throw new Error('The region key does not match the stored identity digests')
  }
}
