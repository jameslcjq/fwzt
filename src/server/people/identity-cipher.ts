import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'

// Identity numbers are stored encrypted (AES-256-GCM). The key is supplied by the caller, is per region and
// lives outside the database and its backups. A wrong key or any change to the stored text fails to decrypt.
// Stored form: `v1.<key id>.<iv>.<tag>.<ciphertext>`. The key id (the 8-hex check code of the region key) is
// authenticated data, so a value cannot be re-labelled as belonging to another key, and key rotation can tell
// which key a row was written with.
const keyIdFormat = /^[0-9a-f]{8}$/
const encode = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64url')
const aad = (keyId: string) => Buffer.from('identity-number-cipher-v1\n' + keyId)

function checkKey(key: Uint8Array, keyId: string) {
  if (key.byteLength !== 32) throw new Error('The identity encryption key must be exactly 32 bytes')
  if (!keyIdFormat.test(keyId)) throw new Error('The key id must be 8 lower case hex digits')
}

export function encryptIdentityNumber(normalized: string, key: Uint8Array, keyId: string): string {
  checkKey(key, keyId)
  if (!/^\d{17}[\dX]$/.test(normalized)) throw new Error('Only a normalized identity number can be encrypted')
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  cipher.setAAD(aad(keyId))
  const text = Buffer.concat([cipher.update(normalized, 'utf8'), cipher.final()])
  return ['v1', keyId, encode(iv), encode(cipher.getAuthTag()), encode(text)].join('.')
}

export function identityCipherKeyId(stored: string): string {
  const parts = stored.split('.')
  if (parts.length !== 5 || parts[0] !== 'v1' || !keyIdFormat.test(parts[1])) throw new Error('Unsupported identity ciphertext')
  return parts[1]
}

export function decryptIdentityNumber(stored: string, key: Uint8Array): string {
  const keyId = identityCipherKeyId(stored)
  checkKey(key, keyId)
  const [, , iv, tag, text] = stored.split('.').map(part => Buffer.from(part, 'base64url'))
  if (iv.length !== 12 || tag.length !== 16) throw new Error('Malformed identity ciphertext')
  const decipher = createDecipheriv('aes-256-gcm', key, iv)
  decipher.setAAD(aad(keyId))
  decipher.setAuthTag(tag)
  const value = Buffer.concat([decipher.update(text), decipher.final()]).toString('utf8')
  if (!/^\d{17}[\dX]$/.test(value)) throw new Error('Decrypted value is not a normalized identity number')
  return value
}
