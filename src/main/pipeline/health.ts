import type { ProgressSnapshot, StreamHealth } from '../../shared/types.js'

/**
 * Patterns taken from the strings FFmpeg's fifo muxer actually emits
 * (libavformat/fifo.c), not from guesswork.
 */
export const FIFO_OVERFLOW = /FIFO queue full/i
export const FIFO_RECOVERY_ATTEMPT = /Recovery attempt #(\d+)/i
export const FIFO_RECOVERY_EXHAUSTED = /Maximal number of \d+ recovery attempts reached/i
export const CONNECTION_FAILED = /(Failed to reconnect|Reconnect failed|Connection refused|Broken pipe|End of file|Operation timed out|I\/O error)/i

export type HealthEvent =
  | { type: 'progress'; snapshot: ProgressSnapshot }
  | { type: 'stderr'; line: string }
  | { type: 'tick' }
  | { type: 'reset' }

export interface HealthConfig {
  /** Consecutive bad samples before we go amber. */
  degradeAfter: number
  /** Consecutive clean samples before we go back to green. */
  recoverAfter: number
  /** `speed` below this means the pipeline is not keeping up with realtime. */
  minSpeed: number
  /** A queue overflow keeps us amber for at least this long. */
  overflowHoldMs: number
  /** Ignore the first samples while encoders spin up and speed is meaningless. */
  warmupSamples: number
}

export const DEFAULT_HEALTH_CONFIG: HealthConfig = {
  degradeAfter: 3,
  recoverAfter: 5,
  minSpeed: 0.95,
  overflowHoldMs: 4000,
  warmupSamples: 3,
}

/**
 * What is actually holding the session back.
 *
 * This distinction matters more than the colour of the button: a slow uplink
 * and a saturated CPU both show amber, but the user fixes them in completely
 * different ways. Telling someone their internet is weak when their encoder is
 * the bottleneck sends them to reset a router that was never the problem.
 */
export type Bottleneck = 'network' | 'encoder' | null

export interface HealthSnapshot {
  health: StreamHealth
  bottleneck: Bottleneck
  droppedPackets: number
  reconnects: number
  lastReason: string | null
}

/**
 * Decides whether the go-live button is green, amber or red.
 *
 * The rule the whole feature rests on: a struggling uplink must never stop the
 * broadcast. Degradation is reported, never acted on. Only an exhausted
 * reconnect budget — which we configure as unlimited — or an explicit stop ends
 * a session.
 *
 * Hysteresis in both directions stops the indicator strobing on a connection
 * that is merely marginal, which is worse than useless to someone presenting.
 */
export class HealthMonitor {
  private config: HealthConfig
  private state: StreamHealth = 'unknown'
  private badStreak = 0
  private goodStreak = 0
  private samples = 0
  private lastDropFrames = 0
  private lastOverflowAt = 0
  private droppedPackets = 0
  private reconnects = 0
  private reason: string | null = null
  private bottleneck: Bottleneck = null
  private now: () => number

  constructor(config: Partial<HealthConfig> = {}, now: () => number = Date.now) {
    this.config = { ...DEFAULT_HEALTH_CONFIG, ...config }
    this.now = now
  }

  reset(): void {
    this.state = 'unknown'
    this.badStreak = 0
    this.goodStreak = 0
    this.samples = 0
    this.lastDropFrames = 0
    this.lastOverflowAt = 0
    this.droppedPackets = 0
    this.reconnects = 0
    this.reason = null
    this.bottleneck = null
  }

  snapshot(): HealthSnapshot {
    return {
      health: this.state,
      bottleneck: this.bottleneck,
      droppedPackets: this.droppedPackets,
      reconnects: this.reconnects,
      lastReason: this.reason,
    }
  }

  update(event: HealthEvent): HealthSnapshot {
    switch (event.type) {
      case 'reset':
        this.reset()
        break
      case 'stderr':
        this.handleStderr(event.line)
        break
      case 'progress':
        this.handleProgress(event.snapshot)
        break
      case 'tick':
        this.expireOverflowHold()
        break
    }
    return this.snapshot()
  }

  private handleStderr(line: string): void {
    if (FIFO_OVERFLOW.test(line)) {
      this.droppedPackets += 1
      this.lastOverflowAt = this.now()
      this.reason = 'Uplink too slow — dropping packets to stay connected'
      this.bottleneck = 'network'
      if (this.state !== 'reconnecting') {
        this.state = 'degraded'
      }
      this.goodStreak = 0
      return
    }

    if (FIFO_RECOVERY_ATTEMPT.test(line)) {
      this.reconnects += 1
      this.state = 'reconnecting'
      this.reason = 'Connection lost — reconnecting'
      this.bottleneck = 'network'
      this.goodStreak = 0
      return
    }

    if (FIFO_RECOVERY_EXHAUSTED.test(line)) {
      this.state = 'failed'
      this.reason = 'Reconnect attempts exhausted'
      this.bottleneck = 'network'
      return
    }

    if (CONNECTION_FAILED.test(line) && this.state !== 'failed') {
      this.state = this.state === 'reconnecting' ? 'reconnecting' : 'degraded'
      this.reason = 'Network error on the outbound stream'
      this.bottleneck = 'network'
      this.goodStreak = 0
    }
  }

  private handleProgress(snapshot: ProgressSnapshot): void {
    this.samples += 1

    const newDrops = Math.max(0, snapshot.dropFrames - this.lastDropFrames)
    this.lastDropFrames = snapshot.dropFrames

    if (this.samples <= this.config.warmupSamples) {
      // Speed is nonsense until the encoders have settled; only take the
      // baseline drop counter from this window.
      if (this.state === 'unknown') this.state = 'good'
      return
    }

    const slow = snapshot.speed > 0 && snapshot.speed < this.config.minSpeed
    const dropping = newDrops > 0
    const recentOverflow = this.now() - this.lastOverflowAt < this.config.overflowHoldMs

    if (slow || dropping || recentOverflow) {
      this.badStreak += 1
      this.goodStreak = 0
      if (this.badStreak >= this.config.degradeAfter && this.state !== 'reconnecting') {
        this.state = 'degraded'
        if (recentOverflow) {
          // The outbound queue overflowing is unambiguous evidence of the
          // network, so it wins over the ambiguous realtime signals.
          this.bottleneck = 'network'
          this.reason = 'Uplink too slow — dropping packets to stay connected'
        } else {
          // Falling behind realtime with a healthy outbound queue means the
          // machine cannot encode fast enough. Blaming the connection here
          // would send the user to reboot a router that is working fine.
          this.bottleneck = 'encoder'
          this.reason = dropping
            ? 'Dropping frames — this machine cannot encode fast enough'
            : 'Encoding slower than realtime — try a hardware encoder or a lower recording resolution'
        }
      }
      return
    }

    this.goodStreak += 1
    this.badStreak = 0
    if (this.goodStreak >= this.config.recoverAfter) {
      this.state = 'good'
      this.reason = null
      this.bottleneck = null
    }
  }

  private expireOverflowHold(): void {
    if (
      this.state === 'degraded' &&
      this.lastOverflowAt > 0 &&
      this.now() - this.lastOverflowAt >= this.config.overflowHoldMs &&
      this.goodStreak >= this.config.recoverAfter
    ) {
      this.state = 'good'
      this.reason = null
      this.bottleneck = null
    }
  }
}
