import { describe, it, expect } from 'vitest'
import { buildFilterGraph, escapeFilterValue, type GraphBranch } from '../src/main/pipeline/graph.js'
import { DEFAULT_AUDIO, DEFAULT_FRAMING } from '../src/shared/constants.js'
import type { AudioSettings, Framing } from '../src/shared/types.js'

const framing = (over: Partial<Framing> = {}): Framing => ({ ...DEFAULT_FRAMING, ...over })
const audio = (over: Partial<AudioSettings> = {}): AudioSettings => ({ ...DEFAULT_AUDIO, ...over })

const BRANCHES: Record<string, GraphBranch> = {
  record: { id: 'record', width: 1080, height: 1920, fps: 30 },
  live: { id: 'live', width: 720, height: 1280, fps: 30 },
  preview: { id: 'preview', width: 360, height: 640, fps: 15 },
}

function build(over: Partial<Parameters<typeof buildFilterGraph>[0]> = {}) {
  return buildFilterGraph({
    source: { width: 1920, height: 1080 },
    framing: framing(),
    audio: audio(),
    videoInput: 0,
    audioInput: 1,
    branches: [BRANCHES.record, BRANCHES.live, BRANCHES.preview],
    meter: true,
    ...over,
  })
}

describe('escapeFilterValue', () => {
  it('escapes a Windows path so it survives the filtergraph parser', () => {
    expect(escapeFilterValue('C:\\Program Files\\VL\\model.rnnn')).toBe(
      'C\\:\\\\Program Files\\\\VL\\\\model.rnnn',
    )
  })

  it('escapes graph separators that would otherwise split the filter', () => {
    expect(escapeFilterValue('a,b;c[d]')).toBe('a\\,b\\;c\\[d\\]')
  })

  it('leaves a plain posix path alone', () => {
    expect(escapeFilterValue('/usr/share/model.rnnn')).toBe('/usr/share/model.rnnn')
  })
})

