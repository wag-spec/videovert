import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { AudioMeter, Field, Preview, Segmented, TransportButton, formatElapsed } from './components.js'
import { DESTINATIONS } from '../shared/constants.js'
import type {
  AppSettings,
  AudioLevels,
  CaptureDevice,
  LicenseStatus,
  SessionMode,
  SessionStatus,
  VideoFormat,
} from '../shared/types.js'
import type { EnvironmentInfo } from '../shared/ipc.js'

const api = window.verticalLive

const IDLE_STATUS: SessionStatus = {
  state: 'idle',
  mode: null,
  health: 'unknown',
  elapsedSec: 0,
  progress: null,
  reconnects: 0,
  droppedPackets: 0,
  recordingPath: null,
  lastError: null,
}

export function App(): React.JSX.Element {
  const [settings, setSettings] = useState<AppSettings | null>(null)
  const [devices, setDevices] = useState<CaptureDevice[]>([])
  const [formats, setFormats] = useState<VideoFormat[]>([])
  const [status, setStatus] = useState<SessionStatus>(IDLE_STATUS)
  const [levels, setLevels] = useState<AudioLevels | null>(null)
  const [frame, setFrame] = useState<string | null>(null)
  const [license, setLicense] = useState<LicenseStatus | null>(null)
  const [environment, setEnvironment] = useState<EnvironmentInfo | null>(null)
  const [warnings, setWarnings] = useState<string[]>([])
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [showActivate, setShowActivate] = useState(false)

  const frameUrl = useRef<string | null>(null)

  useEffect(() => {
    void (async () => {
      setSettings(await api.getSettings())
      setDevices(await api.listDevices())
      setStatus(await api.getStatus())
      setLicense(await api.getLicense())
      setEnvironment(await api.getEnvironment())
    })()
  }, [])

  useEffect(() => {
    const offStatus = api.onStatus(setStatus)
    const offLevels = api.onLevels(setLevels)
    const offDevices = api.onDevices(setDevices)
    const offPreview = api.onPreview((buffer) => {
      const url = URL.createObjectURL(new Blob([buffer], { type: 'image/jpeg' }))
      // Revoke the previous frame only after swapping, so the <img> never
      // points at a released URL — that shows as a flicker.
      const previous = frameUrl.current
      frameUrl.current = url
      setFrame(url)
      if (previous) URL.revokeObjectURL(previous)
    })

    return () => {
      offStatus()
      offLevels()
      offDevices()
      offPreview()
      if (frameUrl.current) URL.revokeObjectURL(frameUrl.current)
    }
  }, [])

  // Clear the stale last frame when a session ends.
  useEffect(() => {
    if (status.state === 'idle') {
      setLevels(null)
      setFrame(null)
    }
  }, [status.state])

  const videoDevices = useMemo(() => devices.filter((d) => d.kind === 'video'), [devices])
  const audioDevices = useMemo(() => devices.filter((d) => d.kind === 'audio'), [devices])

  // Sliders fire change events on every tick of a drag, and every settings
  // update is an IPC round-trip plus a settings.json rewrite. Update the UI
  // instantly, persist after the drag settles — and flush before anything
  // that reads settings in the main process, so a quick drag-then-go-live
  // never starts from stale values.
  const pendingSave = useRef<AppSettings | null>(null)
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  const flushSettings = useCallback(async () => {
    if (saveTimer.current) {
      clearTimeout(saveTimer.current)
      saveTimer.current = null
    }
    const pending = pendingSave.current
    if (pending) {
      pendingSave.current = null
      await api.updateSettings(pending)
    }
  }, [])

  const patch = useCallback(
    (update: Partial<AppSettings>) => {
      setSettings((current) => {
        if (!current) return current
        const next = { ...current, ...update }
        pendingSave.current = next
        if (saveTimer.current) clearTimeout(saveTimer.current)
        saveTimer.current = setTimeout(() => void flushSettings(), 300)
        return next
      })
    },
    [flushSettings],
  )

  useEffect(() => {
    return () => {
      void flushSettings()
    }
  }, [flushSettings])

  useEffect(() => {
    if (!settings?.source.videoDeviceId) return
    void api.listFormats(settings.source.videoDeviceId).then(setFormats)
  }, [settings?.source.videoDeviceId])

  const mode: SessionMode = useMemo(() => {
    if (!settings) return 'stream'
    if (settings.stream.enabled && settings.record.enabled) return 'both'
    return settings.record.enabled ? 'record' : 'stream'
  }, [settings])

  const running = status.state !== 'idle' && status.state !== 'error'

  const start = useCallback(async () => {
    setBusy(true)
    setError(null)
    setWarnings([])
    await flushSettings()
    const result = await api.startSession({ mode })
    if (!result.ok) setError(result.error ?? 'Could not start')
    if (result.warnings?.length) setWarnings(result.warnings)
    setBusy(false)
  }, [mode, flushSettings])

  const stop = useCallback(async () => {
    await api.stopSession()
  }, [])

  if (!settings) {
    return <div className="stage">Loading…</div>
  }

  const destination = DESTINATIONS.find((d) => d.url === settings.stream.serverUrl) ?? DESTINATIONS[3]

  return (
    <div className="app">
      <div className="stage">
        <Preview frame={frame} status={status} enabled={settings.previewEnabled} />

        <div className="transport">
          <TransportButton status={status} mode={mode} busy={busy} onStart={start} onStop={stop} />
        </div>

        {status.health === 'degraded' && running && (
          <div className="warning" style={{ width: 'min(100%, 460px)', margin: 0 }}>
            Holding the stream open through a weak connection. Nothing has stopped — quality drops
            until it recovers.
          </div>
        )}

        {error && (
          <div className="error" style={{ width: 'min(100%, 460px)' }}>
            {error}
          </div>
        )}
        {warnings.map((w) => (
          <div className="warning" style={{ width: 'min(100%, 460px)', margin: 0 }} key={w}>
            {w}
          </div>
        ))}
      </div>

      <div className="sidebar">
        <section className="panel">
          <h2>
            Sources
            <button
              className="btn small"
              onClick={() => void api.listDevices(true).then(setDevices)}
              disabled={running}
            >
              Refresh
            </button>
          </h2>

          <Field label="Camera">
            <select
              value={settings.source.videoDeviceId ?? ''}
              disabled={running}
              onChange={(e) =>
                void patch({ source: { ...settings.source, videoDeviceId: e.target.value, captureFormat: null } })
              }
            >
              {videoDevices.length === 0 && <option value="">No camera found</option>}
              {videoDevices.map((d) => (
                <option key={d.altName ?? d.id} value={d.altName ?? d.id}>
                  {d.label}
                </option>
              ))}
            </select>
          </Field>

          {formats.length > 0 && (
            <Field
              label="Capture mode"
              hint="Taller is better — a 9:16 crop keeps the source height and discards the sides."
            >
              <select
                value={
                  settings.source.captureFormat
                    ? `${settings.source.captureFormat.width}x${settings.source.captureFormat.height}@${settings.source.captureFormat.fps}`
                    : ''
                }
                disabled={running}
                onChange={(e) => {
                  const found = formats.find(
                    (f) => `${f.width}x${f.height}@${f.fps}` === e.target.value,
                  )
                  if (found) void patch({ source: { ...settings.source, captureFormat: found } })
                }}
              >
                {formats.map((f) => (
                  <option
                    key={`${f.width}x${f.height}@${f.fps}:${f.pixelFormat}`}
                    value={`${f.width}x${f.height}@${f.fps}`}
                  >
                    {f.width}×{f.height} · {f.fps}fps {f.pixelFormat ? `· ${f.pixelFormat}` : ''}
                  </option>
                ))}
              </select>
            </Field>
          )}

          <Field label="Microphone">
            <select
              value={settings.source.audioDeviceId ?? ''}
              disabled={running}
              onChange={(e) => void patch({ source: { ...settings.source, audioDeviceId: e.target.value } })}
            >
              {audioDevices.length === 0 && <option value="">No microphone found</option>}
              {audioDevices.map((d) => (
                <option key={d.altName ?? d.id} value={d.altName ?? d.id}>
                  {d.label}
                </option>
              ))}
            </select>
          </Field>
        </section>

        <section className="panel">
          <h2>Framing</h2>
          <Field label={`Zoom · ${settings.framing.zoom.toFixed(2)}×`}>
            <input
              type="range"
              min={1}
              max={3}
              step={0.01}
              value={settings.framing.zoom}
              onChange={(e) =>
                void patch({ framing: { ...settings.framing, zoom: Number(e.target.value) } })
              }
            />
          </Field>
          <Field label="Horizontal position">
            <input
              type="range"
              min={0}
              max={1}
              step={0.005}
              value={settings.framing.panX}
              onChange={(e) =>
                void patch({ framing: { ...settings.framing, panX: Number(e.target.value) } })
              }
            />
          </Field>
          <Field label="Vertical position">
            <input
              type="range"
              min={0}
              max={1}
              step={0.005}
              value={settings.framing.panY}
              onChange={(e) =>
                void patch({ framing: { ...settings.framing, panY: Number(e.target.value) } })
              }
            />
          </Field>
          <div className="row">
            <label className="toggle">
              <input
                type="checkbox"
                checked={settings.framing.mirror}
                onChange={(e) => void patch({ framing: { ...settings.framing, mirror: e.target.checked } })}
              />
              Mirror
            </label>
            <span className="spacer" />
            <button
              className="btn small"
              onClick={() => void patch({ framing: { ...settings.framing, zoom: 1, panX: 0.5, panY: 0.5 } })}
            >
              Centre
            </button>
          </div>
          <div className="hint" style={{ marginTop: 6 }}>
            Framing can be adjusted while you are live.
          </div>
        </section>

        <section className="panel">
          <h2>Audio</h2>
          <AudioMeter levels={levels} />
          <div style={{ height: 10 }} />
          <Field
            label={`A/V sync · ${settings.audio.syncOffsetMs > 0 ? '+' : ''}${settings.audio.syncOffsetMs} ms`}
            hint="Positive delays the audio, negative delays the video."
          >
            <input
              type="range"
              min={-500}
              max={500}
              step={5}
              value={settings.audio.syncOffsetMs}
              onChange={(e) =>
                void patch({ audio: { ...settings.audio, syncOffsetMs: Number(e.target.value) } })
              }
            />
          </Field>
          <Field label="Noise suppression">
            <Segmented
              value={settings.audio.noiseSuppression}
              options={[
                { value: 'off', label: 'Off' },
                { value: 'light', label: 'Light' },
                { value: 'strong', label: 'Strong' },
              ]}
              onChange={(value) => void patch({ audio: { ...settings.audio, noiseSuppression: value } })}
            />
          </Field>
          <Field label={`Gain · ${settings.audio.gainDb > 0 ? '+' : ''}${settings.audio.gainDb} dB`}>
            <input
              type="range"
              min={-20}
              max={20}
              step={1}
              value={settings.audio.gainDb}
              onChange={(e) => void patch({ audio: { ...settings.audio, gainDb: Number(e.target.value) } })}
            />
          </Field>
          <label className="toggle">
            <input
              type="checkbox"
              checked={settings.audio.removeRumble}
              onChange={(e) => void patch({ audio: { ...settings.audio, removeRumble: e.target.checked } })}
            />
            Remove low rumble
          </label>
        </section>

        <section className="panel">
          <h2>
            Stream
            <label className="toggle">
              <input
                type="checkbox"
                checked={settings.stream.enabled}
                disabled={running}
                onChange={(e) => void patch({ stream: { ...settings.stream, enabled: e.target.checked } })}
              />
            </label>
          </h2>

          <Field label="Destination">
            <select
              value={destination.id}
              disabled={running}
              onChange={(e) => {
                const found = DESTINATIONS.find((d) => d.id === e.target.value)
                if (found) void patch({ stream: { ...settings.stream, serverUrl: found.url } })
              }}
            >
              {DESTINATIONS.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.label}
                </option>
              ))}
            </select>
          </Field>

          {destination.id === 'custom' && (
            <Field label="Server URL">
              <input
                type="text"
                value={settings.stream.serverUrl}
                disabled={running}
                placeholder="rtmps://…"
                onChange={(e) => void patch({ stream: { ...settings.stream, serverUrl: e.target.value } })}
              />
            </Field>
          )}

          <Field label="Stream key" hint={destination.notes}>
            <input
              type="password"
              value={settings.stream.streamKey}
              disabled={running}
              placeholder="Paste from Facebook Live Producer"
              onChange={(e) => void patch({ stream: { ...settings.stream, streamKey: e.target.value } })}
            />
          </Field>

          <div className="row">
            <Field label={`Bitrate · ${settings.stream.target.videoBitrateKbps} kbps`}>
              <input
                type="range"
                min={800}
                max={destination.maxVideoBitrateKbps}
                step={100}
                disabled={running}
                value={settings.stream.target.videoBitrateKbps}
                onChange={(e) =>
                  void patch({
                    stream: {
                      ...settings.stream,
                      target: { ...settings.stream.target, videoBitrateKbps: Number(e.target.value) },
                    },
                  })
                }
              />
            </Field>
          </div>
        </section>

        <section className="panel">
          <h2>
            Record
            <label className="toggle">
              <input
                type="checkbox"
                checked={settings.record.enabled}
                disabled={running}
                onChange={(e) => void patch({ record: { ...settings.record, enabled: e.target.checked } })}
              />
            </label>
          </h2>

          <Field label="Folder">
            <div className="row">
              <input type="text" value={settings.record.directory} readOnly />
              <button
                className="btn"
                disabled={running}
                onClick={() =>
                  void api.chooseRecordDirectory().then((dir) => {
                    if (dir) void patch({ record: { ...settings.record, directory: dir } })
                  })
                }
              >
                Change
              </button>
              <button className="btn" onClick={() => void api.openRecordDirectory()}>
                Open
              </button>
            </div>
          </Field>

          <Field
            label="Container"
            hint="Matroska survives a power cut. MP4 is written in fragments for the same reason."
          >
            <Segmented
              value={settings.record.container}
              options={[
                { value: 'mkv', label: 'MKV' },
                { value: 'mp4', label: 'MP4' },
              ]}
              onChange={(value) => void patch({ record: { ...settings.record, container: value } })}
            />
          </Field>

          <Field label={`Bitrate · ${settings.record.target.videoBitrateKbps} kbps`}>
            <input
              type="range"
              min={2000}
              max={20000}
              step={500}
              disabled={running}
              value={settings.record.target.videoBitrateKbps}
              onChange={(e) =>
                void patch({
                  record: {
                    ...settings.record,
                    target: { ...settings.record.target, videoBitrateKbps: Number(e.target.value) },
                  },
                })
              }
            />
          </Field>
        </section>

        <section className="panel">
          <h2>App</h2>
          <label className="toggle">
            <input
              type="checkbox"
              checked={settings.previewEnabled}
              onChange={(e) => void patch({ previewEnabled: e.target.checked })}
            />
            Show preview
          </label>
          <div style={{ height: 10 }} />
          <div className="row">
            <button className="btn small" onClick={() => setShowActivate(true)}>
              Licence
            </button>
            <button
              className="btn small"
              onClick={() =>
                void api.exportDiagnostics().then((path) => {
                  if (path) setWarnings([`Diagnostics saved to ${path}`])
                })
              }
            >
              Save diagnostics
            </button>
          </div>
        </section>
      </div>

      <div className="statusbar">
        <span>{formatElapsed(status.elapsedSec)}</span>
        {status.progress && (
          <>
            <span>{Math.round(status.progress.fps)} fps</span>
            <span>{Math.round(status.progress.bitrateKbps)} kbps</span>
            {status.progress.dropFrames > 0 && (
              <span className="pill warn">{status.progress.dropFrames} dropped frames</span>
            )}
          </>
        )}
        {status.droppedPackets > 0 && (
          <span className="pill warn">{status.droppedPackets} packets shed</span>
        )}
        {status.reconnects > 0 && <span className="pill warn">{status.reconnects} reconnects</span>}
        <span className="spacer" />
        {environment && (
          <span>
            {environment.encoderLabel ?? 'No encoder'}
            {environment.hardwareEncoding ? '' : ' (software)'}
          </span>
        )}
        {license && (
          <span className={`pill ${license.valid ? 'good' : 'bad'}`}>
            {license.tier === 'trial' && license.valid
              ? `Trial · ${license.trialDaysLeft} days left`
              : license.valid
                ? license.tier === 'studio'
                  ? 'Studio'
                  : 'Pro'
                : (license.reason ?? 'Unlicensed')}
          </span>
        )}
      </div>

      {showActivate && (
        <ActivateDialog
          onClose={() => setShowActivate(false)}
          onActivated={(status) => {
            setLicense(status)
            if (status.valid) setShowActivate(false)
          }}
        />
      )}
    </div>
  )
}

