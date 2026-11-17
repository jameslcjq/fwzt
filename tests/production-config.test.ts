import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { credentialNames, parseProductionConfig, readCredential, readProductionSecrets } from '../src/server/production-config.js'

// D-60: the production configuration holds no secrets and rejects typos; secrets are single-line credential files.
const example = readFileSync(join(process.cwd(), 'ops', 'platform.example.json'), 'utf8')
const withChange = (change: (value: Record<string, unknown>) => void) => {
  const value = JSON.parse(example) as Record<string, unknown>
  change(value)
  return JSON.stringify(value)
}

function credentials(t: TestContext, files: Record<string, string>) {
  const directory = mkdtempSync(join(tmpdir(), 'platform-credentials-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  for (const [name, value] of Object.entries(files)) {
    writeFileSync(join(directory, name), value)
    chmodSync(join(directory, name), 0o400)
  }
  return directory
}

test('the shipped example configuration parses and contains no secret values', () => {
  const config = parseProductionConfig(example)
  assert.equal(config.listen.host, '127.0.0.1')
  assert.equal(config.invoices?.enabled, true)
  assert.equal(config.bureau.deadline, null)
  assert.equal(/token|secret|password/i.test(Object.values(JSON.parse(example)).filter(value => typeof value === 'string').join(' ')), false)
})

test('typos, public listen addresses, relative paths and inconsistent switches are refused', () => {
  assert.throws(() => parseProductionConfig('{'), /not valid JSON/)
  assert.throws(() => parseProductionConfig(withChange(value => { value.hrr = true })), /unknown keys: hrr/)
  assert.throws(() => parseProductionConfig(withChange(value => { (value.bureau as Record<string, unknown>).archiv = true })), /bureau has unknown keys: archiv/)
  assert.throws(() => parseProductionConfig(withChange(value => { value.listen = { host: '0.0.0.0', port: 8460 } })), /loopback/)
  assert.throws(() => parseProductionConfig(withChange(value => { value.database = 'platform.db' })), /absolute path/)
  assert.throws(() => parseProductionConfig(withChange(value => { value.travel = { enabled: false, integration: true } })), /travel.integration needs travel.enabled/)
  assert.throws(() => parseProductionConfig(withChange(value => { value.hr = 'yes' })), /hr must be true or false/)
  assert.throws(() => parseProductionConfig(withChange(value => { value.licensing = { claimKeys: { k1: 'not a key' } } })), /PEM public key/)
  assert.throws(() => parseProductionConfig(withChange(value => { value.backup = { directory: '/var/lib/platform', intervalHours: 24, retention: 14 } })), /must not be the database directory/)
})

test('only the secrets of enabled features are read, and each of them must exist as one line', t => {
  const config = parseProductionConfig(example)
  const all = {
    [credentialNames.travelIntegrationToken]: 'fictional-travel-token-0123456789\n', [credentialNames.fundApiToken]: 'fictional-fund-token-0123456789',
    [credentialNames.invoiceSessionSecret]: 'fictional-session', [credentialNames.invoiceDesktopToken]: 'fictional-desktop', [credentialNames.invoiceWebBridgeSecret]: 'fictional-bridge',
  }
  const secrets = readProductionSecrets(config, credentials(t, all))
  assert.equal(secrets.travelIntegrationToken, 'fictional-travel-token-0123456789')
  assert.equal(secrets.fundSchoolTokenSecret, undefined)
  assert.equal(secrets.invoice?.wechatAppSecret, undefined)
  const { [credentialNames.fundApiToken]: _omitted, ...withoutFund } = all
  assert.throws(() => readProductionSecrets(config, credentials(t, withoutFund)), /Missing credential: fund-api-token/)
  const fundOff = parseProductionConfig(withChange(value => { value.fund = { enabled: false } }))
  assert.equal(readProductionSecrets(fundOff, credentials(t, withoutFund)).fundApiToken, undefined)
  assert.throws(() => readCredential(credentials(t, { two: 'a\nb' }), 'two', true), /one non-empty line/)
  assert.throws(() => readCredential(credentials(t, { empty: '' }), 'empty', true), /one non-empty line/)
  if (process.platform !== 'win32') {
    const directory = credentials(t, { open: 'value' })
    chmodSync(join(directory, 'open'), 0o644)
    assert.throws(() => readCredential(directory, 'open', true), /readable by group or others/)
  }
})
