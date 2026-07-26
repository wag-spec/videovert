import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { EventEmitter } from 'node:events'

import { PipelineSupervisor } from './pipeline/supervisor.js'
import { buildFfmpegArgs, expandFilenameTemplate } from './pipeline/args.js'
import { computeCrop, isUpscaling } from './pipeline/framing.js'
import { selectEncoder } from './pipeline/encoders.js'
import { defaultFormatFor } from './devices/index.js'
import type { FfmpegInfo } from './ffmpeg/locate.js'
import type {
  AppSettings,
  AudioLevels,
  CaptureDevice,
  Platform,
  SessionMode,
  SessionStatus,
  VideoFormat,
} from '../shared/types.js'
import type { StartSessionResult } from '../shared/ipc.js'

export interface SessionManagerOptions {
  ffmpeg: FfmpegInfo
  platform: Platform
  rnnoiseModelPath?: string
  /** Permit GPL encoders. Development builds only. */
  allowRestrictedEncoders: boolean
}

/**
 * Owns one broadcast/recording session: turns settings into FFmpeg arguments,
 * runs the supervisor, and keeps a status object the UI can render directly.
 */
export class SessionManager extends EventEmitter {
  private options: SessionManagerOptions
  private supervisor: PipelineSupervisor | null = null
  private startedAt = 0
  private mode: SessionMode | null = null
  private recordingPath: string | null = null
  private lastError: string | null = null
  private lastProgress: SessionStatus['progress'] = null

  constructor(options: SessionManagerOptions) {
    super()
    this.options = options
  }

  getStatus(): SessionStatus {
    const health = this.supervisor?.getHealth()
    return {
      state: this.supervisor?.getState() ?? 'idle',
      mode: this.mode,
      health: health?.health ?? 'unknown',
      elapsedSec: this.startedAt > 0 ? Math.floor((Date.now() - this.startedAt) / 1000) : 0,
      progress: this.lastProgress,
      reconnects: health?.reconnects ?? 0,
      droppedPackets: health?.droppedPackets ?? 0,
      recordingPath: this.recordingPath,
      lastError: this.lastError,
    }
  }

  getRecentLog(): string[] {
    return this.supervisor?.getRecentLog() ?? []
  }

  isRunning(): boolean {
    const state = this.supervisor?.getState()
    return state !== undefined && state !== 'idle' && state !== 'error'
  }

  async start(
    mode: SessionMode,
    settings: AppSettings,
    devices: CaptureDevice[],
  ): Promise<StartSessionResult> {
    if (this.isRunning()) return { ok: false, error: 'A session is already running' }

    const warnings: string[] = []

    const videoDevice = devices.find(
      (d) => d.kind === 'video' && (d.id === settings.source.videoDeviceId || d.altName === settings.source.videoDeviceId),
    )
    if (!videoDevice) {
      return { ok: false, error: 'Select a camera before going live' }
    }

    const audioDevice =
      devices.find(
        (d) => d.kind === 'audio' && (d.id === settings.source.audioDeviceId || d.altName === settings.source.audioDeviceId),
      ) ?? null
    if (!audioDevice) {
      warnings.push('No microphone selected — this session will have no sound.')
    }

    const encoder = selectEncoder(settings.encoder, this.options.ffmpeg.encoders, this.options.platform, {
      allowRestricted: this.options.allowRestrictedEncoders,
    })
    if (!encoder) {
      return {
        ok: false,
        error:
          'No usable H.264 encoder was found on this computer. Update your graphics driver, or reinstall the app.',
      }
    }
    if (!encoder.hardware) {
      warnings.push(
        `Using ${encoder.label}. Hardware encoding was not available, so streaming and recording together may strain the CPU.`,
      )
    }

    if (!this.options.ffmpeg.muxers.has('fifo')) {
      warnings.push(
        'This FFmpeg build has no fifo muxer, so a weak connection may interrupt the stream instead of riding it out.',
      )
    }

    const wantStream = mode === 'stream' || mode === 'both'
    const wantRecord = mode === 'record' || mode === 'both'

    if (wantStream && settings.stream.streamKey.trim().length === 0) {
      return { ok: false, error: 'Paste your stream key before going live' }
    }

    const captureFormat: VideoFormat = settings.source.captureFormat ?? defaultFormatFor([], 30)
    const crop = computeCrop(captureFormat, settings.framing)

    // The most common quality complaint in crop-based vertical workflows: a
    // 1080p camera cropped to 9:16 leaves only 1080 lines, so a 1080x1920
    // master is really a 78% upscale. Say so rather than letting it look broken.
    if (wantRecord && isUpscaling(crop, settings.record.target.height)) {
      warnings.push(
        `Your camera gives ${crop.width}x${crop.height} after cropping, which is smaller than the ` +
          `${settings.record.target.width}x${settings.record.target.height} recording. The result will be ` +
          `upscaled and softer. A 4K capture mode would fix this.`,
      )
    }
    if (wantStream && isUpscaling(crop, settings.stream.target.height)) {
      warnings.push(
        `Cropping leaves ${crop.width}x${crop.height}, below the ${settings.stream.target.width}x${settings.stream.target.height} stream size.`,
      )
    }

    let resolvedPath: string | null = null
    if (wantRecord) {
      try {
        await mkdir(settings.record.directory, { recursive: true })
      } catch {
        return { ok: false, error: `Cannot write to the recording folder: ${settings.record.directory}` }
      }
      const name = expandFilenameTemplate(settings.record.filenameTemplate, new Date())
      resolvedPath = join(settings.record.directory, `${name}.${settings.record.container}`)
    }

    let args: string[]
    try {
      const built = buildFfmpegArgs({
        videoDevice,
        audioDevice,
        captureFormat,
        framing: settings.framing,
        audio: settings.audio,
        stream: wantStream ? settings.stream : null,
        record: wantRecord ? { ...settings.record, resolvedPath: resolvedPath! } : null,
        preview: settings.previewEnabled,
        encoder,
        rnnoiseModelPath: this.options.rnnoiseModelPath,
      })
      args = built.args
      this.recordingPath = built.recordingPath
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }

    this.lastError = null
    this.lastProgress = null
    this.mode = mode
    this.startedAt = Date.now()

    const supervisor = new PipelineSupervisor({
      ffmpegPath: this.options.ffmpeg.path,
      args,
      // Restarting only happens when the capture device itself dies. Network
      // trouble is absorbed inside FFmpeg and never reaches here.
      autoRestart: true,
    })
    this.supervisor = supervisor

    supervisor.on('progress', (snapshot) => {
      this.lastProgress = snapshot
      this.emit('status', this.getStatus())
    })
    supervisor.on('health', () => this.emit('status', this.getStatus()))
    supervisor.on('state', () => this.emit('status', this.getStatus()))
    supervisor.on('levels', (levels: AudioLevels) => this.emit('levels', levels))
    supervisor.on('preview', (jpeg: Buffer) => this.emit('preview', jpeg))
    supervisor.on('log', (line: string) => this.emit('log', line))
    supervisor.on('error', (message: string) => {
      this.lastError = message
      this.emit('status', this.getStatus())
    })
    supervisor.on('exit', (code, expected) => {
      if (!expected) {
        this.lastError = `The video engine stopped unexpectedly (code ${code}).`
      }
      this.emit('status', this.getStatus())
    })

    supervisor.start()
    return { ok: true, warnings }
  }

  async stop(): Promise<void> {
    const supervisor = this.supervisor
    if (!supervisor) return

    await supervisor.stop()
    this.supervisor = null
    this.mode = null
    this.startedAt = 0
    this.emit('status', this.getStatus())
  }
}
