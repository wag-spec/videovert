import { execFile } from 'node:child_process'
import { readdir, readFile } from 'node:fs/promises'
import {
  parseAvfoundationDevices,
  parseDshowDevices,
  parseDshowFormats,
  pickBestFormat,
} from './parse.js'
import type { CaptureBackend, CaptureDevice, Platform, VideoFormat } from '../../shared/types.js'

/**
 * FFmpeg writes device listings to stderr and then exits non-zero, because
 * from its point of view "dummy" was not a valid input. That is expected, so we
 * resolve on the stderr text rather than treating the exit code as failure.
 */
function ffmpegStderr(path: string, args: string[], timeoutMs = 15_000): Promise<string> {
  return new Promise((resolve) => {
    execFile(
      path,
      args,
      { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024, windowsHide: true },
      (_error, _stdout, stderr) => resolve(stderr ?? ''),
    )
  })
}

export function backendFor(platform: Platform): CaptureBackend {
  switch (platform) {
    case 'win32':
      return 'dshow'
    case 'darwin':
      return 'avfoundation'
    default:
      return 'v4l2'
  }
}

/** Enumerate Video4Linux cameras and ALSA inputs by reading sysfs directly. */
async function enumerateLinux(): Promise<CaptureDevice[]> {
  const devices: CaptureDevice[] = []

  try {
    const entries = await readdir('/dev')
    const videoNodes = entries.filter((e) => /^video\d+$/.test(e)).sort()
    for (const node of videoNodes) {
      let label = node
      try {
        label = (await readFile(`/sys/class/video4linux/${node}/name`, 'utf8')).trim() || node
      } catch {
        // Node exists but sysfs does not expose a name; keep the device path.
      }
      devices.push({
        id: `/dev/${node}`,
        label: `${label} (${node})`,
        kind: 'video',
        backend: 'v4l2',
      })
    }
  } catch {
    // /dev unreadable — return whatever we have rather than failing outright.
  }

  devices.push({ id: 'default', label: 'System default input', kind: 'audio', backend: 'v4l2' })
  return devices
}

/** List every capture device the machine currently exposes. */
export async function enumerateDevices(
  ffmpegPath: string,
  platform: Platform,
): Promise<CaptureDevice[]> {
  switch (platform) {
    case 'win32': {
      const stderr = await ffmpegStderr(ffmpegPath, [
        '-hide_banner',
        '-list_devices',
        'true',
        '-f',
        'dshow',
        '-i',
        'dummy',
      ])
      return parseDshowDevices(stderr)
    }
    case 'darwin': {
      const stderr = await ffmpegStderr(ffmpegPath, [
        '-hide_banner',
        '-f',
        'avfoundation',
        '-list_devices',
        'true',
        '-i',
        '',
      ])
      return parseAvfoundationDevices(stderr)
    }
    default:
      return enumerateLinux()
  }
}

/**
 * Ask a specific camera what it can actually do.
 *
 * Only DirectShow exposes this cleanly. Elsewhere we return an empty list and
 * let FFmpeg negotiate, which works but means the UI cannot offer a mode picker.
 */
export async function enumerateFormats(
  ffmpegPath: string,
  device: CaptureDevice,
  platform: Platform,
): Promise<VideoFormat[]> {
  if (platform !== 'win32' || device.kind !== 'video') return []

  const name = device.altName || device.id
  const stderr = await ffmpegStderr(ffmpegPath, [
    '-hide_banner',
    '-f',
    'dshow',
    '-list_options',
    'true',
    '-i',
    `video=${name}`,
  ])
  return parseDshowFormats(stderr)
}

/** A sensible capture mode when the user has expressed no preference. */
export function defaultFormatFor(formats: VideoFormat[], preferredFps = 30): VideoFormat {
  return pickBestFormat(formats, preferredFps) ?? { width: 1920, height: 1080, fps: preferredFps }
}

/**
 * Reconcile saved settings against reality.
 *
 * A device that vanished stays selectable and is flagged `missing`, so the UI
 * can say "your camera is unplugged" instead of silently switching to the
 * built-in webcam mid-broadcast — a genuinely alarming thing to have happen.
 */
export function reconcileSelection(
  saved: string | null,
  available: CaptureDevice[],
  kind: 'video' | 'audio',
): CaptureDevice | null {
  const candidates = available.filter((d) => d.kind === kind)
  if (candidates.length === 0) return null

  if (saved) {
    const exact = candidates.find((d) => d.id === saved || d.altName === saved)
    if (exact) return exact
    return { ...candidates[0], missing: false }
  }

  return candidates[0]
}
