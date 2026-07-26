import { describe, it, expect } from 'vitest'
import {
  buildFfmpegArgs,
  expandFilenameTemplate,
  inputArgs,
  liveOutputArgs,
  PROGRESS_FD,
} from '../src/main/pipeline/args.js'
import { ENCODERS, selectEncoder, videoEncoderArgs, encoderById } from '../src/main/pipeline/encoders.js'
import {
  DEFAULT_AUDIO,
  DEFAULT_FRAMING,
  DEFAULT_RECORD_TARGET,
  DEFAULT_STREAM_TARGET,
  FACEBOOK_RTMPS_URL,
} from '../src/shared/constants.js'
import type { CaptureDevice, RecordSettings, StreamSettings } from '../src/shared/types.js'

const cam: CaptureDevice = {
  id: 'Logitech BRIO',
  label: 'Logitech BRIO',
  kind: 'video',
  backend: 'dshow',
  altName: '@device_pnp_\\\\?\\usb#vid_046d',
}
const mic: CaptureDevice = {
  id: 'Microphone (Rode NT-USB)',
  label: 'Rode NT-USB',
  kind: 'audio',
  backend: 'dshow',
}
const format = { width: 1920, height: 1080, fps: 30 }

const stream: StreamSettings = {
  enabled: true,
  serverUrl: FACEBOOK_RTMPS_URL,
  streamKey: 'FB-123-key',
  target: { ...DEFAULT_STREAM_TARGET },
}
const record: RecordSettings & { resolvedPath: string } = {
  enabled: true,
  directory: 'C:\\Videos',
  filenameTemplate: 'VL-%Y',
  container: 'mkv',
  target: { ...DEFAULT_RECORD_TARGET },
  resolvedPath: 'C:\\Videos\\VL-2026.mkv',
}

const nvenc = encoderById('h264_nvenc')!

function build(over: Partial<Parameters<typeof buildFfmpegArgs>[0]> = {}) {
  return buildFfmpegArgs({
    videoDevice: cam,
    audioDevice: mic,
    captureFormat: format,
    framing: { ...DEFAULT_FRAMING },
    audio: { ...DEFAULT_AUDIO },
    stream,
    record,
    preview: true,
    encoder: nvenc,
    ...over,
  })
}

/** Value that follows `flag` in an argv. */
function after(args: string[], flag: string): string | undefined {
  const i = args.indexOf(flag)
  return i === -1 ? undefined : args[i + 1]
}

describe('inputArgs', () => {
  it('prefers the DirectShow alternative name so duplicate cameras stay distinct', () => {
    const a = inputArgs(cam, format, 'dshow')
    expect(a).toContain('-f')
    expect(a[a.length - 1]).toBe('video=@device_pnp_\\\\?\\usb#vid_046d')
  })

  it('falls back to the friendly name when there is no alternative name', () => {
    const a = inputArgs(mic, null, 'dshow')
    expect(a[a.length - 1]).toBe('audio=Microphone (Rode NT-USB)')
  })

  it('requests the chosen capture format for video', () => {
    const a = inputArgs(cam, format, 'dshow')
    expect(after(a, '-video_size')).toBe('1920x1080')
    expect(after(a, '-framerate')).toBe('30')
  })

  it('gives video a bigger ring buffer than audio', () => {
    expect(after(inputArgs(cam, format, 'dshow'), '-rtbufsize')).toBe('512M')
    expect(after(inputArgs(mic, null, 'dshow'), '-rtbufsize')).toBe('128M')
  })

  it('maps macOS devices onto avfoundation stream specifiers', () => {
    const v = inputArgs({ ...cam, backend: 'avfoundation', id: '0' }, format, 'avfoundation')
    expect(v[v.length - 1]).toBe('0:none')
    const a = inputArgs({ ...mic, backend: 'avfoundation', id: '1' }, null, 'avfoundation')
    expect(a[a.length - 1]).toBe('none:1')
  })

  it('uses alsa for audio on linux', () => {
    const a = inputArgs({ ...mic, backend: 'v4l2', id: 'hw:0' }, null, 'v4l2')
    expect(a).toContain('alsa')
  })
})

describe('liveOutputArgs', () => {
  const args = liveOutputArgs('[v_live]', '[a_live]', stream, nvenc, DEFAULT_AUDIO)

  it('joins the server URL and stream key without doubling the slash', () => {
    expect(args[args.length - 1]).toBe('rtmps://live-api-s.facebook.com:443/rtmp/FB-123-key')
  })

  it('inserts a slash when the server URL lacks one', () => {
    const a = liveOutputArgs('[v]', '[a]', { ...stream, serverUrl: 'rtmp://x/app' }, nvenc, DEFAULT_AUDIO)
    expect(a[a.length - 1]).toBe('rtmp://x/app/FB-123-key')
  })

  it('wraps the RTMP muxer in fifo so the network cannot stall the graph', () => {
    expect(after(args, '-f')).toBe('fifo')
    expect(after(args, '-fifo_format')).toBe('flv')
  })

  it('drops packets rather than blocking the encoder', () => {
    expect(after(args, '-drop_pkts_on_overflow')).toBe('1')
  })

  it('reconnects forever — a weak uplink must never end the broadcast', () => {
    expect(after(args, '-attempt_recovery')).toBe('1')
    expect(after(args, '-max_recovery_attempts')).toBe('0')
    expect(after(args, '-restart_with_keyframe')).toBe('1')
  })

  it('stays inside the Facebook audio ceiling', () => {
    expect(after(args, '-b:a')).toBe('128k')
  })
})

