import { describe, it, expect } from 'vitest'
import { mkdtempSync, existsSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { spawnSync } from 'node:child_process'

import { PipelineSupervisor } from '../src/main/pipeline/supervisor.js'
import { buildFfmpegArgs } from '../src/main/pipeline/args.js'
import { encoderById } from '../src/main/pipeline/encoders.js'
import { DEFAULT_AUDIO, DEFAULT_FRAMING } from '../src/shared/constants.js'
import type { AudioLevels, ProgressSnapshot } from '../src/shared/types.js'

const require = createRequire(import.meta.url)
const FFMPEG: string = require('ffmpeg-static')

/** Duration reported by the container, in seconds. */
function probeDuration(path: string): number {
  const out = spawnSync(FFMPEG, ['-hide_banner', '-i', path], { encoding: 'utf8' })
  const m = /Duration:\s*(\d+):(\d+):([\d.]+)/.exec(out.stderr ?? '')
  if (!m) return 0
  return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3])
}

function buildLongSession(recordPath: string) {
  return buildFfmpegArgs({
    // No `duration=` — this source runs until it is told to stop, which is what
    // makes it a real test of graceful shutdown.
    videoDevice: {
      id: 'testsrc2=size=1280x720:rate=30',
      label: 'test',
      kind: 'video',
      backend: 'lavfi',
    },
    audioDevice: {
      id: 'sine=frequency=440:sample_rate=48000',
      label: 'tone',
      kind: 'audio',
      backend: 'lavfi',
    },
    captureFormat: { width: 1280, height: 720, fps: 30 },
    framing: { ...DEFAULT_FRAMING },
    audio: { ...DEFAULT_AUDIO },
    stream: null,
    record: {
      enabled: true,
      directory: '',
      filenameTemplate: 'r',
      container: 'mkv',
      target: {
        width: 405,
        height: 720,
        fps: 30,
        videoBitrateKbps: 2000,
        audioBitrateKbps: 160,
        keyframeIntervalSec: 2,
      },
      resolvedPath: recordPath,
    },
    preview: true,
    encoder: encoderById('libx264')!,
  }).args
}

describe('PipelineSupervisor (integration)', () => {
  it('stops gracefully and leaves a finalised, playable recording', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vl-sup-'))
    const recordPath = join(dir, 'session.mkv')

    const supervisor = new PipelineSupervisor({
      ffmpegPath: FFMPEG,
      args: buildLongSession(recordPath),
      autoRestart: false,
    })

    const states: string[] = []
    const progress: ProgressSnapshot[] = []
    const levels: AudioLevels[] = []
    let previewFrames = 0

    supervisor.on('state', (s) => states.push(s))
    supervisor.on('progress', (p) => progress.push(p))
    supervisor.on('levels', (l) => levels.push(l))
    supervisor.on('preview', () => {
      previewFrames += 1
    })

    supervisor.start()

    // Let it record for a while.
    await new Promise((r) => setTimeout(r, 4000))
    expect(supervisor.getState()).toBe('running')

    await supervisor.stop()

    expect(supervisor.getState()).toBe('idle')
    expect(states).toContain('starting')
    expect(states).toContain('running')
    expect(states).toContain('idle')

    // The file must be complete: a container with a real duration, not a
    // truncated stub. This is what "q" buys us over kill().
    expect(existsSync(recordPath)).toBe(true)
    expect(statSync(recordPath).size).toBeGreaterThan(10_000)
    const duration = probeDuration(recordPath)
    expect(duration).toBeGreaterThan(1)

    // Telemetry flowed the whole time.
    expect(progress.length).toBeGreaterThan(1)
    expect(levels.length).toBeGreaterThan(5)
    expect(previewFrames).toBeGreaterThan(5)
  }, 60_000)

  it('reports a failure instead of hanging when FFmpeg cannot start', async () => {
    const supervisor = new PipelineSupervisor({
      ffmpegPath: FFMPEG,
      args: ['-f', 'lavfi', '-i', 'this_is_not_a_real_filter', '-f', 'null', '-'],
      autoRestart: false,
    })

    const exit = new Promise<{ code: number | null; expected: boolean }>((resolve) => {
      supervisor.on('exit', (code, expected) => resolve({ code, expected }))
    })

    supervisor.start()
    const result = await exit

    expect(result.code).not.toBe(0)
    expect(result.expected).toBe(false)
    expect(supervisor.getState()).toBe('error')
    expect(supervisor.getRecentLog().join('\n')).toMatch(/error|invalid|no such/i)
  }, 30_000)

  it('keeps meter spam out of the diagnostic log', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vl-log-'))
    const supervisor = new PipelineSupervisor({
      ffmpegPath: FFMPEG,
      args: buildLongSession(join(dir, 'r.mkv')),
      autoRestart: false,
    })

    supervisor.start()
    await new Promise((r) => setTimeout(r, 3000))
    await supervisor.stop()

    const log = supervisor.getRecentLog()
    expect(log.some((l) => l.includes('FTPK:'))).toBe(false)
    // But real information is still there.
    expect(log.length).toBeGreaterThan(0)
  }, 60_000)
})
