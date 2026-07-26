import type { ProgressSnapshot } from '../../shared/types.js'

/**
 * Incremental parser for FFmpeg's `-progress` stream.
 *
 * FFmpeg emits `key=value` lines and terminates each block with
 * `progress=continue` (or `progress=end`). Values arrive in arbitrary chunk
 * boundaries, so we buffer until a newline and only emit on a block terminator.
 */
export class ProgressParser {
  private buffer = ''
  private pending: Record<string, string> = {}

  /** Feed a chunk; returns any complete snapshots it contained. */
  push(chunk: string): ProgressSnapshot[] {
    this.buffer += chunk
    const out: ProgressSnapshot[] = []

    let newline: number
    while ((newline = this.buffer.indexOf('\n')) !== -1) {
      const line = this.buffer.slice(0, newline).trim()
      this.buffer = this.buffer.slice(newline + 1)
      if (line.length === 0) continue

      const eq = line.indexOf('=')
      if (eq === -1) continue

      const key = line.slice(0, eq).trim()
      const value = line.slice(eq + 1).trim()
      this.pending[key] = value

      if (key === 'progress') {
        out.push(toSnapshot(this.pending))
        this.pending = {}
      }
    }

    return out
  }
}

function num(fields: Record<string, string>, key: string): number {
  const raw = fields[key]
  if (raw === undefined) return 0
  const parsed = Number.parseFloat(raw)
  return Number.isFinite(parsed) ? parsed : 0
}

export function toSnapshot(fields: Record<string, string>): ProgressSnapshot {
  // FFmpeg writes "N/A" for bitrate and speed before the first frame lands.
  const bitrateRaw = fields.bitrate ?? ''
  const bitrateKbps = bitrateRaw.endsWith('kbits/s')
    ? Number.parseFloat(bitrateRaw) || 0
    : 0

  const speedRaw = fields.speed ?? ''
  const speed = speedRaw.endsWith('x') ? Number.parseFloat(speedRaw) || 0 : 0

  return {
    frame: num(fields, 'frame'),
    fps: num(fields, 'fps'),
    bitrateKbps,
    totalSizeBytes: num(fields, 'total_size'),
    outTimeUs: num(fields, 'out_time_us'),
    dupFrames: num(fields, 'dup_frames'),
    dropFrames: num(fields, 'drop_frames'),
    speed,
  }
}
