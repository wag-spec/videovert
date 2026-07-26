import { buildFilterGraph, type GraphBranch } from './graph.js'
import { toEven } from './framing.js'
import { audioEncoderArgs, videoEncoderArgs, type EncoderInfo } from './encoders.js'
import {
  OUTPUT_QUEUE_PACKETS,
  PREVIEW_FPS,
  PREVIEW_HEIGHT,
  PREVIEW_WIDTH,
} from '../../shared/constants.js'
import type {
  AudioSettings,
  CaptureBackend,
  CaptureDevice,
  Framing,
  RecordSettings,
  StreamSettings,
  VideoFormat,
} from '../../shared/types.js'

/** File descriptor FFmpeg writes machine-readable `-progress` output to. */
export const PROGRESS_FD = 3

export interface BuildArgsOptions {
  videoDevice: CaptureDevice
  audioDevice: CaptureDevice | null
  captureFormat: VideoFormat
  framing: Framing
  audio: AudioSettings
  stream: StreamSettings | null
  record: (RecordSettings & { resolvedPath: string }) | null
  preview: boolean
  encoder: EncoderInfo
  rnnoiseModelPath?: string
}

export interface BuiltArgs {
  args: string[]
  /** Resolved output branches, in the order they appear in the argument list. */
  branches: GraphBranch[]
  recordingPath: string | null
}

function dshowName(device: CaptureDevice): string {
  // The "alternative name" is a stable PnP path. Friendly names collide the
  // moment somebody plugs in two identical capture cards, which is exactly the
  // multi-camera setup this app is aimed at.
  const name = device.altName || device.id
  const prefix = device.kind === 'video' ? 'video=' : 'audio='
  return `${prefix}${name}`
}

/** Capture-side arguments for one input, before `-i`. */
export function inputArgs(
  device: CaptureDevice,
  format: VideoFormat | null,
  backend: CaptureBackend,
): string[] {
  // A generous ring buffer is the difference between "dropped frames" and a
  // stable capture when the encoder briefly stalls.
  const rtbuf = device.kind === 'video' ? '512M' : '128M'
  const common = ['-thread_queue_size', '1024', '-rtbufsize', rtbuf]

  switch (backend) {
    case 'dshow': {
      const size =
        device.kind === 'video' && format
          ? ['-video_size', `${format.width}x${format.height}`, '-framerate', String(format.fps)]
          : []
      return ['-f', 'dshow', ...common, ...size, '-i', dshowName(device)]
    }
    case 'avfoundation': {
      const size =
        device.kind === 'video' && format
          ? ['-video_size', `${format.width}x${format.height}`, '-framerate', String(format.fps)]
          : []
      const spec = device.kind === 'video' ? `${device.id}:none` : `none:${device.id}`
      return ['-f', 'avfoundation', ...common, ...size, '-i', spec]
    }
    case 'v4l2': {
      if (device.kind === 'audio') {
        return ['-f', 'alsa', ...common, '-i', device.id]
      }
      const size = format
        ? ['-video_size', `${format.width}x${format.height}`, '-framerate', String(format.fps)]
        : []
      const pix = format?.pixelFormat ? ['-input_format', format.pixelFormat] : []
      return ['-f', 'v4l2', ...common, ...pix, ...size, '-i', device.id]
    }
    case 'lavfi':
      return ['-f', 'lavfi', '-i', device.id]
    default:
      throw new Error(`inputArgs: unsupported backend ${backend}`)
  }
}

/**
 * Output arguments for the broadcast leg.
 *
 * Everything interesting happens in the `fifo` muxer. It runs the RTMP muxer on
 * its own thread behind a bounded queue, so when the uplink stalls the queue
 * absorbs it instead of back-pressuring the filter graph — which is what would
 * otherwise stall the *recording* too. On overflow it discards packets and
 * keeps going; on a dropped connection it reconnects by itself and resumes at
 * the next keyframe. That is precisely the "hold on, do not stop" behaviour the
 * amber indicator reports.
 */
export function liveOutputArgs(
  videoLabel: string,
  audioLabel: string,
  stream: StreamSettings,
  encoder: EncoderInfo,
  audioSettings: AudioSettings,
): string[] {
  const url = stream.serverUrl.endsWith('/')
    ? `${stream.serverUrl}${stream.streamKey}`
    : `${stream.serverUrl}/${stream.streamKey}`

  return [
    '-map', videoLabel,
    '-map', audioLabel,
    ...videoEncoderArgs(encoder, stream.target, 'live'),
    '-pix_fmt', 'yuv420p',
    ...audioEncoderArgs(stream.target, audioSettings.sampleRate, audioSettings.channels),
    '-f', 'fifo',
    '-fifo_format', 'flv',
    '-queue_size', String(OUTPUT_QUEUE_PACKETS),
    '-drop_pkts_on_overflow', '1',
    '-attempt_recovery', '1',
    '-recovery_wait_time', '1',
    '-restart_with_keyframe', '1',
    // 0 means keep retrying forever. The user stops the stream, not the app.
    '-max_recovery_attempts', '0',
    url,
  ]
}