describe('buildFfmpegArgs', () => {
  it('refuses to build a session that produces nothing', () => {
    expect(() => build({ stream: null, record: null, preview: false })).toThrow(/nothing to do/)
  })

  it('emits both outputs plus preview and meter for a combined session', () => {
    const { args, branches } = build()
    expect(branches.map((b) => b.id)).toEqual(['record', 'live', 'preview'])
    expect(args).toContain('[v_record]')
    expect(args).toContain('[v_live]')
    expect(args).toContain('[v_preview]')
    expect(args).toContain('[a_meter_out]')
    expect(args).toContain('C:\\Videos\\VL-2026.mkv')
  })

  it('routes progress to a dedicated fd, leaving stdout free for the preview', () => {
    const { args } = build()
    expect(after(args, '-progress')).toBe(`pipe:${PROGRESS_FD}`)
    expect(args).toContain('-nostats')
    expect(args).toContain('pipe:1') // mpjpeg preview
  })

  it('streams without recording', () => {
    const { args, recordingPath } = build({ record: null })
    expect(recordingPath).toBeNull()
    expect(args).not.toContain('[v_record]')
    expect(args).toContain('[v_live]')
  })

  it('records without streaming', () => {
    const { args } = build({ stream: null })
    expect(args).not.toContain('[v_live]')
    expect(args).not.toContain('fifo')
    expect(args).toContain('[v_record]')
  })

  it('gives the recording a higher bitrate than the broadcast', () => {
    const { args } = build()
    const bitrates = args.filter((_, i) => args[i - 1] === '-b:v')
    expect(bitrates).toContain('10000k')
    expect(bitrates).toContain('3500k')
  })

  it('gives the recording better audio than the broadcast', () => {
    const { args } = build()
    const audioRates = args.filter((_, i) => args[i - 1] === '-b:a')
    expect(audioRates).toEqual(['160k', '128k'])
  })

  it('uses fragmented mp4 so a crash still leaves a playable file', () => {
    const { args } = build({ record: { ...record, container: 'mp4', resolvedPath: 'C:\\v.mp4' } })
    expect(after(args, '-movflags')).toBe('+frag_keyframe+empty_moov+default_base_moof')
  })

  it('works with no audio device at all', () => {
    const { args } = build({ audioDevice: null })
    expect(args).not.toContain('[a_meter_out]')
    expect(args.join(' ')).not.toContain('ebur128')
  })

  it('omits the preview branch when disabled', () => {
    const { args, branches } = build({ preview: false })
    expect(branches.map((b) => b.id)).toEqual(['record', 'live'])
    expect(args).not.toContain('pipe:1')
  })

  it('passes the filtergraph as a single argument, never shell-quoted', () => {
    const { args } = build()
    const graph = after(args, '-filter_complex')!
    expect(graph).toContain('crop=')
    expect(graph.startsWith('"')).toBe(false)
  })
})

describe('output dimension normalisation', () => {
  // Regression: an odd width reached libx264 and failed with "width not
  // divisible by 2" several seconds into a live session. Every H.264 encoder
  // rejects odd dimensions under yuv420p, so they must never leave the builder.
  it('snaps an odd recording width to even', () => {
    const { args } = build({
      record: { ...record, target: { ...DEFAULT_RECORD_TARGET, width: 405, height: 721 } },
    })
    const graph = after(args, '-filter_complex')!
    expect(graph).toContain('scale=404:720')
    expect(graph).not.toContain('405')
    expect(graph).not.toContain('721')
  })

  it('snaps an odd streaming width to even', () => {
    const { args } = build({
      stream: { ...stream, target: { ...DEFAULT_STREAM_TARGET, width: 719, height: 1279 } },
    })
    expect(after(args, '-filter_complex')!).toContain('scale=718:1278')
  })

  it('rounds a fractional framerate to a whole number', () => {
    const { branches } = build({
      stream: { ...stream, target: { ...DEFAULT_STREAM_TARGET, fps: 29.97 } },
    })
    expect(branches.find((b) => b.id === 'live')!.fps).toBe(30)
  })

  it('never emits an odd dimension for any plausible target', () => {
    for (const [w, h] of [[405, 721], [719, 1279], [1, 1], [1081, 1921], [3, 5]]) {
      const { branches } = build({
        record: { ...record, target: { ...DEFAULT_RECORD_TARGET, width: w, height: h } },
      })
      const b = branches.find((x) => x.id === 'record')!
      expect(b.width % 2, `${w}x${h}`).toBe(0)
      expect(b.height % 2).toBe(0)
      expect(b.width).toBeGreaterThanOrEqual(2)
      expect(b.height).toBeGreaterThanOrEqual(2)
    }
  })

  it('leaves the standard presets untouched', () => {
    const { branches } = build()
    expect(branches.find((b) => b.id === 'record')).toMatchObject({ width: 1080, height: 1920 })
    expect(branches.find((b) => b.id === 'live')).toMatchObject({ width: 720, height: 1280 })
  })
})

