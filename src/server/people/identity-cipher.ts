import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'

// Identity numbers are stored encrypted (AES-256-GCM). The key is supplied by the caller, is per region and
// lives outside the database and its backups. A wrong key or any change to the stored text fails to decrypt.
const aad = Buffer.from('identity-number-cipher-v1')
const encode = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64url')

function checkKey(key: Uint8Array) {
  if (key.byteLength !== 32) throw new Error('The identity encryption key must be exactly 32 bytes')
}

export function encryptIdentityNumber(normalized: string, key: Uint8Array): string {
  checkKey(key)
  if (!/^\d{17}[\dX]$/.test(normalized)) throw new Error('Only a normalized identity number can be encrypted')
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  cipher.setAAD(aad)
  const text = Buffer.concat([cipher.update(normalized, 'utf8'), cipher.final()])
  return ['v1', encode(iv), encode(cipher.getAuthTag()), encode(text)].join('.')
}

export function decryptIdentityNumber(stored: string, key: Uint8Array): string {
  checkKey(key)
  const parts = stored.split('.')
  if (parts.length !== 4 || parts[0] !== 'v1') throw new Error('Unsupported identity ciphertext')
  const [, iv, tag, text] = parts.map(part => Buffer.from(part, 'base64url'))
  if (iv.length !== 12 || tag.length !== 16) throw new Error('Malformed identity ciphertext')
  const decipher = createDecipheriv('aes-256-gcm', key, iv)
  decipher.setAAD(aad)
  decipher.setAuthTag(tag)
  const value = Buffer.concat([decipher.update(text), decipher.final()]).toString('utf8')
  if (!/^\d{17}[\dX]$/.test(value)) throw new Error('Decrypted value is not a normalized identity number')
  return value
}
