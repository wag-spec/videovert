import { describe, it, expect } from 'vitest'
import {
  parseDshowDevices,
  parseAvfoundationDevices,
  parseDshowFormats,
  pickBestFormat,
  sortFormats,
} from '../src/main/devices/parse.js'

// Real output from `ffmpeg -list_devices true -f dshow -i dummy` on Windows 11.
const DSHOW_LISTING = String.raw`
[dshow @ 0000021e1a0b2c40] "DirectShow video devices (some may be both video and audio devices)"
[dshow @ 0000021e1a0b2c40] DirectShow video devices (some may be both video and audio devices)
[dshow @ 0000021e1a0b2c40]  "Logitech BRIO"
[dshow @ 0000021e1a0b2c40]     Alternative name "@device_pnp_\\?\usb#vid_046d&pid_085e&mi_00#7&1f2d3e4a&0&0000#{65e8773d-8f56-11d0-a3b9-00a0c9223196}\global"
[dshow @ 0000021e1a0b2c40]  "Cam Link 4K"
[dshow @ 0000021e1a0b2c40]     Alternative name "@device_pnp_\\?\usb#vid_0fd9&pid_0066#{65e8773d-8f56-11d0-a3b9-00a0c9223196}\global"
[dshow @ 0000021e1a0b2c40] DirectShow audio devices
[dshow @ 0000021e1a0b2c40]  "Microphone (Rode NT-USB)"
[dshow @ 0000021e1a0b2c40]     Alternative name "@device_cm_{33D9A762-90C8-11D0-BD43-00A0C911CE86}\wave_{9A3B1C2D}"
[dshow @ 0000021e1a0b2c40]  "Line In (Realtek(R) Audio)"
[dshow @ 0000021e1a0b2c40]     Alternative name "@device_cm_{33D9A762-90C8-11D0-BD43-00A0C911CE86}\wave_{1B2C3D4E}"
`

describe('parseDshowDevices', () => {
  const devices = parseDshowDevices(DSHOW_LISTING)

  it('separates video and audio by section header', () => {
    expect(devices.filter((d) => d.kind === 'video').map((d) => d.label)).toEqual([
      'Logitech BRIO',
      'Cam Link 4K',
    ])
    expect(devices.filter((d) => d.kind === 'audio').map((d) => d.label)).toEqual([
      'Microphone (Rode NT-USB)',
      'Line In (Realtek(R) Audio)',
    ])
  })

  it('captures the stable alternative name', () => {
    const brio = devices.find((d) => d.label === 'Logitech BRIO')!
    expect(brio.altName).toContain('@device_pnp_')
    expect(brio.altName).toContain('vid_046d')
  })

  it('attaches each alternative name to the right device', () => {
    expect(devices.find((d) => d.label === 'Cam Link 4K')!.altName).toContain('vid_0fd9')
  })

  it('tags every device with the dshow backend', () => {
    expect(devices.every((d) => d.backend === 'dshow')).toBe(true)
  })

  it('handles a machine with no devices at all', () => {
    expect(parseDshowDevices('')).toEqual([])
    expect(parseDshowDevices('[dshow @ 1] DirectShow video devices\n')).toEqual([])
  })

  it('ignores a quoted line appearing before any section header', () => {
    // The first line of real output is a quoted header, not a device.
    expect(devices.map((d) => d.label)).not.toContain(
      'DirectShow video devices (some may be both video and audio devices)',
    )
  })

  it('keeps names containing parentheses and punctuation intact', () => {
    expect(devices.map((d) => d.label)).toContain('Line In (Realtek(R) Audio)')
  })
})

const AVF_LISTING = `
[AVFoundation indev @ 0x7f8] AVFoundation video devices:
[AVFoundation indev @ 0x7f8] [0] FaceTime HD Camera
[AVFoundation indev @ 0x7f8] [1] Cam Link 4K
[AVFoundation indev @ 0x7f8] [2] Capture screen 0
[AVFoundation indev @ 0x7f8] AVFoundation audio devices:
[AVFoundation indev @ 0x7f8] [0] Built-in Microphone
[AVFoundation indev @ 0x7f8] [1] Rode NT-USB
`

