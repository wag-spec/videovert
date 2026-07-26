import { existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createRequire } from 'node:module'

const execFileAsync = promisify(execFile)

export interface FfmpegInfo {
  path: string
  version: string
  /** Encoder names FFmpeg reported, e.g. `h264_nvenc`. */
  encoders: Set<string>
  /** Muxer names, used to verify `fifo` is present before we rely on it. */
  muxers: Set<string>
  /** True when this build is GPL — development only, never shipped. */
  gpl: boolean
}

/**
 * Find the FFmpeg binary.
 *
 * Shipping builds carry their own LGPL binary in `resources/`. Development
 * falls back to the `ffmpeg-static` package, which is a GPL build — fine for
 * testing, flagged so it can never quietly end up in a release.
 */
export function locateFfmpeg(resourcesPath?: string): string {
  const exe = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg'

  const candidates: string[] = []
  if (resourcesPath) {
    candidates.push(join(resourcesPath, 'ffmpeg', exe), join(resourcesPath, exe))
  }
  if (process.env.VERTICALLIVE_FFMPEG) {
    candidates.unshift(process.env.VERTICALLIVE_FFMPEG)
  }

  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }

  try {
    const require = createRequire(import.meta.url)
    const fromPackage = require('ffmpeg-static') as string | null
    if (fromPackage && existsSync(fromPackage)) return fromPackage
  } catch {
    // ffmpeg-static is a dev dependency; absent in a packaged build.
  }

  return exe // last resort: whatever is on PATH
}

function parseList(output: string, kind: 'encoder' | 'muxer'): Set<string> {
  const names = new Set<string>()
  // Encoder lines look like " V....D h264_nvenc  NVIDIA NVENC H.264 encoder"
  // Muxer lines look like "  E  fifo  FIFO queue pseudo-muxer"
  const pattern = kind === 'encoder' ? /^\s*[VAS][.A-Z]{5}\s+(\S+)/ : /^\s*[ D]E\s+(\S+)/
  for (const line of output.split(/\r?\n/)) {
    const m = pattern.exec(line)
    if (m) names.add(m[1])
  }
  return names
}

/** Probe the binary once at startup so device and encoder choices are grounded. */
export async function probeFfmpeg(path: string): Promise<FfmpegInfo> {
  const big = { maxBuffer: 8 * 1024 * 1024 }

  const [version, encoders, muxers] = await Promise.all([
    execFileAsync(path, ['-hide_banner', '-version'], big).then((r) => r.stdout),
    execFileAsync(path, ['-hide_banner', '-encoders'], big).then((r) => r.stdout),
    execFileAsync(path, ['-hide_banner', '-muxers'], big).then((r) => r.stdout),
  ])

  const versionLine = version.split(/\r?\n/)[0] ?? ''
  return {
    path,
    version: versionLine.replace(/^ffmpeg version\s*/, '').split(' ')[0] ?? 'unknown',
    encoders: parseList(encoders, 'encoder'),
    muxers: parseList(muxers, 'muxer'),
    gpl: /--enable-gpl/.test(version),
  }
}

export function ffmpegDirectory(path: string): string {
  return dirname(path)
}