describe('buildFilterGraph', () => {
  it('rejects a graph with no outputs', () => {
    expect(() => build({ branches: [] })).toThrow(/at least one output branch/)
  })

  it('crops once and splits, so every output shares identical framing', () => {
    const g = build()
    expect(g.filterComplex).toContain('crop=606:1080:656:0')
    expect(g.filterComplex).toContain('split=3')
    // exactly one crop in the whole graph
    expect(g.filterComplex.match(/crop=/g)).toHaveLength(1)
  })

  it('labels every requested branch', () => {
    const g = build()
    expect(g.video.record).toBe('[v_record]')
    expect(g.video.live).toBe('[v_live]')
    expect(g.video.preview).toBe('[v_preview]')
    expect(g.filterComplex).toContain('scale=1080:1920')
    expect(g.filterComplex).toContain('scale=720:1280')
    expect(g.filterComplex).toContain('scale=360:640')
  })

  it('gives the preview its own lower framerate', () => {
    const g = build()
    expect(g.filterComplex).toMatch(/scale=360:640:flags=bicubic,fps=15/)
    expect(g.filterComplex).toMatch(/scale=720:1280:flags=bicubic,fps=30/)
  })

  it('does not route audio to the preview branch', () => {
    const g = build()
    expect(g.audio.preview).toBeUndefined()
    expect(g.audio.record).toBe('[a_record]')
    expect(g.audio.live).toBe('[a_live]')
  })

  it('mirrors before cropping when asked', () => {
    const g = build({ framing: framing({ mirror: true }) })
    expect(g.filterComplex.indexOf('hflip')).toBeLessThan(g.filterComplex.indexOf('crop='))
  })

  it('omits hflip when mirroring is off', () => {
    expect(build().filterComplex).not.toContain('hflip')
  })

  describe('A/V sync offset', () => {
    it('delays audio for a positive offset', () => {
      const g = build({ audio: audio({ syncOffsetMs: 120 }) })
      expect(g.filterComplex).toContain('adelay=120:all=1')
      expect(g.filterComplex).not.toContain('setpts=PTS+')
    })

    it('delays video for a negative offset', () => {
      const g = build({ audio: audio({ syncOffsetMs: -80 }) })
      expect(g.filterComplex).toContain('setpts=PTS+0.0800/TB')
      expect(g.filterComplex).not.toContain('adelay=')
    })

    it('delays neither side at zero', () => {
      const g = build({ audio: audio({ syncOffsetMs: 0 }) })
      expect(g.filterComplex).not.toContain('adelay=')
      expect(g.filterComplex).not.toContain('setpts=PTS+')
    })

    it('never delays both sides at once', () => {
      for (const offset of [-500, -1, 0, 1, 500]) {
        const g = build({ audio: audio({ syncOffsetMs: offset }) })
        const both = g.filterComplex.includes('adelay=') && g.filterComplex.includes('setpts=PTS+')
        expect(both, `offset ${offset}`).toBe(false)
      }
    })
  })

  describe('noise suppression', () => {
    it('adds nothing when off', () => {
      const g = build({ audio: audio({ noiseSuppression: 'off' }) })
      expect(g.filterComplex).not.toContain('afftdn')
      expect(g.filterComplex).not.toContain('arnndn')
    })

    it('uses spectral subtraction on light', () => {
      const g = build({ audio: audio({ noiseSuppression: 'light' }) })
      expect(g.filterComplex).toContain('afftdn=nr=12')
    })

    it('uses RNNoise on strong when a model is available', () => {
      const g = build({
        audio: audio({ noiseSuppression: 'strong' }),
        rnnoiseModelPath: '/opt/vl/sh.rnnn',
      })
      expect(g.filterComplex).toContain("arnndn=m='/opt/vl/sh.rnnn'")
    })

    it('falls back to stronger afftdn rather than silently doing nothing', () => {
      const g = build({ audio: audio({ noiseSuppression: 'strong' }) })
      expect(g.filterComplex).not.toContain('arnndn')
      expect(g.filterComplex).toContain('afftdn=nr=24')
    })

    it('escapes a Windows model path inside the graph', () => {
      const g = build({
        audio: audio({ noiseSuppression: 'strong' }),
        rnnoiseModelPath: 'C:\\Program Files\\VL\\sh.rnnn',
      })
      expect(g.filterComplex).toContain("arnndn=m='C\\:\\\\Program Files\\\\VL\\\\sh.rnnn'")
    })
  })

  it('applies the rumble high-pass only when enabled', () => {
    expect(build().filterComplex).not.toContain('highpass')
    expect(build({ audio: audio({ removeRumble: true }) }).filterComplex).toContain('highpass=f=80')
  })

  it('applies gain only when non-zero', () => {
    expect(build().filterComplex).not.toContain('volume=')
    expect(build({ audio: audio({ gainDb: -6 }) }).filterComplex).toContain('volume=-6dB')
  })

  it('taps the meter off the processed audio', () => {
    const g = build()
    expect(g.meter).toBe('[a_meter_out]')
    expect(g.filterComplex).toContain('ebur128=peak=true:framelog=info')
  })

  it('uses framelog=info, because verbose is invisible at our log level', () => {
    expect(build().filterComplex).not.toContain('framelog=verbose')
  })

  it('omits the meter when there is no audio device', () => {
    const g = build({ meter: false })
    expect(g.meter).toBeNull()
    expect(g.filterComplex).not.toContain('ebur128')
  })

  it('skips asplit when only one consumer needs audio', () => {
    const g = build({ branches: [BRANCHES.live], meter: false })
    expect(g.filterComplex).not.toContain('asplit')
    expect(g.audio.live).toBe('[a_live]')
  })

  it('splits audio for one output plus the meter', () => {
    const g = build({ branches: [BRANCHES.live], meter: true })
    expect(g.filterComplex).toContain('asplit=2')
  })

  it('handles record-only with no stream', () => {
    const g = build({ branches: [BRANCHES.record, BRANCHES.preview] })
    expect(g.video.live).toBeUndefined()
    expect(g.video.record).toBe('[v_record]')
    expect(g.filterComplex).toContain('split=2')
  })

  it('handles stream-only with the preview disabled', () => {
    const g = build({ branches: [BRANCHES.live] })
    expect(g.filterComplex).toContain('split=1')
    expect(g.video.preview).toBeUndefined()
  })

  it('resamples audio to the configured rate to fight device clock drift', () => {
    const g = build()
    expect(g.filterComplex).toContain('aresample=48000:async=1')
  })

  it('produces a graph with balanced pad labels', () => {
    const g = build()
    const opens = (g.filterComplex.match(/\[/g) ?? []).length
    const closes = (g.filterComplex.match(/\]/g) ?? []).length
    expect(opens).toBe(closes)
  })
})
