import type {
  AppSettings,
  EncodeTarget,
  Framing,
  AudioSettings,
} from './types.js'

/** Vertical 9:16. Everything downstream derives from this single number. */
export const VERTICAL_ASPECT = 9 / 16

/**
 * Facebook Live ingest. Meta retired plain RTMP; RTMPS on 443 is the only
 * supported transport and it also survives restrictive venue firewalls,
 * which is the common case for churches and event halls.
 */
export const FACEBOOK_RTMPS_URL = 'rtmps://live-api-s.facebook.com:443/rtmp/'

export const YOUTUBE_RTMPS_URL = 'rtmps://a.rtmps.youtube.com:443/live2/'
export const TWITCH_RTMP_URL = 'rtmp://live.twitch.tv/app/'

export interface DestinationPreset {
  id: string
  label: string
  url: string
  /** Meta caps Live audio at 128 kbps; going higher gets re-encoded or refused. */
  maxAudioBitrateKbps: number
  maxVideoBitrateKbps: number
  notes: string
}

export const DESTINATIONS: DestinationPreset[] = [
  {
    id: 'facebook',
    label: 'Facebook Live',
    url: FACEBOOK_RTMPS_URL,
    maxAudioBitrateKbps: 128,
    maxVideoBitrateKbps: 4000,
    notes:
      'Meta caps Live at 720p / 4000 kbps video / 128 kbps AAC, 2 second keyframes, 8 hour maximum.',
  },
  {
    id: 'youtube',
    label: 'YouTube Live',
    url: YOUTUBE_RTMPS_URL,
    maxAudioBitrateKbps: 192,
    maxVideoBitrateKbps: 9000,
    notes: 'YouTube accepts vertical natively and will surface it as a Short-style player.',
  },
  {
    id: 'twitch',
    label: 'Twitch',
    url: TWITCH_RTMP_URL,
    maxAudioBitrateKbps: 160,
    maxVideoBitrateKbps: 6000,
    notes: 'Twitch letterboxes vertical video; included for completeness.',
  },
  {
    id: 'custom',
    label: 'Custom RTMP/RTMPS',
    url: '',
    maxAudioBitrateKbps: 320,
    maxVideoBitrateKbps: 20000,
    notes: 'Any RTMP or RTMPS ingest, including Restream and other relays.',
  },
]

/** 720x1280 @ 3.5 Mbps — sits inside Meta's ceiling with headroom for bitrate spikes. */
export const DEFAULT_STREAM_TARGET: EncodeTarget = {
  width: 720,
  height: 1280,
  fps: 30,
  videoBitrateKbps: 3500,
  audioBitrateKbps: 128,
  keyframeIntervalSec: 2,
}

/** 1080x1920 @ 10 Mbps — the local master, deliberately better than the broadcast. */
export const DEFAULT_RECORD_TARGET: EncodeTarget = {
  width: 1080,
  height: 1920,
  fps: 30,
  videoBitrateKbps: 10000,
  audioBitrateKbps: 160,
  keyframeIntervalSec: 2,
}

export const DEFAULT_FRAMING: Framing = {
  zoom: 1,
  panX: 0.5,
  panY: 0.5,
  mirror: false,
}

export const DEFAULT_AUDIO: AudioSettings = {
  syncOffsetMs: 0,
  noiseSuppression: 'off',
  removeRumble: false,
  gainDb: 0,
  sampleRate: 48000,
  channels: 2,
}

export const PREVIEW_WIDTH = 360
export const PREVIEW_HEIGHT = 640
export const PREVIEW_FPS = 15

/**
 * Outbound packet queue in front of the RTMP muxer, in packets. At 30 fps plus
 * audio this is roughly 10 seconds of slack — enough to ride out a passing
 * mobile-network dropout without touching the recording branch.
 */
export const OUTPUT_QUEUE_PACKETS = 600

/** Reconnect backoff in milliseconds. The last value repeats forever. */
export const RECONNECT_BACKOFF_MS = [1000, 2000, 4000, 8000, 15000, 15000, 30000]

export function defaultSettings(recordDirectory: string): AppSettings {
  return {
    source: { videoDeviceId: null, audioDeviceId: null, captureFormat: null },
    framing: { ...DEFAULT_FRAMING },
    audio: { ...DEFAULT_AUDIO },
    stream: {
      enabled: true,
      serverUrl: FACEBOOK_RTMPS_URL,
      streamKey: '',
      target: { ...DEFAULT_STREAM_TARGET },
    },
    record: {
      enabled: false,
      directory: recordDirectory,
      filenameTemplate: 'VerticalLive-%Y-%m-%d_%H-%M-%S',
      container: 'mkv',
      target: { ...DEFAULT_RECORD_TARGET },
    },
    encoder: 'auto',
    previewEnabled: true,
  }
}
