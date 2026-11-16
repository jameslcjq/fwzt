import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { test } from 'node:test'
import { hasValidIdentityChecksum, identityNumberDigest, normalizeIdentityNumber } from '../src/server/people/identity-number.js'

// Fictional numbers whose check digits follow the national standard (the first one ends in X).
const valid = '11010119900101004X'
const digits = '110101199001010015'

test('an 18 character number is accepted with an upper case last character', () => {
  assert.deepEqual(normalizeIdentityNumber(valid), { ok: true, value: valid })
  assert.deepEqual(normalizeIdentityNumber(digits), { ok: true, value: digits })
})

test('surrounding whitespace is removed and a lower case x becomes X', () => {
  assert.deepEqual(normalizeIdentityNumber('  ' + valid.toLowerCase() + '\t\n'), { ok: true, value: valid })
  assert.deepEqual(normalizeIdentityNumber(' ' + digits + ' '), { ok: true, value: digits })
})

test('only 18 characters are accepted: 15 digit and other lengths are rejected, never upgraded', () => {
  assert.deepEqual(normalizeIdentityNumber('110101900101001'), { ok: false, reason: 'wrong_length' })
  assert.deepEqual(normalizeIdentityNumber(valid + '0'), { ok: false, reason: 'wrong_length' })
  assert.deepEqual(normalizeIdentityNumber(valid.slice(1)), { ok: false, reason: 'wrong_length' })
})

test('letters, separators, inner spaces and full-width characters are rejected', () => {
  for (const bad of ['11010119900101004A', '11010119X00101004X', '110101-19900101004X', '110101 19900101004X',
    '１１０１０１１９９００１０１００４Ｘ', '11010119900101004Ⅹ', '11010119900101００4X']) {
    assert.equal(normalizeIdentityNumber(bad).ok, false, bad)
  }
  assert.deepEqual(normalizeIdentityNumber('11010119900101004Ｘ'), { ok: false, reason: 'invalid_characters' })
})

test('non-text and empty values are rejected, including numbers that lost precision', () => {
  assert.deepEqual(normalizeIdentityNumber(110101199001010015), { ok: false, reason: 'not_text' })
  for (const value of [null, undefined, {}, [], true]) assert.deepEqual(normalizeIdentityNumber(value), { ok: false, reason: 'not_text' })
  for (const value of ['', '   ']) assert.deepEqual(normalizeIdentityNumber(value), { ok: false, reason: 'empty' })
})

test('the check digit is reported but never makes a normalized number unusable', () => {
  assert.equal(hasValidIdentityChecksum(valid), true)
  assert.equal(hasValidIdentityChecksum('110101199001010010'), false)
  assert.equal(normalizeIdentityNumber('110101199001010010').ok, true)
  assert.equal(hasValidIdentityChecksum('not an identity'), false)
})

test('the digest is keyed, stable, region specific and only defined for normalized numbers', () => {
  const key = randomBytes(32)
  const digest = identityNumberDigest(valid, key)
  assert.match(digest, /^[0-9a-f]{64}$/)
  assert.equal(identityNumberDigest(valid, key), digest)
  assert.notEqual(identityNumberDigest(digits, key), digest)
  assert.notEqual(identityNumberDigest(valid, randomBytes(32)), digest)
  assert.throws(() => identityNumberDigest(valid.toLowerCase(), key), /normalized/)
  assert.throws(() => identityNumberDigest(valid, randomBytes(31)), /32 bytes/)
  const plain = createHash('sha256').update(valid).digest('hex')
  assert.notEqual(digest, plain)
})
