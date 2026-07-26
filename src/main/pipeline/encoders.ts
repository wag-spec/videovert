import type { EncodeTarget, Platform, VideoEncoderId } from '../../shared/types.js'

export type EncodeIntent = 'live' | 'record'

export interface EncoderInfo {
  id: VideoEncoderId
  label: string
  /** Lower is better. The picker walks this list in order. */
  priority: number
  platforms: Platform[]
  hardware: boolean
  /**
   * True when the encoder carries a copyleft or patent obligation that makes it
   * unsuitable for a shipped commercial build. See docs/LICENSING.md.
   */
  restricted?: boolean
  notes: string
}

/**
 * Order matters. Hardware encoders come first because they leave the CPU free
 * for the second encode — this app always runs two encoders at once when the
 * user streams and records together.
 *
 * libx264 is last and flagged restricted: it is GPL, so shipping it would force
 * the whole application under the GPL. It stays here for development builds and
 * for users who supply their own FFmpeg.
 */
export const ENCODERS: EncoderInfo[] = [
  {
    id: 'h264_nvenc',
    label: 'NVIDIA NVENC',
    priority: 10,
    platforms: ['win32', 'linux'],
    hardware: true,
    notes: 'Dedicated silicon on GeForce/Quadro. Best choice when present.',
  },
  {
    id: 'h264_qsv',
    label: 'Intel Quick Sync',
    priority: 20,
    platforms: ['win32', 'linux'],
    hardware: true,
    notes: 'Integrated Intel GPUs. Very efficient, widely available on laptops.',
  },
  {
    id: 'h264_amf',
    label: 'AMD AMF',
    priority: 30,
    platforms: ['win32'],
    hardware: true,
    notes: 'AMD Radeon hardware encoder.',
  },
  {
    id: 'h264_videotoolbox',
    label: 'Apple VideoToolbox',
    priority: 15,
    platforms: ['darwin'],
    hardware: true,
    notes: 'Hardware encoder on Apple silicon and Intel Macs.',
  },
  {
    id: 'h264_mf',
    label: 'Windows Media Foundation',
    priority: 60,
    platforms: ['win32'],
    hardware: false,
    notes:
      'OS-provided H.264 encoder. Slower and softer than the GPU encoders but ' +
      'always present, and the H.264 licence is carried by Windows itself.',
  },
  {
    id: 'libx264',
    // No "(software)" suffix: the UI appends that for any non-hardware encoder.
    label: 'x264',
    priority: 90,
    platforms: ['win32', 'darwin', 'linux'],
    hardware: false,
    restricted: true,
    notes: 'GPL. Development and self-supplied FFmpeg builds only.',
  },
]

export function encoderById(id: VideoEncoderId): EncoderInfo | undefined {
  return ENCODERS.find((e) => e.id === id)
}

/**
 * Pick the best encoder for this machine.
 *
 * `available` is the set FFmpeg actually reported at startup — asking for an
 * encoder that was compiled out produces a confusing failure several seconds
 * into a stream, so we resolve it up front.
 */
export function selectEncoder(
  requested: VideoEncoderId,
  available: Set<string>,
  platform: Platform,
  options: { allowRestricted?: boolean } = {},
): EncoderInfo | null {
  if (requested !== 'auto') {
    const explicit = encoderById(requested)
    if (explicit && available.has(explicit.id)) return explicit
    // Fall through to auto rather than failing outright: a settings file can
    // outlive the GPU it was written for.
  }

  const candidates = ENCODERS.filter(
    (e) =>
      e.platforms.includes(platform) &&
      available.has(e.id) &&
      (options.allowRestricted || !e.restricted),
  ).sort((a, b) => a.priority - b.priority)

  return candidates[0] ?? null
}

/** Video encoder arguments for one output. */
export function videoEncoderArgs(
  encoder: EncoderInfo,
  target: EncodeTarget,
  intent: EncodeIntent,
): string[] {
  const bitrate = `${target.videoBitrateKbps}k`
  const gop = String(Math.max(1, Math.round(target.fps * target.keyframeIntervalSec)))
  // A tight VBV is what keeps a live stream inside the platform's ceiling.
  // For recording we allow a much larger buffer so quality can spike.
  const bufsize =
    intent === 'live' ? `${target.videoBitrateKbps * 2}k` : `${target.videoBitrateKbps * 3}k`

  const common = ['-b:v', bitrate, '-maxrate', bitrate, '-bufsize', bufsize, '-g', gop]

  switch (encoder.id) {
    case 'h264_nvenc':
      return [
        '-c:v', 'h264_nvenc',
        '-preset', intent === 'live' ? 'p4' : 'p6',
        '-tune', intent === 'live' ? 'll' : 'hq',
        '-rc', 'cbr',
        '-profile:v', 'high',
        '-bf', intent === 'live' ? '0' : '2',
        '-no-scenecut', '1',
        ...common,
      ]
    case 'h264_qsv':
      return [
        '-c:v', 'h264_qsv',
        '-preset', intent === 'live' ? 'veryfast' : 'medium',
        '-profile:v', 'high',
        '-look_ahead', '0',
        ...common,
      ]
    case 'h264_amf':
      return [
        '-c:v', 'h264_amf',
        '-usage', intent === 'live' ? 'lowlatency' : 'transcoding',
        '-rc', 'cbr',
        '-profile:v', 'high',
        ...common,
      ]
    case 'h264_videotoolbox':
      return [
        '-c:v', 'h264_videotoolbox',
        '-profile:v', 'high',
        ...(intent === 'live' ? ['-realtime', '1'] : []),
        ...common,
      ]
    case 'h264_mf':
      return [
        '-c:v', 'h264_mf',
        '-rate_control', 'cbr',
        '-scenario', intent === 'live' ? 'live_streaming' : 'camera_record',
        ...common,
      ]
    case 'libx264':
    default:
      return [
        '-c:v', 'libx264',
        '-preset', intent === 'live' ? 'veryfast' : 'medium',
        '-profile:v', 'high',
        ...(intent === 'live' ? ['-tune', 'zerolatency'] : []),
        ...common,
      ]
  }
}

export function audioEncoderArgs(target: EncodeTarget, sampleRate: number, channels: number): string[] {
  // FFmpeg's native AAC encoder: LGPL-clean and transparent enough at the
  // 128-160 kbps this app uses. FDK-AAC would sound marginally better but its
  // licence forbids redistribution in a binary product.
  return [
    '-c:a', 'aac',
    '-b:a', `${target.audioBitrateKbps}k`,
    '-ar', String(sampleRate),
    '-ac', String(channels),
  ]
}