describe('parseAvfoundationDevices', () => {
  const devices = parseAvfoundationDevices(AVF_LISTING)

  it('uses the numeric index as the device id, which is what FFmpeg wants', () => {
    const cam = devices.find((d) => d.label === 'Cam Link 4K')!
    expect(cam.id).toBe('1')
    expect(cam.kind).toBe('video')
  })

  it('restarts indexing for audio devices', () => {
    const mic = devices.find((d) => d.label === 'Rode NT-USB')!
    expect(mic.id).toBe('1')
    expect(mic.kind).toBe('audio')
  })

  it('finds every device', () => {
    expect(devices).toHaveLength(5)
    expect(devices.every((d) => d.backend === 'avfoundation')).toBe(true)
  })

  it('survives an empty listing', () => {
    expect(parseAvfoundationDevices('')).toEqual([])
  })
})

// Real output from `ffmpeg -f dshow -list_options true -i video="Logitech BRIO"`.
const DSHOW_OPTIONS = String.raw`
[dshow @ 000001] DirectShow video device options (from video devices)
[dshow @ 000001]  Pin "Capture" (alternative pin name "0")
[dshow @ 000001]   pixel_format=yuyv422  min s=640x480 fps=5 max s=640x480 fps=30
[dshow @ 000001]   pixel_format=yuyv422  min s=1280x720 fps=5 max s=1280x720 fps=10
[dshow @ 000001]   vcodec=mjpeg  min s=1280x720 fps=5 max s=1280x720 fps=60
[dshow @ 000001]   vcodec=mjpeg  min s=1920x1080 fps=5 max s=1920x1080 fps=30
[dshow @ 000001]   vcodec=mjpeg  min s=3840x2160 fps=5 max s=3840x2160 fps=30
[dshow @ 000001]   pixel_format=nv12  min s=1920x1080 fps=5 max s=1920x1080 fps=30
`

describe('parseDshowFormats', () => {
  const formats = parseDshowFormats(DSHOW_OPTIONS)

  it('reads the maximum of each advertised range', () => {
    const uhd = formats.find((f) => f.width === 3840)!
    expect(uhd).toEqual({ width: 3840, height: 2160, fps: 30, pixelFormat: 'mjpeg' })
  })

  it('reads both vcodec and pixel_format lines', () => {
    expect(formats.some((f) => f.pixelFormat === 'mjpeg')).toBe(true)
    expect(formats.some((f) => f.pixelFormat === 'nv12')).toBe(true)
    expect(formats.some((f) => f.pixelFormat === 'yuyv422')).toBe(true)
  })

  it('keeps the same resolution offered under different pixel formats', () => {
    const fullHd = formats.filter((f) => f.width === 1920)
    expect(fullHd.length).toBeGreaterThan(1)
  })

  it('sorts the largest mode first', () => {
    expect(formats[0].width).toBe(3840)
  })

  it('ignores lines that are not format advertisements', () => {
    expect(formats.every((f) => f.width >= 640)).toBe(true)
  })

  it('returns nothing for unrelated output', () => {
    expect(parseDshowFormats('[dshow @ 1] Could not enumerate video devices')).toEqual([])
  })
})

describe('pickBestFormat', () => {
  it('prefers the tallest source, because height is what survives a 9:16 crop', () => {
    const best = pickBestFormat([
      { width: 1920, height: 816, fps: 30 },
      { width: 1440, height: 1080, fps: 30 },
    ])
    // 1920x816 has more pixels, but cropping to vertical keeps only 816 lines.
    expect(best).toEqual({ width: 1440, height: 1080, fps: 30 })
  })

  it('picks 4K over 1080p on a BRIO', () => {
    const best = pickBestFormat(parseDshowFormats(DSHOW_OPTIONS))
    expect(best!.height).toBe(2160)
  })

  it('prefers the target framerate over a higher one', () => {
    const best = pickBestFormat(
      [
        { width: 1920, height: 1080, fps: 60 },
        { width: 1920, height: 1080, fps: 30 },
      ],
      30,
    )
    expect(best!.fps).toBe(30)
  })

  it('accepts a higher framerate rather than dropping below target', () => {
    const best = pickBestFormat(
      [
        { width: 1920, height: 1080, fps: 60 },
        { width: 1920, height: 1080, fps: 15 },
      ],
      30,
    )
    expect(best!.fps).toBe(60)
  })

  it('returns null when the device advertises nothing', () => {
    expect(pickBestFormat([])).toBeNull()
  })
})

describe('sortFormats', () => {
  it('does not mutate its input', () => {
    const input = [
      { width: 640, height: 480, fps: 30 },
      { width: 1920, height: 1080, fps: 30 },
    ]
    const copy = [...input]
    sortFormats(input)
    expect(input).toEqual(copy)
  })
})
