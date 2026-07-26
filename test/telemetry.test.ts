import { describe, it, expect } from 'vitest'
import { ProgressParser, toSnapshot } from '../src/main/pipeline/progress.js'
import {
  parseLevelsLine,
  isMeterLine,
  peakToMeterFraction,
  SILENCE_FLOOR_DB,
} from '../src/main/pipeline/levels.js'

const BLOCK = [
  'frame=120',
  'fps=30.01',
  'stream_0_0_q=23.0',
  'bitrate=3502.1kbits/s',
  'total_size=1750000',
  'out_time_us=4000000',
  'out_time_ms=4000000',
  'out_time=00:00:04.000000',
  'dup_frames=0',
  'drop_frames=2',
  'speed=1.00x',
  'progress=continue',
  '',
].join('\n')

describe('ProgressParser', () => {
  it('emits one snapshot per block', () => {
    const p = new ProgressParser()
    const out = p.push(BLOCK)
    expect(out).toHaveLength(1)
    expect(out[0].frame).toBe(120)
    expect(out[0].fps).toBeCloseTo(30.01)
    expect(out[0].bitrateKbps).toBeCloseTo(3502.1)
    expect(out[0].dropFrames).toBe(2)
    expect(out[0].speed).toBeCloseTo(1.0)
    expect(out[0].outTimeUs).toBe(4_000_000)
  })

  it('reassembles blocks split across arbitrary chunk boundaries', () => {
    const p = new ProgressParser()
    const collected = []
    // Feed one character at a time — the pathological case for a stream parser.
    for (const ch of BLOCK) collected.push(...p.push(ch))
    expect(collected).toHaveLength(1)
    expect(collected[0].frame).toBe(120)
    expect(collected[0].speed).toBeCloseTo(1.0)
  })

  it('handles several blocks arriving in one chunk', () => {
    const p = new ProgressParser()
    const out = p.push(BLOCK + BLOCK + BLOCK)
    expect(out).toHaveLength(3)
  })

  it('does not emit a partial block', () => {
    const p = new ProgressParser()
    expect(p.push('frame=10\nfps=30\n')).toHaveLength(0)
    expect(p.push('progress=continue\n')).toHaveLength(1)
  })

  it('treats N/A bitrate and speed as zero rather than NaN', () => {
    const s = toSnapshot({ bitrate: 'N/A', speed: 'N/A', frame: '5' })
    expect(s.bitrateKbps).toBe(0)
    expect(s.speed).toBe(0)
    expect(s.frame).toBe(5)
    expect(Number.isNaN(s.speed)).toBe(false)
  })

  it('recognises the terminal block', () => {
    const p = new ProgressParser()
    const out = p.push(BLOCK.replace('progress=continue', 'progress=end'))
    expect(out).toHaveLength(1)
  })

  it('ignores malformed lines without throwing', () => {
    const p = new ProgressParser()
    expect(() => p.push('garbage without equals\n\n\nprogress=continue\n')).not.toThrow()
  })
})

// Real ebur128 output, captured from ffmpeg 7.0.2.
const METER_LINE =
  '[Parsed_ebur128_12 @ 0x7f1] t: 1.29998  TARGET:-23 LUFS    M: -18.4 S: -19.1     ' +
  'I: -20.2 LUFS       LRA:   2.1 LU  FTPK: -8.1 -8.4 dBFS  TPK: -6.0 -6.2 dBFS'

describe('parseLevelsLine', () => {
  it('extracts per-channel true peak and loudness', () => {
    const levels = parseLevelsLine(METER_LINE)
    expect(levels).not.toBeNull()
    expect(levels!.peakDb).toEqual([-8.1, -8.4])
    expect(levels!.momentaryLufs).toBeCloseTo(-18.4)
    expect(levels!.shortTermLufs).toBeCloseTo(-19.1)
  })

  it('handles mono', () => {
    const levels = parseLevelsLine(METER_LINE.replace('FTPK: -8.1 -8.4', 'FTPK: -12.5'))
    expect(levels!.peakDb).toEqual([-12.5])
  })

  it('clamps the digital-silence floor', () => {
    const silent = METER_LINE
      .replace('M: -18.4 S: -19.1', 'M: -120.7 S: -120.7')
      .replace('FTPK: -8.1 -8.4', 'FTPK: -120.7 -120.7')
    const levels = parseLevelsLine(silent)
    expect(levels!.peakDb).toEqual([SILENCE_FLOOR_DB, SILENCE_FLOOR_DB])
    expect(levels!.momentaryLufs).toBe(SILENCE_FLOOR_DB)
  })

  it('returns null for unrelated log lines', () => {
    expect(parseLevelsLine('[libx264 @ 0x1] frame I:2 Avg QP:19')).toBeNull()
    expect(parseLevelsLine('')).toBeNull()
    expect(parseLevelsLine('FTPK: but not really a meter line')).toBeNull()
  })

  it('identifies meter lines so they can be kept out of the log file', () => {
    expect(isMeterLine(METER_LINE)).toBe(true)
    expect(isMeterLine('[Parsed_ebur128_0 @ 0x1] Summary:')).toBe(true)
    expect(isMeterLine('[dshow @ 0x1] Could not open video device')).toBe(false)
  })
})

describe('peakToMeterFraction', () => {
  it('pins the ends', () => {
    expect(peakToMeterFraction(0)).toBe(1)
    expect(peakToMeterFraction(-70)).toBe(0)
    expect(peakToMeterFraction(-90)).toBe(0)
  })

  it('rises monotonically', () => {
    let prev = -1
    for (let db = -70; db <= 0; db += 2) {
      const v = peakToMeterFraction(db)
      expect(v).toBeGreaterThanOrEqual(prev)
      prev = v
    }
  })

  it('gives speech level a usable part of the scale', () => {
    // A presenter peaking around -12 dBFS should land in the upper half, not
    // pinned to the far right or squashed into nothing.
    const v = peakToMeterFraction(-12)
    expect(v).toBeGreaterThan(0.55)
    expect(v).toBeLessThan(0.95)
  })
})
