import { describe, it, expect, beforeAll } from 'vitest'
import { spawn } from 'node:child_process'
import { mkdtempSync, existsSync, statSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'

import { buildFfmpegArgs } from '../src/main/pipeline/args.js'
import { ProgressParser } from '../src/main/pipeline/progress.js'
import { parseLevelsLine } from '../src/main/pipeline/levels.js'
import { HealthMonitor } from '../src/main/pipeline/health.js'
import { encoderById } from '../src/main/pipeline/encoders.js'
import { MjpegDemuxer } from '../src/main/pipeline/mjpeg.js'
import { DEFAULT_AUDIO, DEFAULT_FRAMING } from '../src/shared/constants.js'
import type { CaptureDevice } from '../src/shared/types.js'

const require = createRequire(import.meta.url)
const FFMPEG: string = require('ffmpeg-static')

const DURATION = 4

/**
 * Synthetic devices. `lavfi` stands in for dshow/avfoundation so the entire
 * production argument builder — graph, encoders, muxers, telemetry — is
 * exercised on a machine with no camera attached.
 */
const videoDevice: CaptureDevice = {
  id: `testsrc2=size=1920x1080:rate=30:duration=${DURATION}`,
  label: 'Test pattern',
  kind: 'video',
  backend: 'lavfi',
}
const audioDevice: CaptureDevice = {
  id: `sine=frequency=440:sample_rate=48000:duration=${DURATION}`,
  label: 'Test tone',
  kind: 'audio',
  backend: 'lavfi',
}

interface RunResult {
  code: number | null
  snapshots: ReturnType<ProgressParser['push']>
  levels: NonNullable<ReturnType<typeof parseLevelsLine>>[]
  previewFrames: Buffer[]
  stderr: string
  health: ReturnType<HealthMonitor['snapshot']>
}

function run(args: string[]): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    // stdout = preview, stderr = logs + meter, fd 3 = progress.
    const child = spawn(FFMPEG, args, { stdio: ['ignore', 'pipe', 'pipe', 'pipe'] })

    const progress = new ProgressParser()
    const demuxer = new MjpegDemuxer()
    const monitor = new HealthMonitor()
    const snapshots: RunResult['snapshots'] = []
    const levels: RunResult['levels'] = []
    const previewFrames: Buffer[] = []
    let stderr = ''
    let stderrLine = ''

    child.stdout?.on('data', (chunk: Buffer) => {
      previewFrames.push(...demuxer.push(chunk))
    })

    child.stderr?.on('data', (chunk: Buffer) => {
      const text = chunk.toString()
      stderr += text
      stderrLine += text
      let nl: number
      while ((nl = stderrLine.indexOf('\n')) !== -1) {
        const line = stderrLine.slice(0, nl)
        stderrLine = stderrLine.slice(nl + 1)
        const parsed = parseLevelsLine(line)
        if (parsed) levels.push(parsed)
        monitor.update({ type: 'stderr', line })
      }
    })

    const progressPipe = child.stdio[3]
    if (progressPipe && 'on' in progressPipe) {
      progressPipe.on('data', (chunk: Buffer) => {
        for (const snap of progress.push(chunk.toString())) {
          snapshots.push(snap)
          monitor.update({ type: 'progress', snapshot: snap })
        }
      })
    }

    child.on('error', reject)
    child.on('close', (code) => {
      resolve({ code, snapshots, levels, previewFrames, stderr, health: monitor.snapshot() })
    })
  })
}

/** Read stream dimensions back out of a produced file. */
function probeResolution(path: string): { width: number; height: number } | null {
  const out = require('node:child_process').spawnSync(FFMPEG, ['-hide_banner', '-i', path], {
    encoding: 'utf8',
  })
  const text = `${out.stderr ?? ''}`
  const m = /Video:.*?(\d{2,5})x(\d{2,5})/.exec(text)
  return m ? { width: Number(m[1]), height: Number(m[2]) } : null
}

