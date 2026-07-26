import { createPublicKey, verify as cryptoVerify } from 'node:crypto'
import type { LicenseStatus, LicenseTier } from '../../shared/types.js'

/**
 * Offline licence verification.
 *
 * The design goal is that a paying customer is never blocked by our
 * infrastructure. A licence is a signed file: the app verifies it with an
 * embedded public key and never needs to reach a server to start a broadcast.
 * If our licensing service is down — or gone in five years — every existing
 * customer keeps working.
 *
 * That means a determined attacker can patch the check out. That is a
 * deliberate trade: the alternative is a customer standing in front of an
 * audience unable to go live because a token refresh failed.
 */

export interface LicensePayload {
  /** Payload schema version. */
  v: number
  /** The key as shown to the customer, for support lookups. */
  key: string
  tier: LicenseTier
  licensedTo: string
  /** ISO 8601. */
  issuedAt: string
  /** ISO 8601, or null for a perpetual licence. */
  expiresAt: string | null
  /** Machine fingerprints this licence is bound to. Empty means unbound. */
  machines?: string[]
  /** Maximum number of machines that may be activated. */
  seats?: number
}

export interface VerifyOptions {
  publicKeyPem: string
  /** Current machine fingerprint; checked against `machines` when present. */
  fingerprint?: string
  now?: Date
  /**
   * Days a licence keeps working past its expiry date. Subscriptions renew
   * imperfectly — a failed card should not end a broadcast mid-sentence.
   */
  graceDays?: number
}

const DEFAULT_GRACE_DAYS = 14

function decodeSegment(segment: string): unknown {
  return JSON.parse(Buffer.from(segment, 'base64url').toString('utf8'))
}

function isPayload(value: unknown): value is LicensePayload {
  if (typeof value !== 'object' || value === null) return false
  const p = value as Record<string, unknown>
  return (
    typeof p.v === 'number' &&
    typeof p.key === 'string' &&
    typeof p.tier === 'string' &&
    typeof p.licensedTo === 'string' &&
    typeof p.issuedAt === 'string' &&
    (p.expiresAt === null || typeof p.expiresAt === 'string')
  )
}

function invalid(reason: string): LicenseStatus {
  return {
    valid: false,
    tier: 'trial',
    expiresAt: null,
    trialDaysLeft: null,
    licensedTo: null,
    reason,
  }
}

/**
 * A licence file is `<base64url payload>.<base64url signature>`.
 *
 * Ed25519 over the raw payload segment — short enough to paste into a support
 * email, and there is no algorithm-confusion surface to get wrong.
 */
export function verifyLicense(licenseText: string, options: VerifyOptions): LicenseStatus {
  const trimmed = licenseText.trim().replace(/\s+/g, '')
  if (trimmed.length === 0) return invalid('No licence key entered')

  const parts = trimmed.split('.')
  if (parts.length !== 2) return invalid('Licence key is malformed')

  const [payloadSegment, signatureSegment] = parts

  let signatureOk = false
  try {
    signatureOk = cryptoVerify(
      null, // Ed25519 takes no separate digest
      Buffer.from(payloadSegment, 'utf8'),
      createPublicKey(options.publicKeyPem),
      Buffer.from(signatureSegment, 'base64url'),
    )
  } catch {
    return invalid('Licence key is malformed')
  }

  if (!signatureOk) return invalid('Licence key is not valid')

  let payload: unknown
  try {
    payload = decodeSegment(payloadSegment)
  } catch {
    return invalid('Licence key is malformed')
  }

  if (!isPayload(payload)) return invalid('Licence key is malformed')
  if (payload.v !== 1) return invalid('This licence needs a newer version of the app')

  const now = options.now ?? new Date()

  if (payload.machines && payload.machines.length > 0) {
    if (!options.fingerprint || !payload.machines.includes(options.fingerprint)) {
      return invalid('This licence is activated on a different computer')
    }
  }

  if (payload.expiresAt) {
    const expiry = new Date(payload.expiresAt)
    if (Number.isNaN(expiry.getTime())) return invalid('Licence key is malformed')

    const graceMs = (options.graceDays ?? DEFAULT_GRACE_DAYS) * 86_400_000
    if (now.getTime() > expiry.getTime() + graceMs) {
      return {
        valid: false,
        tier: payload.tier,
        expiresAt: payload.expiresAt,
        trialDaysLeft: null,
        licensedTo: payload.licensedTo,
        reason: 'Subscription expired',
      }
    }
  }

  return {
    valid: true,
    tier: payload.tier,
    expiresAt: payload.expiresAt,
    trialDaysLeft: null,
    licensedTo: payload.licensedTo,
    reason: null,
  }
}

/** True when the licence is past its date but still inside the grace window. */
export function isInGracePeriod(status: LicenseStatus, now = new Date()): boolean {
  if (!status.valid || !status.expiresAt) return false
  return now.getTime() > new Date(status.expiresAt).getTime()
}

const TIER_RANK: Record<LicenseTier, number> = { trial: 0, pro: 1, studio: 2 }

export function tierAllows(current: LicenseTier, required: LicenseTier): boolean {
  return TIER_RANK[current] >= TIER_RANK[required]
}