function ActivateDialog({
  onClose,
  onActivated,
}: {
  onClose: () => void
  onActivated: (status: LicenseStatus) => void
}): React.JSX.Element {
  const [key, setKey] = useState('')
  const [fingerprint, setFingerprint] = useState('')
  const [result, setResult] = useState<LicenseStatus | null>(null)
  const [checking, setChecking] = useState(false)

  useEffect(() => {
    void api.getFingerprint().then(setFingerprint)
  }, [])

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <h3>Licence</h3>
        <Field label="Licence key" hint="Paste the key from your purchase email.">
          <input
            type="text"
            value={key}
            onChange={(e) => setKey(e.target.value)}
            placeholder="eyJ2IjoxLCJrZX…"
          />
        </Field>
        {result && !result.valid && <div className="error">{result.reason}</div>}
        {result?.valid && <div className="hint">Activated for {result.licensedTo}.</div>}
        <div style={{ height: 12 }} />
        <div className="row">
          <button
            className="btn"
            disabled={checking || key.trim().length === 0}
            onClick={() => {
              setChecking(true)
              void api.activateLicense(key).then((status) => {
                setResult(status)
                setChecking(false)
                onActivated(status)
              })
            }}
          >
            {checking ? 'Checking…' : 'Activate'}
          </button>
          <button className="btn" onClick={onClose}>
            Close
          </button>
        </div>
        <div style={{ height: 14 }} />
        <div className="hint">
          Machine ID: {fingerprint || '…'}
          <br />
          Quote this if you need your licence moved to another computer.
        </div>
      </div>
    </div>
  )
}
