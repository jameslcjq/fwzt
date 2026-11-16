import { pbkdf2, timingSafeEqual } from 'node:crypto'
import { promisify } from 'node:util'
import bcrypt from 'bcryptjs'

export type PasswordAlgorithm = 'travel-pbkdf2-sha256' | 'bcrypt'
const travelFormat = /^([a-f0-9]{32}):([a-f0-9]{64})$/i
const bcryptFormat = /^\$2[aby]\$(?:0[4-9]|[12][0-9]|3[01])\$[./A-Za-z0-9]{53}$/
const derive = promisify(pbkdf2)

export function isValidNewPassword(password: string): boolean {
  return Buffer.byteLength(password, 'utf8') <= 72 && [...password].length >= 15
}

export function hashNewPassword(password: string): Promise<string> {
  return bcrypt.hash(password, 12)
}

export function legacyPasswordAlgorithm(value: unknown): PasswordAlgorithm | null {
  if (typeof value !== 'string') return null
  if (value.length === 97 && travelFormat.test(value)) return 'travel-pbkdf2-sha256'
  if (value.length === 60 && bcryptFormat.test(value)) return 'bcrypt'
  return null
}

export async function verifyLegacyPassword(password: string, algorithm: PasswordAlgorithm, stored: string): Promise<boolean> {
  if (typeof password !== 'string' || !password || legacyPasswordAlgorithm(stored) !== algorithm) return false
  if (algorithm === 'bcrypt') return bcrypt.compare(password, stored)

  const [salt, hash] = stored.split(':')
  const derived = await derive(password, salt, 120000, 32, 'sha256')
  return timingSafeEqual(derived, Buffer.from(hash, 'hex'))
}