export function recordOutputArgs(
  videoLabel: string,
  audioLabel: string,
  record: RecordSettings,
  resolvedPath: string,
  encoder: EncoderInfo,
  audioSettings: AudioSettings,
): string[] {
  const containerArgs =
    record.container === 'mp4'
      ? // Fragmented MP4 so a power cut leaves a playable file rather than a
        // zero-length one with no moov atom.
        ['-f', 'mp4', '-movflags', '+frag_keyframe+empty_moov+default_base_moof']
      : ['-f', 'matroska']

  return [
    '-map', videoLabel,
    '-map', audioLabel,
    ...videoEncoderArgs(encoder, record.target, 'record'),
    '-pix_fmt', 'yuv420p',
    ...audioEncoderArgs(record.target, audioSettings.sampleRate, audioSettings.channels),
    ...containerArgs,
    resolvedPath,
  ]
}

/** Low-rate MJPEG on stdout. Cheap, and it survives any GPU/driver combination. */
export function previewOutputArgs(videoLabel: string): string[] {
  return ['-map', videoLabel, '-q:v', '7', '-f', 'mpjpeg', 'pipe:1']
}

/**
 * Force an output branch onto even dimensions.
 *
 * H.264 with yuv420p subsamples chroma by two in both axes, so every encoder
 * rejects an odd width or height. Settings files, custom presets and a user
 * typing their own resolution can all produce one. Catching it here turns a
 * cryptic `width not divisible by 2` several seconds into a live broadcast into
 * a silently correct stream.
 */
export function normalizeBranch(branch: GraphBranch): GraphBranch {
  return {
    ...branch,
    width: toEven(branch.width),
    height: toEven(branch.height),
    fps: Math.max(1, Math.round(branch.fps)),
  }
}

export function expandFilenameTemplate(template: string, at: Date): string {
  const pad = (n: number, w = 2) => String(n).padStart(w, '0')
  return template
    .replace(/%Y/g, String(at.getFullYear()))
    .replace(/%m/g, pad(at.getMonth() + 1))
    .replace(/%d/g, pad(at.getDate()))
    .replace(/%H/g, pad(at.getHours()))
    .replace(/%M/g, pad(at.getMinutes()))
    .replace(/%S/g, pad(at.getSeconds()))
}

/** Assemble the complete FFmpeg argument vector for a session. */
export function buildFfmpegArgs(options: BuildArgsOptions): BuiltArgs {
  const {
    videoDevice,
    audioDevice,
    captureFormat,
    framing,
    audio,
    stream,
    record,
    preview,
    encoder,
  } = options

  if (!stream && !record) {
    throw new Error('buildFfmpegArgs: nothing to do — enable streaming, recording, or both')
  }

  const branches: GraphBranch[] = []
  if (record) {
    branches.push(
      normalizeBranch({
        id: 'record',
        width: record.target.width,
        height: record.target.height,
        fps: record.target.fps,
      }),
    )
  }
  if (stream) {
    branches.push(
      normalizeBranch({
        id: 'live',
        width: stream.target.width,
        height: stream.target.height,
        fps: stream.target.fps,
      }),
    )
  }
  if (preview) {
    branches.push(
      normalizeBranch({
        id: 'preview',
        width: PREVIEW_WIDTH,
        height: PREVIEW_HEIGHT,
        fps: PREVIEW_FPS,
      }),
    )
  }

  const hasAudio = audioDevice !== null
  const graph = buildFilterGraph({
    source: captureFormat,
    framing,
    audio,
    videoInput: 0,
    audioInput: hasAudio ? 1 : 0,
    branches,
    meter: hasAudio,
    rnnoiseModelPath: options.rnnoiseModelPath,
  })

  // Deliberately no `-nostdin`: the supervisor stops a session by writing "q",
  // which lets FFmpeg finalise the recording properly. Killing the process
  // instead can leave a container without its index.
  const args: string[] = ['-hide_banner', '-loglevel', 'info']

  args.push(...inputArgs(videoDevice, captureFormat, videoDevice.backend))
  if (audioDevice) {
    args.push(...inputArgs(audioDevice, null, audioDevice.backend))
  }

  args.push('-filter_complex', graph.filterComplex)

  if (record) {
    args.push(
      ...recordOutputArgs(
        graph.video.record,
        graph.audio.record,
        record,
        record.resolvedPath,
        encoder,
        audio,
      ),
    )
  }
  if (stream) {
    args.push(
      ...liveOutputArgs(graph.video.live, graph.audio.live, stream, encoder, audio),
    )
  }
  if (preview) {
    args.push(...previewOutputArgs(graph.video.preview))
  }
  if (graph.meter) {
    args.push('-map', graph.meter, '-f', 'null', '-')
  }

  args.push('-progress', `pipe:${PROGRESS_FD}`, '-nostats')

  return {
    args,
    branches,
    recordingPath: record?.resolvedPath ?? null,
  }
}
