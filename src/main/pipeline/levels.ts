import type { AudioLevels } from '../../shared/types.js'

/**
 * ebur128 writes one line per measurement window to stderr, e.g.
 *
 *   t: 1.29998  TARGET:-23 LUFS  M: -18.4 S: -19.1  I: -20.2 LUFS  LRA: 2.1 LU
 *     FTPK: -8.1 -8.4 dBFS  TPK: -6.0 -6.2 dBFS
 *
 * FTPK is the true peak of the frame just measured, per channel — that is what
 * a level meter should show. M and S are momentary and short-term loudness,
 * which is what tells a presenter whether they are actually loud enough.
 */
const LINE = /t:\s*([0-9.]+)\s+TARGET:\s*(-?[0-9.]+)\s*LUFS\s+M:\s*(-?[0-9.]+)\s+S:\s*(-?[0-9.]+)/
const FTPK = /FTPK:\s*((?:-?[0-9.]+\s*)+)dBFS/

/** Below this, ebur128 reports its -120.7 floor and the meter should read empty. */
export const SILENCE_FLOOR_DB = -70

export function parseLevelsLine(line: string): AudioLevels | null {
  if (!line.includes('FTPK:')) return null

  const main = LINE.exec(line)
  if (!main) return null

  const peaks: number[] = []
  const ftpk = FTPK.exec(line)
  if (ftpk) {
    for (const token of ftpk[1].trim().split(/\s+/)) {
      const value = Number.parseFloat(token)
      if (Number.isFinite(value)) {
        peaks.push(Math.max(SILENCE_FLOOR_DB, value))
      }
    }
  }

  const momentary = Number.parseFloat(main[3])
  const shortTerm = Number.parseFloat(main[4])

  return {
    peakDb: peaks.length > 0 ? peaks : [SILENCE_FLOOR_DB],
    momentaryLufs: Number.isFinite(momentary) ? Math.max(SILENCE_FLOOR_DB, momentary) : SILENCE_FLOOR_DB,
    shortTermLufs: Number.isFinite(shortTerm) ? Math.max(SILENCE_FLOOR_DB, shortTerm) : SILENCE_FLOOR_DB,
  }
}

/** True when a stderr line is ebur128 meter output rather than something worth logging. */
export function isMeterLine(line: string): boolean {
  return line.includes('FTPK:') || /\[Parsed_ebur128_\d+/.test(line)
}

/**
 * Map a dBFS peak onto 0..1 for a meter widget.
 *
 * Linear dB looks wrong on a meter — the useful range for speech is the top
 * 30 dB, so we give that most of the width.
 */
export function peakToMeterFraction(db: number, floor = SILENCE_FLOOR_DB): number {
  if (db <= floor) return 0
  if (db >= 0) return 1
  return Math.pow((db - floor) / -floor, 2.2)
}
