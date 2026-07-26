/**
 * Types shared between the main process, the preload bridge and the renderer.
 * Keep this file free of Node/Electron imports — it is bundled into the renderer.
 */

export type Platform = 'win32' | 'darwin' | 'linux'

/** Which capture backend FFmpeg should use for live devices. */
export type CaptureBackend = 'dshow' | 'avfoundation' | 'v4l2' | 'lavfi'

export type DeviceKind = 'video' | 'audio'

export interface CaptureDevice {
  /** Stable identifier used to address the device in FFmpeg arguments. */
  id: string
  /** Human readable name shown in the UI. */
  label: string
  kind: DeviceKind
  backend: CaptureBackend
  /**
   * Alternative name (DirectShow exposes a long unique "alternative name" that
   * survives duplicate friendly names). Preferred over `id` when present.
   */
  altName?: string
  /** True when the device disappeared but is still referenced by settings. */
  missing?: boolean
}

export interface VideoFormat {
  width: number
  height: number
  fps: number
  /** e.g. 'mjpeg', 'yuyv422', 'nv12' */
  pixelFormat?: string
}

export interface DeviceCapabilities {
  deviceId: string
  formats: VideoFormat[]
}

// ---------------------------------------------------------------------------
// Framing
// ---------------------------------------------------------------------------

/**
 * Describes how the vertical window is positioned over the landscape source.
 *
 * `zoom` is >= 1. At zoom 1 the crop is as tall as the source allows.
 * `panX` / `panY` are normalised 0..1 positions of the crop window inside the
 * source (0.5 = centred). They are clamped, so a UI can hand over raw values.
 */
export interface Framing {
  zoom: number
  panX: number
  panY: number
  /** Mirror the image horizontally (natural for a presenter facing a webcam). */
  mirror: boolean
}

export interface CropRect {
  x: number
  y: number
  width: number
  height: number
}

// ---------------------------------------------------------------------------
// Audio
// ---------------------------------------------------------------------------

export type NoiseSuppression = 'off' | 'light' | 'strong'

export interface AudioSettings {
  /** Manual A/V sync in milliseconds. Positive delays audio, negative delays video. */
  syncOffsetMs: number
  noiseSuppression: NoiseSuppression
  /** High-pass filter to remove rumble / handling noise. */
  removeRumble: boolean
  /** Input gain in dB applied before everything else. */
  gainDb: number
  sampleRate: 44100 | 48000
  channels: 1 | 2
}

// ---------------------------------------------------------------------------
// Outputs
// ---------------------------------------------------------------------------

export type VideoEncoderId =
  | 'auto'
  | 'h264_nvenc'
  | 'h264_qsv'
  | 'h264_amf'
  | 'h264_mf'
  | 'h264_videotoolbox'
  | 'libx264'

export interface EncodeTarget {
  width: number
  height: number
  fps: number
  /** Video bitrate in kbps. */
  videoBitrateKbps: number
  /** Audio bitrate in kbps. */
  audioBitrateKbps: number
  /** Keyframe interval in seconds. */
  keyframeIntervalSec: number
}

export type RecordContainer = 'mkv' | 'mp4'

export interface StreamSettings {
  enabled: boolean
  /** Full ingest URL, e.g. rtmps://live-api-s.facebook.com:443/rtmp/ */
  serverUrl: string
  streamKey: string
  target: EncodeTarget
}

export interface RecordSettings {
  enabled: boolean
  directory: string
  /** Filename template; supports %Y %m %d %H %M %S tokens. */
  filenameTemplate: string
  container: RecordContainer
  target: EncodeTarget
}

export interface SourceSettings {
  videoDeviceId: string | null
  audioDeviceId: string | null
  /** Requested capture format; null means "let the driver choose". */
  captureFormat: VideoFormat | null
}

export interface AppSettings {
  source: SourceSettings
  framing: Framing
  audio: AudioSettings
  stream: StreamSettings
  record: RecordSettings
  encoder: VideoEncoderId
  /** Show the preview pane. Disabling saves a little CPU. */
  previewEnabled: boolean
}

// ---------------------------------------------------------------------------
// Runtime state
// ---------------------------------------------------------------------------

export type SessionMode = 'stream' | 'record' | 'both'

export type PipelineState =
  | 'idle'
  | 'starting'
  | 'running'
  | 'stopping'
  | 'restarting'
  | 'error'

/**
 * Health of the outbound stream.
 *  - `good`     — everything keeping up (green)
 *  - `degraded` — uplink is struggling, packets being dropped, but the
 *                 broadcast is still alive and we are riding it out (amber)
 *  - `reconnecting` — the RTMP connection dropped and we are retrying (amber)
 *  - `failed`   — repeated failures, user action needed (red)
 */
export type StreamHealth = 'unknown' | 'good' | 'degraded' | 'reconnecting' | 'failed'

export interface ProgressSnapshot {
  frame: number
  fps: number
  bitrateKbps: number
  totalSizeBytes: number
  outTimeUs: number
  dupFrames: number
  dropFrames: number
  speed: number
}

export interface AudioLevels {
  /** Per-channel true peak in dBFS (-70 floor). */
  peakDb: number[]
  /** Momentary loudness in LUFS. */
  momentaryLufs: number
  /** Short-term loudness in LUFS. */
  shortTermLufs: number
}

export interface SessionStatus {
  state: PipelineState
  mode: SessionMode | null
  health: StreamHealth
  /** Seconds since the session started producing output. */
  elapsedSec: number
  progress: ProgressSnapshot | null
  /** Number of automatic reconnect attempts in this session. */
  reconnects: number
  /** Total packets the outbound FIFO discarded because the uplink was too slow. */
  droppedPackets: number
  recordingPath: string | null
  lastError: string | null
}

// ---------------------------------------------------------------------------
// Licensing
// ---------------------------------------------------------------------------

export type LicenseTier = 'trial' | 'pro' | 'studio'

export interface LicenseStatus {
  valid: boolean
  tier: LicenseTier
  /** ISO date, or null for a perpetual licence. */
  expiresAt: string | null
  /** Days left on the trial, when tier === 'trial'. */
  trialDaysLeft: number | null
  licensedTo: string | null
  reason: string | null
}

export interface Feature {
  id: string
  label: string
  minimumTier: LicenseTier
}