describe('ffmpeg pipeline (integration)', () => {
  let dir: string
  let recordPath: string
  let livePath: string
  let result: RunResult

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'vl-e2e-'))
    recordPath = join(dir, 'record.mkv')
    livePath = join(dir, 'live.flv')

    const { args } = buildFfmpegArgs({
      videoDevice,
      audioDevice,
      captureFormat: { width: 1920, height: 1080, fps: 30 },
      framing: { ...DEFAULT_FRAMING },
      audio: { ...DEFAULT_AUDIO, noiseSuppression: 'light', removeRumble: true },
      // Point the "RTMP" leg at a local file. The fifo muxer, the flv muxer and
      // every encoder setting are still exactly what ships. serverUrl must end
      // with '/' and the key must be a bare filename: joining '' with an
      // absolute Windows path used to produce "/C:\..." and fail on Windows.
      stream: {
        enabled: true,
        serverUrl: `${dir.replace(/\\/g, '/')}/`,
        streamKey: 'live.flv',
        target: {
          width: 720,
          height: 1280,
          fps: 30,
          videoBitrateKbps: 3500,
          audioBitrateKbps: 128,
          keyframeIntervalSec: 2,
        },
      },
      record: {
        enabled: true,
        directory: dir,
        filenameTemplate: 'record',
        container: 'mkv',
        target: {
          width: 1080,
          height: 1920,
          fps: 30,
          videoBitrateKbps: 10000,
          audioBitrateKbps: 160,
          keyframeIntervalSec: 2,
        },
        resolvedPath: recordPath,
      },
      preview: true,
      // x264 is the only software H.264 encoder in the test binary. Shipping
      // builds pick a hardware encoder; the graph and muxers are identical.
      encoder: encoderById('libx264')!,
    })

    result = await run(args)
  }, 180_000)

  it('exits cleanly', () => {
    expect(result.code, result.stderr.slice(-2000)).toBe(0)
  })

  it('writes both outputs from a single capture', () => {
    expect(existsSync(recordPath)).toBe(true)
    expect(existsSync(livePath)).toBe(true)
    expect(statSync(recordPath).size).toBeGreaterThan(50_000)
    expect(statSync(livePath).size).toBeGreaterThan(50_000)
  })

  it('produces a true 1080x1920 vertical master', () => {
    expect(probeResolution(recordPath)).toEqual({ width: 1080, height: 1920 })
  })

  it('produces a 720x1280 vertical broadcast', () => {
    expect(probeResolution(livePath)).toEqual({ width: 720, height: 1280 })
  })

  it('records at a visibly higher bitrate than it streams', () => {
    const recordBytes = statSync(recordPath).size
    const liveBytes = statSync(livePath).size
    expect(recordBytes).toBeGreaterThan(liveBytes * 1.5)
  })

  it('reports machine-readable progress throughout', () => {
    expect(result.snapshots.length).toBeGreaterThan(2)
    const last = result.snapshots[result.snapshots.length - 1]
    expect(last.frame).toBeGreaterThan(60)
    expect(last.outTimeUs).toBeGreaterThan(3_000_000)
  })

  it('drives the audio meter from the live graph', () => {
    expect(result.levels.length).toBeGreaterThan(10)
    const peaks = result.levels.flatMap((l) => l.peakDb)
    // A 440 Hz sine is comfortably above the noise floor.
    expect(Math.max(...peaks)).toBeGreaterThan(-40)
  })

  it('emits decodable preview frames on stdout', () => {
    expect(result.previewFrames.length).toBeGreaterThan(5)
    for (const frame of result.previewFrames.slice(0, 5)) {
      // JPEG SOI / EOI markers
      expect(frame[0]).toBe(0xff)
      expect(frame[1]).toBe(0xd8)
      expect(frame[frame.length - 2]).toBe(0xff)
      expect(frame[frame.length - 1]).toBe(0xd9)
    }
  })

  it('never blames the network when writing to a local file', () => {
    // There is no uplink in this run at all, so nothing may be attributed to
    // one — no dropped packets, no reconnects, no network bottleneck.
    expect(result.health.droppedPackets).toBe(0)
    expect(result.health.reconnects).toBe(0)
    expect(result.health.bottleneck).not.toBe('network')
    expect(result.health.health).not.toBe('failed')
  })

  it('attributes any slowdown to the encoder, which is the real constraint here', () => {
    // Two simultaneous software x264 encodes at 1080x1920 and 720x1280 may or
    // may not hit realtime on the machine running these tests. Either verdict
    // is legitimate; blaming the connection would not be.
    if (result.health.health === 'degraded') {
      expect(result.health.bottleneck).toBe('encoder')
      expect(result.health.lastReason).toMatch(/encode|realtime/i)
    } else {
      expect(result.health.health).toBe('good')
      expect(result.health.bottleneck).toBeNull()
    }
  })

  it('leaves the recording playable', () => {
    const header = readFileSync(recordPath).subarray(0, 4)
    expect([...header]).toEqual([0x1a, 0x45, 0xdf, 0xa3]) // EBML magic
  })
})