describe('expandFilenameTemplate', () => {
  it('expands date tokens with zero padding', () => {
    const at = new Date(2026, 6, 4, 9, 5, 3) // 4 Jul 2026 09:05:03 local
    expect(expandFilenameTemplate('VL-%Y-%m-%d_%H-%M-%S', at)).toBe('VL-2026-07-04_09-05-03')
  })

  it('leaves a template with no tokens alone', () => {
    expect(expandFilenameTemplate('stream', new Date())).toBe('stream')
  })
})

describe('encoder selection', () => {
  it('prefers NVENC when it is available', () => {
    const picked = selectEncoder('auto', new Set(['h264_nvenc', 'h264_mf', 'libx264']), 'win32')
    expect(picked?.id).toBe('h264_nvenc')
  })

  it('falls back to Media Foundation over GPL x264 on Windows', () => {
    const picked = selectEncoder('auto', new Set(['h264_mf', 'libx264']), 'win32')
    expect(picked?.id).toBe('h264_mf')
  })

  it('never auto-selects a restricted encoder in a shipped build', () => {
    const picked = selectEncoder('auto', new Set(['libx264']), 'win32')
    expect(picked).toBeNull()
  })

  it('allows x264 when explicitly permitted, for dev builds', () => {
    const picked = selectEncoder('auto', new Set(['libx264']), 'win32', { allowRestricted: true })
    expect(picked?.id).toBe('libx264')
  })

  it('honours an explicit choice that is actually present', () => {
    const picked = selectEncoder('h264_qsv', new Set(['h264_nvenc', 'h264_qsv']), 'win32')
    expect(picked?.id).toBe('h264_qsv')
  })

  it('falls back gracefully when the saved encoder no longer exists', () => {
    // Settings can outlive the GPU they were written for.
    const picked = selectEncoder('h264_nvenc', new Set(['h264_mf']), 'win32')
    expect(picked?.id).toBe('h264_mf')
  })

  it('does not offer Windows encoders on macOS', () => {
    const picked = selectEncoder('auto', new Set(['h264_videotoolbox', 'h264_nvenc']), 'darwin')
    expect(picked?.id).toBe('h264_videotoolbox')
  })

  it('returns null when nothing usable is present', () => {
    expect(selectEncoder('auto', new Set(), 'win32')).toBeNull()
  })

  it('marks x264 as restricted so the licence story stays honest', () => {
    expect(ENCODERS.find((e) => e.id === 'libx264')?.restricted).toBe(true)
    expect(ENCODERS.filter((e) => e.hardware).every((e) => !e.restricted)).toBe(true)
  })
})

describe('videoEncoderArgs', () => {
  it('sets a keyframe every 2 seconds, as the platforms require', () => {
    const a = videoEncoderArgs(nvenc, DEFAULT_STREAM_TARGET, 'live')
    expect(after(a, '-g')).toBe('60') // 30fps * 2s
  })

  it('uses CBR with a tight VBV for live', () => {
    const a = videoEncoderArgs(nvenc, DEFAULT_STREAM_TARGET, 'live')
    expect(after(a, '-maxrate')).toBe('3500k')
    expect(after(a, '-bufsize')).toBe('7000k')
    expect(after(a, '-rc')).toBe('cbr')
  })

  it('allows a looser buffer when recording', () => {
    const a = videoEncoderArgs(nvenc, DEFAULT_RECORD_TARGET, 'record')
    expect(after(a, '-bufsize')).toBe('30000k')
  })

  it('drops B-frames for live to keep latency down', () => {
    expect(after(videoEncoderArgs(nvenc, DEFAULT_STREAM_TARGET, 'live'), '-bf')).toBe('0')
    expect(after(videoEncoderArgs(nvenc, DEFAULT_RECORD_TARGET, 'record'), '-bf')).toBe('2')
  })

  it('produces arguments for every declared encoder', () => {
    for (const enc of ENCODERS) {
      const a = videoEncoderArgs(enc, DEFAULT_STREAM_TARGET, 'live')
      expect(a[0], enc.id).toBe('-c:v')
      expect(a[1]).toBe(enc.id)
      expect(a).toContain('-b:v')
    }
  })
})
