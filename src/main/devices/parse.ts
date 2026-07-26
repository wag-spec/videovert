import type { CaptureDevice, VideoFormat } from '../../shared/types.js'

/**
 * Parsers for the device listings FFmpeg prints to stderr.
 *
 * These formats are stable but entirely undocumented, so each parser is written
 * against real captured output and covered by tests using that output verbatim.
 */

const DSHOW_VIDEO_HEADER = /DirectShow video devices/i
const DSHOW_AUDIO_HEADER = /DirectShow audio devices/i
const DSHOW_NAME = /^\s*\[dshow @ [^\]]+\]\s+"(.+)"\s*$/
const DSHOW_ALT = /^\s*\[dshow @ [^\]]+\]\s+Alternative name\s+"(.+)"\s*$/

/**
 * Parse `ffmpeg -list_devices true -f dshow -i dummy`.
 *
 * The "alternative name" is a stable PnP path. We keep it because friendly
 * names collide as soon as somebody plugs in two identical capture cards —
 * the exact multi-camera setup this app targets.
 */
export function parseDshowDevices(stderr: string): CaptureDevice[] {
  const devices: CaptureDevice[] = []
  let kind: 'video' | 'audio' | null = null

  for (const line of stderr.split(/\r?\n/)) {
    if (DSHOW_VIDEO_HEADER.test(line)) {
      kind = 'video'
      continue
    }
    if (DSHOW_AUDIO_HEADER.test(line)) {
      kind = 'audio'
      continue
    }

    const alt = DSHOW_ALT.exec(line)
    if (alt && devices.length > 0) {
      devices[devices.length - 1].altName = alt[1]
      continue
    }

    const name = DSHOW_NAME.exec(line)
    if (name && kind) {
      devices.push({
        id: name[1],
        label: name[1],
        kind,
        backend: 'dshow',
      })
    }
  }

  return devices
}

const AVF_VIDEO_HEADER = /AVFoundation video devices/i
const AVF_AUDIO_HEADER = /AVFoundation audio devices/i
const AVF_ENTRY = /^\s*\[AVFoundation[^\]]*\]\s*\[(\d+)\]\s+(.+?)\s*$/

/** Parse `ffmpeg -f avfoundation -list_devices true -i ""`. */
export function parseAvfoundationDevices(stderr: string): CaptureDevice[] {
  const devices: CaptureDevice[] = []
  let kind: 'video' | 'audio' | null = null

  for (const line of stderr.split(/\r?\n/)) {
    if (AVF_VIDEO_HEADER.test(line)) {
      kind = 'video'
      continue
    }
    if (AVF_AUDIO_HEADER.test(line)) {
      kind = 'audio'
      continue
    }

    const entry = AVF_ENTRY.exec(line)
    if (entry && kind) {
      devices.push({
        id: entry[1],
        label: entry[2],
        kind,
        backend: 'avfoundation',
      })
    }
  }

  return devices
}

const DSHOW_OPTION =
  /(?:vcodec=(\S+)|pixel_format=(\S+))\s+min\s+s=(\d+)x(\d+)\s+fps=([\d.]+)\s+max\s+s=(\d+)x(\d+)\s+fps=([\d.]+)/

/**
 * Parse `ffmpeg -f dshow -list_options true -i video="Name"`.
 *
 * Each line advertises a range. We expand only the maximum of each range, since
 * that is what a user actually wants offered, and dedupe — a webcam typically
 * lists the same resolution once per pixel format.
 */
export function parseDshowFormats(stderr: string): VideoFormat[] {
  const formats: VideoFormat[] = []
  const seen = new Set<string>()

  for (const line of stderr.split(/\r?\n/)) {
    const m = DSHOW_OPTION.exec(line)
    if (!m) continue

    const pixelFormat = m[1] ?? m[2]
    const width = Number(m[6])
    const height = Number(m[7])
    const fps = Math.round(Number(m[8]))

    if (!Number.isFinite(width) || !Number.isFinite(height) || width < 2 || height < 2) continue

    const key = `${width}x${height}@${fps}:${pixelFormat}`
    if (seen.has(key)) continue
    seen.add(key)

    formats.push({ width, height, fps, pixelFormat })
  }

  return sortFormats(formats)
}

/**
 * Best formats first: more pixels wins, then higher framerate.
 *
 * A vertical crop throws away most of the horizontal resolution, so the widest,
 * tallest mode available is almost always the right default here — the height
 * of the source is what survives the crop.
 */
export function sortFormats(formats: VideoFormat[]): VideoFormat[] {
  return [...formats].sort((a, b) => {
    const areaDelta = b.width * b.height - a.width * a.height
    if (areaDelta !== 0) return areaDelta
    return b.fps - a.fps
  })
}

/**
 * Choose the capture format that will give the best vertical result.
 *
 * Source *height* is what survives a 9:16 crop, so we rank by height first and
 * only then by width — a 1440x1080 mode beats 1920x816 for this workflow even
 * though the second has more pixels. Framerate is capped to what the user asked
 * for, because 60fps doubles the encode cost for no benefit at 30fps output.
 */
export function pickBestFormat(
  formats: VideoFormat[],
  preferredFps = 30,
): VideoFormat | null {
  if (formats.length === 0) return null

  return [...formats].sort((a, b) => {
    if (b.height !== a.height) return b.height - a.height
    if (b.width !== a.width) return b.width - a.width
    // Prefer the mode closest to, but not below, the target framerate.
    const aScore = a.fps >= preferredFps ? a.fps - preferredFps : 1000 + (preferredFps - a.fps)
    const bScore = b.fps >= preferredFps ? b.fps - preferredFps : 1000 + (preferredFps - b.fps)
    return aScore - bScore
  })[0]
}
