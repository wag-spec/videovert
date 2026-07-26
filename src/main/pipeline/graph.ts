import { computeCrop } from './framing.js'
import type { AudioSettings, Framing, VideoFormat } from '../../shared/types.js'

export type BranchId = 'record' | 'live' | 'preview'

export interface GraphBranch {
  id: BranchId
  width: number
  height: number
  fps: number
}

export interface GraphOptions {
  source: Pick<VideoFormat, 'width' | 'height'>
  framing: Framing
  audio: AudioSettings
  /** FFmpeg input index carrying video, usually 0. */
  videoInput: number
  /** FFmpeg input index carrying audio, usually 1. */
  audioInput: number
  branches: GraphBranch[]
  /** Emit an ebur128 branch that drives the on-screen audio meter. */
  meter: boolean
  /** Absolute path to an RNNoise model, enabling `strong` noise suppression. */
  rnnoiseModelPath?: string
}

export interface BuiltGraph {
  filterComplex: string
  /** Branch id -> pad label including brackets, e.g. `[v_live]`. */
  video: Record<string, string>
  audio: Record<string, string>
  meter: string | null
}

/**
 * Escape a value being embedded in a filtergraph argument.
 *
 * FFmpeg parses the graph in layers, so a Windows path like
 * `C:\Users\me\model.rnnn` has to survive both the argument splitter (`:`)
 * and the escape layer (`\`). Order matters: backslashes first.
 */
export function escapeFilterValue(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/:/g, '\\:')
    .replace(/'/g, "\\'")
    .replace(/\[/g, '\\[')
    .replace(/\]/g, '\\]')
    .replace(/,/g, '\\,')
    .replace(/;/g, '\\;')
}

function chain(filters: string[]): string {
  const used = filters.filter((f) => f.length > 0)
  return used.length > 0 ? used.join(',') : 'null'
}

function achain(filters: string[]): string {
  const used = filters.filter((f) => f.length > 0)
  return used.length > 0 ? used.join(',') : 'anull'
}

function buildDenoise(audio: AudioSettings, modelPath?: string): string {
  switch (audio.noiseSuppression) {
    case 'off':
      return ''
    case 'light':
      // Spectral subtraction. Transparent on speech, removes steady hiss,
      // fan noise and air conditioning.
      return 'afftdn=nr=12:nf=-25:tn=1'
    case 'strong':
      // RNNoise is dramatically better on non-stationary noise (traffic,
      // keyboard, room chatter) but needs a model file shipped alongside.
      // Without one, fall back to aggressive spectral subtraction rather
      // than silently doing nothing.
      return modelPath
        ? `arnndn=m='${escapeFilterValue(modelPath)}'`
        : 'afftdn=nr=24:nf=-30:tn=1'
    default:
      return ''
    }
}

/**
 * Build the single `-filter_complex` graph that feeds every output.
 *
 * One capture, one crop, then a split — so the recording and the broadcast are
 * guaranteed to be frame-identical in framing, and the camera is only opened
 * once (most UVC webcams refuse a second open).
 *
 * A/V sync is expressed as one signed number: positive delays audio, negative
 * delays video. Only one side is ever delayed, so we never stack latency.
 */
export function buildFilterGraph(options: GraphOptions): BuiltGraph {
  const { source, framing, audio, videoInput, audioInput, branches, meter } = options

  if (branches.length === 0) {
    throw new Error('buildFilterGraph: at least one output branch is required')
  }

  const crop = computeCrop(source, framing)
  const segments: string[] = []

  // ---- video ------------------------------------------------------------
  const videoDelayMs = audio.syncOffsetMs < 0 ? -audio.syncOffsetMs : 0
  const preSplit = chain([
    framing.mirror ? 'hflip' : '',
    `crop=${crop.width}:${crop.height}:${crop.x}:${crop.y}`,
    videoDelayMs > 0 ? `setpts=PTS+${(videoDelayMs / 1000).toFixed(4)}/TB` : '',
  ])

  const videoLabels: Record<string, string> = {}
  const splitOuts = branches.map((b) => `vs_${b.id}`)

  segments.push(
    `[${videoInput}:v]${preSplit},split=${branches.length}` +
      splitOuts.map((l) => `[${l}]`).join(''),
  )

  for (const [i, branch] of branches.entries()) {
    const label = `v_${branch.id}`
    videoLabels[branch.id] = `[${label}]`
    segments.push(
      `[${splitOuts[i]}]scale=${branch.width}:${branch.height}:flags=bicubic,` +
        `fps=${branch.fps},setsar=1[${label}]`,
    )
  }

  // ---- audio ------------------------------------------------------------
  const audioDelayMs = audio.syncOffsetMs > 0 ? audio.syncOffsetMs : 0
  const preASplit = achain([
    `aresample=${audio.sampleRate}:async=1:first_pts=0`,
    audio.gainDb !== 0 ? `volume=${audio.gainDb}dB` : '',
    audioDelayMs > 0 ? `adelay=${Math.round(audioDelayMs)}:all=1` : '',
    audio.removeRumble ? 'highpass=f=80' : '',
    buildDenoise(audio, options.rnnoiseModelPath),
  ])

  // The preview branch carries no audio; the meter gets its own tap.
  const audioConsumers = branches.filter((b) => b.id !== 'preview').map((b) => b.id)
  const aSplitTargets = [...audioConsumers, ...(meter ? ['meter'] : [])]

  const audioLabels: Record<string, string> = {}
  let meterLabel: string | null = null

  if (aSplitTargets.length === 0) {
    segments.push(`[${audioInput}:a]${preASplit}[a_null]`)
  } else if (aSplitTargets.length === 1) {
    const only = aSplitTargets[0]
    const label = `a_${only}`
    segments.push(`[${audioInput}:a]${preASplit}[${label}]`)
    if (only === 'meter') meterLabel = `[${label}]`
    else audioLabels[only] = `[${label}]`
  } else {
    const outs = aSplitTargets.map((id) => `a_${id}`)
    segments.push(
      `[${audioInput}:a]${preASplit},asplit=${outs.length}` +
        outs.map((l) => `[${l}]`).join(''),
    )
    for (const id of aSplitTargets) {
      if (id === 'meter') meterLabel = `[a_meter]`
      else audioLabels[id] = `[a_${id}]`
    }
  }

  if (meter && meterLabel) {
    // framelog=info is deliberate: `verbose` is suppressed at our log level,
    // which silently kills the meter.
    segments.push(`${meterLabel}ebur128=peak=true:framelog=info[a_meter_out]`)
    meterLabel = '[a_meter_out]'
  }

  return {
    filterComplex: segments.join(';'),
    video: videoLabels,
    audio: audioLabels,
    meter: meterLabel,
  }
}
