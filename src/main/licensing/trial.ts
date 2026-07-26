import type { LicenseStatus } from '../../shared/types.js'

export const TRIAL_DAYS = 14

export interface TrialRecord {
  /** ISO date the trial started. */
  startedAt: string
  /** Highest wall-clock time we have ever observed, to catch clock rollback. */
  lastSeenAt: string
}

export interface TrialEvaluation {
  status: LicenseStatus
  /** Write this back to storage if it differs from what was read. */
  record: TrialRecord
}

/**
 * Evaluate the free trial.
 *
 * Clock rollback is the obvious attack and also an honest accident — laptops
 * come back from a dead battery in 1970. We track the latest time ever seen; if
 * the clock is now behind that, we trust the stored high-water mark instead of
 * the system clock. That neutralises rollback without ever punishing someone
 * whose timezone changed.
 */
export function evaluateTrial(
  existing: TrialRecord | null,
  now: Date = new Date(),
): TrialEvaluation {
  const nowMs = now.getTime()

  if (!existing) {
    const iso = now.toISOString()
    return {
      record: { startedAt: iso, lastSeenAt: iso },
      status: {
        valid: true,
        tier: 'trial',
        expiresAt: new Date(nowMs + TRIAL_DAYS * 86_400_000).toISOString(),
        trialDaysLeft: TRIAL_DAYS,
        licensedTo: null,
        reason: null,
      },
    }
  }

  const startedMs = new Date(existing.startedAt).getTime()
  const lastSeenMs = new Date(existing.lastSeenAt).getTime()

  if (Number.isNaN(startedMs)) {
    // Corrupted record: restart the trial rather than locking someone out of
    // software they may not even have paid for yet.
    return evaluateTrial(null, now)
  }

  const effectiveNow = Number.isNaN(lastSeenMs) ? nowMs : Math.max(nowMs, lastSeenMs)
  const elapsedDays = (effectiveNow - startedMs) / 86_400_000
  const daysLeft = Math.max(0, Math.ceil(TRIAL_DAYS - elapsedDays))
  const expiresAt = new Date(startedMs + TRIAL_DAYS * 86_400_000).toISOString()

  const record: TrialRecord = {
    startedAt: existing.startedAt,
    lastSeenAt: new Date(effectiveNow).toISOString(),
  }

  if (elapsedDays >= TRIAL_DAYS) {
    return {
      record,
      status: {
        valid: false,
        tier: 'trial',
        expiresAt,
        trialDaysLeft: 0,
        licensedTo: null,
        reason: 'Trial expired',
      },
    }
  }

  return {
    record,
    status: {
      valid: true,
      tier: 'trial',
      expiresAt,
      trialDaysLeft: daysLeft,
      licensedTo: null,
      reason: null,
    },
  }
}
