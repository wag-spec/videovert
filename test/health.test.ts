import { describe, it, expect } from 'vitest'
import { HealthMonitor, DEFAULT_HEALTH_CONFIG } from '../src/main/pipeline/health.js'
import type { ProgressSnapshot } from '../src/shared/types.js'

const snap = (over: Partial<ProgressSnapshot> = {}): ProgressSnapshot => ({
  frame: 0,
  fps: 30,
  bitrateKbps: 3500,
  totalSizeBytes: 0,
  outTimeUs: 0,
  dupFrames: 0,
  dropFrames: 0,
  speed: 1.0,
  ...over,
})

/** Controllable clock so the tests never depend on wall time. */
function harness(config = {}) {
  let now = 1_000_000
  const monitor = new HealthMonitor(config, () => now)
  return {
    monitor,
    advance: (ms: number) => {
      now += ms
    },
    /** Push `n` healthy progress samples. */
    good: (n: number, dropFrames = 0) => {
      let last
      for (let i = 0; i < n; i++) last = monitor.update({ type: 'progress', snapshot: snap({ dropFrames }) })
      return last!
    },
  }
}

const WARMUP = DEFAULT_HEALTH_CONFIG.warmupSamples

describe('HealthMonitor', () => {
  it('starts unknown', () => {
    expect(new HealthMonitor().snapshot().health).toBe('unknown')
  })

  it('goes green once samples start arriving', () => {
    const h = harness()
    const s = h.good(WARMUP + DEFAULT_HEALTH_CONFIG.recoverAfter)
    expect(s.health).toBe('good')
  })

  it('ignores nonsense speed during encoder warmup', () => {
    const h = harness()
    // speed is 0 while encoders spin up; that must not read as degraded
    for (let i = 0; i < WARMUP; i++) {
      h.monitor.update({ type: 'progress', snapshot: snap({ speed: 0 }) })
    }
    expect(h.monitor.snapshot().health).toBe('good')
  })

  it('goes amber after sustained slow running, not on the first blip', () => {
    const h = harness()
    h.good(WARMUP + 5)
    expect(h.monitor.snapshot().health).toBe('good')

    h.monitor.update({ type: 'progress', snapshot: snap({ speed: 0.8 }) })
    expect(h.monitor.snapshot().health, 'one bad sample must not trip it').toBe('good')

    h.monitor.update({ type: 'progress', snapshot: snap({ speed: 0.8 }) })
    h.monitor.update({ type: 'progress', snapshot: snap({ speed: 0.8 }) })
    expect(h.monitor.snapshot().health).toBe('degraded')
  })

  it('goes amber when frames start dropping', () => {
    const h = harness()
    h.good(WARMUP + 5)
    let drops = 0
    for (let i = 0; i < DEFAULT_HEALTH_CONFIG.degradeAfter; i++) {
      drops += 3
      h.monitor.update({ type: 'progress', snapshot: snap({ dropFrames: drops }) })
    }
    expect(h.monitor.snapshot().health).toBe('degraded')
    expect(h.monitor.snapshot().lastReason).toMatch(/Dropping frames/)
  })

  describe('bottleneck attribution', () => {
    it('blames the encoder when the pipeline is slow but the uplink is fine', () => {
      const h = harness()
      h.good(WARMUP + 5)
      for (let i = 0; i < DEFAULT_HEALTH_CONFIG.degradeAfter; i++) {
        h.monitor.update({ type: 'progress', snapshot: snap({ speed: 0.6 }) })
      }
      const s = h.monitor.snapshot()
      expect(s.health).toBe('degraded')
      expect(s.bottleneck).toBe('encoder')
      expect(s.lastReason).toMatch(/hardware encoder|realtime/i)
      expect(s.droppedPackets).toBe(0)
    })

    it('blames the network the moment the outbound queue overflows', () => {
      const h = harness()
      h.good(WARMUP + 5)
      const s = h.monitor.update({ type: 'stderr', line: 'FIFO queue full' })
      expect(s.bottleneck).toBe('network')
    })

    it('lets clear network evidence win over the ambiguous realtime signal', () => {
      const h = harness()
      h.good(WARMUP + 5)
      h.monitor.update({ type: 'stderr', line: 'FIFO queue full' })
      // A stalled uplink also drags `speed` down; that must not be re-read as
      // an encoder fault and send the user chasing the wrong fix.
      for (let i = 0; i < DEFAULT_HEALTH_CONFIG.degradeAfter; i++) {
        h.monitor.update({ type: 'progress', snapshot: snap({ speed: 0.4 }) })
      }
      const s = h.monitor.snapshot()
      expect(s.bottleneck).toBe('network')
      expect(s.lastReason).toMatch(/Uplink/i)
    })

    it('clears the attribution once healthy again', () => {
      const h = harness()
      h.good(WARMUP + 5)
      for (let i = 0; i < DEFAULT_HEALTH_CONFIG.degradeAfter; i++) {
        h.monitor.update({ type: 'progress', snapshot: snap({ speed: 0.6 }) })
      }
      expect(h.monitor.snapshot().bottleneck).toBe('encoder')
      h.advance(DEFAULT_HEALTH_CONFIG.overflowHoldMs + 1)
      h.good(DEFAULT_HEALTH_CONFIG.recoverAfter)
      const s = h.monitor.snapshot()
      expect(s.health).toBe('good')
      expect(s.bottleneck).toBeNull()
    })
  })

  it('treats a FIFO overflow as an immediate amber', () => {
    const h = harness()
    h.good(WARMUP + 5)
    const s = h.monitor.update({ type: 'stderr', line: '[fifo @ 0x1] FIFO queue full' })
    expect(s.health).toBe('degraded')
    expect(s.droppedPackets).toBe(1)
    expect(s.lastReason).toMatch(/Uplink too slow/)
  })

  it('counts every dropped packet for the session summary', () => {
    const h = harness()
    h.good(WARMUP + 1)
    for (let i = 0; i < 25; i++) {
      h.monitor.update({ type: 'stderr', line: 'FIFO queue full' })
    }
    expect(h.monitor.snapshot().droppedPackets).toBe(25)
  })

  it('returns to green only after a sustained clean run', () => {
    const h = harness()
    h.good(WARMUP + 5)
    h.monitor.update({ type: 'stderr', line: 'FIFO queue full' })
    expect(h.monitor.snapshot().health).toBe('degraded')

    // Still inside the overflow hold window: must stay amber.
    h.advance(1000)
    h.good(DEFAULT_HEALTH_CONFIG.recoverAfter)
    expect(h.monitor.snapshot().health).toBe('degraded')

    // Past the hold window plus a clean streak: back to green.
    h.advance(DEFAULT_HEALTH_CONFIG.overflowHoldMs)
    h.good(DEFAULT_HEALTH_CONFIG.recoverAfter)
    expect(h.monitor.snapshot().health).toBe('good')
  })

  it('does not flap on a single good sample after trouble', () => {
    const h = harness()
    h.good(WARMUP + 5)
    h.monitor.update({ type: 'progress', snapshot: snap({ speed: 0.5 }) })
    h.monitor.update({ type: 'progress', snapshot: snap({ speed: 0.5 }) })
    h.monitor.update({ type: 'progress', snapshot: snap({ speed: 0.5 }) })
    expect(h.monitor.snapshot().health).toBe('degraded')
    h.advance(DEFAULT_HEALTH_CONFIG.overflowHoldMs + 1)
    h.good(1)
    expect(h.monitor.snapshot().health).toBe('degraded')
  })

  it('reports reconnecting and counts attempts', () => {
    const h = harness()
    h.good(WARMUP + 5)
    const s = h.monitor.update({ type: 'stderr', line: '[fifo @ 0x1] Recovery attempt #1' })
    expect(s.health).toBe('reconnecting')
    expect(s.reconnects).toBe(1)
    h.monitor.update({ type: 'stderr', line: 'Recovery attempt #2' })
    expect(h.monitor.snapshot().reconnects).toBe(2)
  })

  it('keeps reconnecting state through further overflow noise', () => {
    const h = harness()
    h.good(WARMUP + 5)
    h.monitor.update({ type: 'stderr', line: 'Recovery attempt #1' })
    h.monitor.update({ type: 'stderr', line: 'FIFO queue full' })
    expect(h.monitor.snapshot().health).toBe('reconnecting')
  })

  it('recovers to green after a successful reconnect', () => {
    const h = harness()
    h.good(WARMUP + 5)
    h.monitor.update({ type: 'stderr', line: 'Recovery attempt #1' })
    expect(h.monitor.snapshot().health).toBe('reconnecting')
    h.advance(DEFAULT_HEALTH_CONFIG.overflowHoldMs + 1)
    h.good(DEFAULT_HEALTH_CONFIG.recoverAfter)
    expect(h.monitor.snapshot().health).toBe('good')
  })

  it('only reports failure when the reconnect budget is exhausted', () => {
    const h = harness()
    h.good(WARMUP + 5)
    h.monitor.update({
      type: 'stderr',
      line: '[fifo @ 0x1] Maximal number of 5 recovery attempts reached.',
    })
    expect(h.monitor.snapshot().health).toBe('failed')
  })

  it('never reports failure from congestion alone — the core promise', () => {
    const h = harness()
    h.good(WARMUP + 2)
    // Hammer it with everything a bad hotel wifi produces for a long while.
    for (let i = 0; i < 500; i++) {
      h.monitor.update({ type: 'stderr', line: 'FIFO queue full' })
      h.monitor.update({ type: 'progress', snapshot: snap({ speed: 0.3, dropFrames: i * 5 }) })
      h.advance(1000)
      h.monitor.update({ type: 'tick' })
    }
    const s = h.monitor.snapshot()
    expect(s.health).toBe('degraded')
    expect(s.health).not.toBe('failed')
  })

  it('surfaces generic network errors as amber', () => {
    const h = harness()
    h.good(WARMUP + 5)
    const s = h.monitor.update({ type: 'stderr', line: 'rtmps://... Broken pipe' })
    expect(s.health).toBe('degraded')
  })

  it('ignores unrelated log noise', () => {
    const h = harness()
    h.good(WARMUP + DEFAULT_HEALTH_CONFIG.recoverAfter)
    h.monitor.update({ type: 'stderr', line: '[libx264 @ 0x1] frame I:25 Avg QP:21.5' })
    expect(h.monitor.snapshot().health).toBe('good')
  })

  it('resets cleanly between sessions', () => {
    const h = harness()
    h.good(WARMUP + 5)
    h.monitor.update({ type: 'stderr', line: 'FIFO queue full' })
    h.monitor.update({ type: 'stderr', line: 'Recovery attempt #1' })
    h.monitor.update({ type: 'reset' })
    const s = h.monitor.snapshot()
    expect(s.health).toBe('unknown')
    expect(s.droppedPackets).toBe(0)
    expect(s.reconnects).toBe(0)
    expect(s.lastReason).toBeNull()
  })
})
