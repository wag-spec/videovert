import { describe, it, expect } from 'vitest'
import { generateKeyPairSync, sign as cryptoSign } from 'node:crypto'
import { hostname } from 'node:os'
import { verifyLicense, tierAllows, isInGracePeriod, type LicensePayload } from '../src/main/licensing/license.js'
import { evaluateTrial, TRIAL_DAYS, type TrialRecord } from '../src/main/licensing/trial.js'
import { machineFingerprint, formatFingerprint } from '../src/main/licensing/fingerprint.js'

// Generated at module scope: describe bodies issue licences during collection,
// which runs before any beforeAll hook.
const pair = generateKeyPairSync('ed25519')
const privateKey = pair.privateKey
const publicKeyPem = pair.publicKey.export({ type: 'spki', format: 'pem' }).toString()
const otherPublicKeyPem = generateKeyPairSync('ed25519')
  .publicKey.export({ type: 'spki', format: 'pem' })
  .toString()

function issue(over: Partial<LicensePayload> = {}): string {
  const payload: LicensePayload = {
    v: 1,
    key: 'VL-TEST-0001',
    tier: 'pro',
    licensedTo: 'Test Customer',
    issuedAt: '2026-01-01T00:00:00.000Z',
    expiresAt: null,
    ...over,
  }
  const segment = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
  const signature = cryptoSign(null, Buffer.from(segment, 'utf8'), privateKey).toString('base64url')
  return `${segment}.${signature}`
}

describe('verifyLicense', () => {
  it('accepts a correctly signed perpetual licence', () => {
    const status = verifyLicense(issue(), { publicKeyPem })
    expect(status.valid).toBe(true)
    expect(status.tier).toBe('pro')
    expect(status.licensedTo).toBe('Test Customer')
    expect(status.reason).toBeNull()
  })

  it('tolerates whitespace and line breaks from a pasted email', () => {
    const key = issue()
    const mangled = `  ${key.slice(0, 40)}\n${key.slice(40)}  `
    expect(verifyLicense(mangled, { publicKeyPem }).valid).toBe(true)
  })

  it('rejects a licence signed by a different key', () => {
    const status = verifyLicense(issue(), { publicKeyPem: otherPublicKeyPem })
    expect(status.valid).toBe(false)
    expect(status.reason).toMatch(/not valid/i)
  })

  it('rejects a tampered payload', () => {
    const key = issue({ tier: 'pro' })
    const [payload, signature] = key.split('.')
    const decoded = JSON.parse(Buffer.from(payload, 'base64url').toString())
    decoded.tier = 'studio'
    const forged = Buffer.from(JSON.stringify(decoded)).toString('base64url')
    const status = verifyLicense(`${forged}.${signature}`, { publicKeyPem })
    expect(status.valid).toBe(false)
  })

  it('rejects obvious garbage without throwing', () => {
    for (const bad of ['', '   ', 'not-a-licence', 'a.b.c', 'aaaa.bbbb', '.', '..']) {
      expect(() => verifyLicense(bad, { publicKeyPem })).not.toThrow()
      expect(verifyLicense(bad, { publicKeyPem }).valid).toBe(false)
    }
  })

  it('refuses a payload version it does not understand', () => {
    const status = verifyLicense(issue({ v: 99 }), { publicKeyPem })
    expect(status.valid).toBe(false)
    expect(status.reason).toMatch(/newer version/i)
  })

  describe('subscription expiry', () => {
    const key = issue({ expiresAt: '2026-06-01T00:00:00.000Z' })

    it('is valid before the expiry date', () => {
      const status = verifyLicense(key, { publicKeyPem, now: new Date('2026-05-30T00:00:00Z') })
      expect(status.valid).toBe(true)
    })

    it('keeps working inside the grace period', () => {
      // A failed card renewal must not end a broadcast mid-sentence.
      const status = verifyLicense(key, { publicKeyPem, now: new Date('2026-06-10T00:00:00Z') })
      expect(status.valid).toBe(true)
      expect(isInGracePeriod(status, new Date('2026-06-10T00:00:00Z'))).toBe(true)
    })

    it('stops after the grace period', () => {
      const status = verifyLicense(key, { publicKeyPem, now: new Date('2026-07-01T00:00:00Z') })
      expect(status.valid).toBe(false)
      expect(status.reason).toMatch(/expired/i)
    })

    it('honours a custom grace window', () => {
      const status = verifyLicense(key, {
        publicKeyPem,
        now: new Date('2026-06-03T00:00:00Z'),
        graceDays: 1,
      })
      expect(status.valid).toBe(false)
    })
  })

  describe('machine binding', () => {
    it('accepts the machine it was issued for', () => {
      const key = issue({ machines: ['abc123'] })
      expect(verifyLicense(key, { publicKeyPem, fingerprint: 'abc123' }).valid).toBe(true)
    })

    it('rejects a different machine', () => {
      const key = issue({ machines: ['abc123'] })
      const status = verifyLicense(key, { publicKeyPem, fingerprint: 'zzz999' })
      expect(status.valid).toBe(false)
      expect(status.reason).toMatch(/different computer/i)
    })

    it('accepts any machine when the licence is unbound', () => {
      expect(verifyLicense(issue({ machines: [] }), { publicKeyPem, fingerprint: 'x' }).valid).toBe(true)
      expect(verifyLicense(issue(), { publicKeyPem, fingerprint: 'x' }).valid).toBe(true)
    })

    it('supports a multi-seat licence', () => {
      const key = issue({ machines: ['a', 'b', 'c'], seats: 3 })
      expect(verifyLicense(key, { publicKeyPem, fingerprint: 'b' }).valid).toBe(true)
    })
  })
})

