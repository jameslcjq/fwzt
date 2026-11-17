import { createHmac } from 'node:crypto'

// Identity number rule (user decision 2026-11-16): 18 characters only, the last character is upper case.
// 15-digit numbers are rejected, never upgraded. Only surrounding whitespace is removed and a final lower case
// "x" is upper cased; full-width characters, inner spaces, separators and non-string values (spreadsheet numbers
// have already lost precision) are rejected. This matches the rule the desktop registration import already applies.
const format = /^\d{17}[\dX]$/
const weights = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2]
const checkCodes = '10X98765432'

export type IdentityNumberRejection = 'not_text' | 'empty' | 'wrong_length' | 'invalid_characters'
export type IdentityNumberResult = { ok: true; value: string } | { ok: false; reason: IdentityNumberRejection }

export function normalizeIdentityNumber(input: unknown): IdentityNumberResult {
  if (typeof input !== 'string') return { ok: false, reason: 'not_text' }
  const value = input.trim().toUpperCase()
  if (value === '') return { ok: false, reason: 'empty' }
  if (value.length !== 18) return { ok: false, reason: 'wrong_length' }
  return format.test(value) ? { ok: true, value } : { ok: false, reason: 'invalid_characters' }
}

// The check digit is reported, not enforced: a mistyped number is still a stable identity until it is corrected
// (the web correction flow was removed on 2026-11-17; corrections are now an HR data fix). Callers decide whether to warn.
export function hasValidIdentityChecksum(normalized: string): boolean {
  if (!format.test(normalized)) return false
  const sum = weights.reduce((total, weight, index) => total + weight * Number(normalized[index]), 0)
  return checkCodes[sum % 11] === normalized[17]
}

// A plain hash of an identity number can be reversed by enumeration, so matching uses a keyed digest.
// The key is per region, at least 32 bytes, and is kept outside the database and its backups.
export function identityNumberDigest(normalized: string, key: Uint8Array): string {
  if (!format.test(normalized)) throw new Error('Only a normalized identity number can be digested')
  if (key.byteLength < 32) throw new Error('The identity digest key must be at least 32 bytes')
  return createHmac('sha256', key).update('identity-number-v1\n' + normalized).digest('hex')
}
