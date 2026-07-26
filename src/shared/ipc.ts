import type {
  AppSettings,
  AudioLevels,
  CaptureDevice,
  LicenseStatus,
  SessionMode,
  SessionStatus,
  VideoFormat,
} from './types.js'

/** Channel names, shared so main and renderer cannot drift apart. */
export const IPC = {
  getSettings: 'settings:get',
  updateSettings: 'settings:update',
  listDevices: 'devices:list',
  listFormats: 'devices:formats',
  startSession: 'session:start',
  stopSession: 'session:stop',
  getStatus: 'session:status',
  getLicense: 'license:get',
  activateLicense: 'license:activate',
  getFingerprint: 'license:fingerprint',
  chooseRecordDir: 'dialog:record-dir',
  openRecordDir: 'shell:open-record-dir',
  exportDiagnostics: 'support:diagnostics',
  getEnvironment: 'app:environment',
  // main -> renderer
  onStatus: 'event:status',
  onLevels: 'event:levels',
  onPreview: 'event:preview',
  onDevices: 'event:devices',
  onLog: 'event:log',
} as const

export interface StartSessionRequest {
  mode: SessionMode
}

export interface StartSessionResult {
  ok: boolean
  error?: string
  /** Non-fatal warnings, e.g. the source is smaller than the requested output. */
  warnings?: string[]
}

export interface EnvironmentInfo {
  appVersion: string
  platform: string
  ffmpegVersion: string
  /** Encoder the app resolved for this machine, or null if none is usable. */
  encoderLabel: string | null
  hardwareEncoding: boolean
  /** True when running against a GPL FFmpeg build — development only. */
  gplBuild: boolean
}

/** The API the preload bridge exposes on `window.verticalLive`. */
export interface VerticalLiveApi {
  getSettings(): Promise<AppSettings>
  updateSettings(patch: Partial<AppSettings>): Promise<AppSettings>
  listDevices(refresh?: boolean): Promise<CaptureDevice[]>
  listFormats(deviceId: string): Promise<VideoFormat[]>
  startSession(request: StartSessionRequest): Promise<StartSessionResult>
  stopSession(): Promise<void>
  getStatus(): Promise<SessionStatus>
  getLicense(): Promise<LicenseStatus>
  activateLicense(key: string): Promise<LicenseStatus>
  getFingerprint(): Promise<string>
  chooseRecordDirectory(): Promise<string | null>
  openRecordDirectory(): Promise<void>
  exportDiagnostics(): Promise<string | null>
  getEnvironment(): Promise<EnvironmentInfo>

  onStatus(handler: (status: SessionStatus) => void): () => void
  onLevels(handler: (levels: AudioLevels) => void): () => void
  onPreview(handler: (jpeg: ArrayBuffer) => void): () => void
  onDevices(handler: (devices: CaptureDevice[]) => void): () => void
  onLog(handler: (line: string) => void): () => void
}

declare global {
  interface Window {
    verticalLive: VerticalLiveApi
  }
}
