import React, { useEffect, useRef, useState } from 'react'
import { peakToMeterFraction, SILENCE_FLOOR_DB } from '../main/pipeline/levels.js'
import type { AudioLevels, SessionStatus, StreamHealth } from '../shared/types.js'

/** Live 9:16 preview fed by MJPEG frames from the engine. */
export function Preview({
  frame,
  status,
  enabled,
}: {
  frame: string | null
  status: SessionStatus
  enabled: boolean
}): React.JSX.Element {
  const live = status.mode === 'stream' || status.mode === 'both'
  const recording = status.mode === 'record' || status.mode === 'both'
  const running = status.state === 'running' || status.state === 'starting'

  return (
    <div className="preview-frame">
      {frame ? (
        <img src={frame} alt="Vertical preview" />
      ) : (
        <div className="preview-placeholder">
          {!enabled
            ? 'Preview is turned off.'
            : running
              ? 'Waiting for the first frame…'
              : 'Your vertical framing appears here once you start.'}
        </div>
      )}

      {running && (
        <div className="preview-badge">
          {live && (
            <>
              <span className="dot live" /> Live
            </>
          )}
          {live && recording && <span style={{ opacity: 0.4 }}>|</span>}
          {recording && (
            <>
              <span className="dot rec" /> Rec
            </>
          )}
        </div>
      )}
    </div>
  )
}

/**
 * Peak meter.
 *
 * Held peaks decay rather than snapping back — a meter that only shows the
 * instantaneous value is unreadable at 10 updates a second, and a presenter
 * needs to see that they clipped a moment ago.
 */
export function AudioMeter({ levels }: { levels: AudioLevels | null }): React.JSX.Element {
  const [held, setHeld] = useState<number[]>([])
  const holdRef = useRef<number[]>([])

  useEffect(() => {
    if (!levels) return
    holdRef.current = levels.peakDb.map((db, i) => {
      const previous = holdRef.current[i] ?? SILENCE_FLOOR_DB
      // Fast attack, slow release.
      return db > previous ? db : previous - 1.6
    })
    setHeld([...holdRef.current])
  }, [levels])

  const channels = levels?.peakDb ?? [SILENCE_FLOOR_DB, SILENCE_FLOOR_DB]

  return (
    <div className="meter">
      {channels.map((db, i) => (
        <div className="meter-channel" key={i}>
          <div
            className="meter-fill"
            style={{ width: `${peakToMeterFraction(Math.max(db, held[i] ?? db)) * 100}%` }}
          />
        </div>
      ))}
      <div className="meter-scale">
        <span>-70</span>
        <span>-24</span>
        <span>-12</span>
        <span>-6</span>
        <span>0 dB</span>
      </div>
      {levels && (
        <div className="hint">
          Loudness {levels.momentaryLufs.toFixed(1)} LUFS
          {levels.momentaryLufs > SILENCE_FLOOR_DB && levels.momentaryLufs < -30
            ? ' — quiet, move closer to the microphone'
            : ''}
        </div>
      )}
    </div>
  )
}

const HEALTH_LABEL: Record<StreamHealth, string> = {
  unknown: '',
  good: 'Connection strong',
  degraded: 'Holding on',
  reconnecting: 'Reconnecting',
  failed: 'Connection lost',
}

/**
 * The go-live control.
 *
 * The colour is the product's signature: green while everything is keeping up,
 * amber when the uplink is struggling — and it stays running. Nothing in this
 * component can stop a broadcast except the user pressing it.
 */
export function TransportButton({
  status,
  mode,
  busy,
  onStart,
  onStop,
}: {
  status: SessionStatus
  mode: 'stream' | 'record' | 'both'
  busy: boolean
  onStart: () => void
  onStop: () => void
}): React.JSX.Element {
  const running = status.state !== 'idle' && status.state !== 'error'

  if (running) {
    const health = status.health
    const className =
      health === 'degraded'
        ? 'degraded'
        : health === 'reconnecting'
          ? 'reconnecting'
          : health === 'failed'
            ? 'failed'
            : ''

    const label =
      status.state === 'stopping'
        ? 'Stopping…'
        : mode === 'record'
          ? 'Stop recording'
          : 'Stop'

    return (
      <button className={`go-button ${className}`} onClick={onStop} disabled={status.state === 'stopping'}>
        <span>{label}</span>
        <span className="go-sub">
          {formatElapsed(status.elapsedSec)}
          {HEALTH_LABEL[health] ? ` · ${HEALTH_LABEL[health]}` : ''}
        </span>
      </button>
    )
  }

  const label = mode === 'record' ? 'Start recording' : mode === 'both' ? 'Go live & record' : 'Go live'

  return (
    <button className="go-button" onClick={onStart} disabled={busy}>
      <span>{busy ? 'Starting…' : label}</span>
      <span className="go-sub">{mode === 'both' ? 'Stream + local master' : mode === 'stream' ? 'Facebook Live' : 'Local file'}</span>
    </button>
  )
}

export function formatElapsed(seconds: number): string {
  const h = Math.floor(seconds / 3600)
  const m = Math.floor((seconds % 3600) / 60)
  const s = seconds % 60
  const pad = (n: number) => String(n).padStart(2, '0')
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`
}

export function Field({
  label,
  children,
  hint,
}: {
  label: string
  children: React.ReactNode
  hint?: string
}): React.JSX.Element {
  return (
    <div className="field">
      <label>{label}</label>
      {children}
      {hint && <span className="hint">{hint}</span>}
    </div>
  )
}

export function Segmented<T extends string>({
  value,
  options,
  onChange,
}: {
  value: T
  options: { value: T; label: string }[]
  onChange: (value: T) => void
}): React.JSX.Element {
  return (
    <div className="segmented">
      {options.map((option) => (
        <button
          key={option.value}
          className={option.value === value ? 'active' : ''}
          onClick={() => onChange(option.value)}
          type="button"
        >
          {option.label}
        </button>
      ))}
    </div>
  )
}