describe('tierAllows', () => {
  it('ranks tiers', () => {
    expect(tierAllows('studio', 'pro')).toBe(true)
    expect(tierAllows('pro', 'pro')).toBe(true)
    expect(tierAllows('trial', 'pro')).toBe(false)
    expect(tierAllows('pro', 'studio')).toBe(false)
  })
})

describe('evaluateTrial', () => {
  const start = new Date('2026-07-01T12:00:00Z')

  it('starts a fresh trial on first run', () => {
    const { status, record } = evaluateTrial(null, start)
    expect(status.valid).toBe(true)
    expect(status.trialDaysLeft).toBe(TRIAL_DAYS)
    expect(record.startedAt).toBe(start.toISOString())
  })

  it('counts down', () => {
    const record: TrialRecord = { startedAt: start.toISOString(), lastSeenAt: start.toISOString() }
    const day5 = new Date('2026-07-06T12:00:00Z')
    expect(evaluateTrial(record, day5).status.trialDaysLeft).toBe(TRIAL_DAYS - 5)
  })

  it('expires after the trial period', () => {
    const record: TrialRecord = { startedAt: start.toISOString(), lastSeenAt: start.toISOString() }
    const after = new Date('2026-07-20T12:00:00Z')
    const { status } = evaluateTrial(record, after)
    expect(status.valid).toBe(false)
    expect(status.trialDaysLeft).toBe(0)
    expect(status.reason).toMatch(/expired/i)
  })

  it('resists clock rollback', () => {
    // Trial started 1 July, app last seen 14 July, user sets clock to 2 July.
    const record: TrialRecord = {
      startedAt: start.toISOString(),
      lastSeenAt: '2026-07-14T12:00:00Z',
    }
    const rolledBack = new Date('2026-07-02T12:00:00Z')
    const { status } = evaluateTrial(record, rolledBack)
    expect(status.trialDaysLeft).toBe(TRIAL_DAYS - 13)
  })

  it('expires despite rollback once the high-water mark passes the window', () => {
    const record: TrialRecord = {
      startedAt: start.toISOString(),
      lastSeenAt: '2026-07-20T12:00:00Z',
    }
    const { status } = evaluateTrial(record, new Date('2026-07-02T00:00:00Z'))
    expect(status.valid).toBe(false)
  })

  it('advances the high-water mark as time passes normally', () => {
    const record: TrialRecord = { startedAt: start.toISOString(), lastSeenAt: start.toISOString() }
    const later = new Date('2026-07-05T12:00:00Z')
    expect(evaluateTrial(record, later).record.lastSeenAt).toBe(later.toISOString())
  })

  it('restarts rather than locking out on a corrupted record', () => {
    const { status } = evaluateTrial({ startedAt: 'garbage', lastSeenAt: 'garbage' }, start)
    expect(status.valid).toBe(true)
    expect(status.trialDaysLeft).toBe(TRIAL_DAYS)
  })
})

describe('machineFingerprint', () => {
  it('is stable across calls', () => {
    expect(machineFingerprint()).toBe(machineFingerprint())
  })

  it('is a fixed-length opaque hex string', () => {
    expect(machineFingerprint()).toMatch(/^[0-9a-f]{32}$/)
  })

  it('leaks nothing identifying', () => {
    const fp = machineFingerprint()
    expect(fp).not.toContain(hostname())
  })

  it('formats readably for a support email', () => {
    expect(formatFingerprint('abcd1234')).toBe('ABCD-1234')
  })
})
