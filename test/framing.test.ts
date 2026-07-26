import { describe, it, expect } from 'vitest'
import {
  computeCrop,
  largestFittingRect,
  toEven,
  clamp,
  isUpscaling,
  resolutionHeadroom,
} from '../src/main/pipeline/framing.js'
import { DEFAULT_FRAMING, VERTICAL_ASPECT } from '../src/shared/constants.js'
import type { Framing } from '../src/shared/types.js'

const framing = (over: Partial<Framing> = {}): Framing => ({ ...DEFAULT_FRAMING, ...over })

describe('toEven', () => {
  it('rounds down to an even number', () => {
    expect(toEven(1080)).toBe(1080)
    expect(toEven(607.5)).toBe(606)
    expect(toEven(609)).toBe(608)
  })

  it('never returns below the minimum', () => {
    expect(toEven(0)).toBe(2)
    expect(toEven(-40)).toBe(2)
    expect(toEven(1, 0)).toBe(0)
  })
})

describe('clamp', () => {
  it('bounds values and survives NaN', () => {
    expect(clamp(5, 0, 1)).toBe(1)
    expect(clamp(-5, 0, 1)).toBe(0)
    expect(clamp(Number.NaN, 0, 1)).toBe(0)
  })
})

describe('largestFittingRect', () => {
  it('is height-limited on a landscape source', () => {
    const r = largestFittingRect(1920, 1080)
    expect(r.height).toBe(1080)
    expect(r.width).toBeCloseTo(1080 * VERTICAL_ASPECT, 5)
    expect(r.width).toBeLessThanOrEqual(1920)
  })

  it('is width-limited on a source narrower than 9:16', () => {
    const r = largestFittingRect(400, 2000)
    expect(r.width).toBe(400)
    expect(r.height).toBeCloseTo(400 / VERTICAL_ASPECT, 5)
    expect(r.height).toBeLessThanOrEqual(2000)
  })

  it('never exceeds the source in either axis', () => {
    for (const [w, h] of [[1920, 1080], [1280, 720], [3840, 2160], [640, 480], [1080, 1920]]) {
      const r = largestFittingRect(w, h)
      expect(r.width).toBeLessThanOrEqual(w + 1e-9)
      expect(r.height).toBeLessThanOrEqual(h + 1e-9)
    }
  })
})

describe('computeCrop', () => {
  it('takes the full height of a 1080p webcam', () => {
    const crop = computeCrop({ width: 1920, height: 1080 }, framing())
    expect(crop.height).toBe(1080)
    expect(crop.width).toBe(606) // 607.5 snapped down to even
    expect(crop.y).toBe(0)
  })

  it('centres by default', () => {
    const crop = computeCrop({ width: 1920, height: 1080 }, framing())
    expect(crop.x).toBe(toEven((1920 - 606) / 2, 0))
  })

  it('pans to the edges without leaving the frame', () => {
    const left = computeCrop({ width: 1920, height: 1080 }, framing({ panX: 0 }))
    expect(left.x).toBe(0)

    const right = computeCrop({ width: 1920, height: 1080 }, framing({ panX: 1 }))
    expect(right.x + right.width).toBeLessThanOrEqual(1920)
    expect(right.x).toBe(toEven(1920 - 606, 0))
  })

  it('clamps out-of-range pan values instead of escaping the source', () => {
    const crop = computeCrop({ width: 1920, height: 1080 }, framing({ panX: 9, panY: -4 }))
    expect(crop.x).toBeGreaterThanOrEqual(0)
    expect(crop.y).toBeGreaterThanOrEqual(0)
    expect(crop.x + crop.width).toBeLessThanOrEqual(1920)
    expect(crop.y + crop.height).toBeLessThanOrEqual(1080)
  })

  it('shrinks the window as zoom increases', () => {
    const one = computeCrop({ width: 1920, height: 1080 }, framing({ zoom: 1 }))
    const two = computeCrop({ width: 1920, height: 1080 }, framing({ zoom: 2 }))
    expect(two.width).toBeLessThan(one.width)
    expect(two.height).toBeLessThan(one.height)
    expect(two.height).toBe(toEven(1080 / 2))
  })

  it('clamps zoom to a sane range', () => {
    const under = computeCrop({ width: 1920, height: 1080 }, framing({ zoom: 0.1 }))
    expect(under.height).toBe(1080)
    const over = computeCrop({ width: 1920, height: 1080 }, framing({ zoom: 99 }))
    expect(over.width).toBeGreaterThanOrEqual(2)
    expect(over.height).toBeGreaterThanOrEqual(2)
  })

  it('always produces even dimensions and offsets for yuv420p', () => {
    const sources = [
      { width: 1920, height: 1080 },
      { width: 1280, height: 720 },
      { width: 3840, height: 2160 },
      { width: 640, height: 480 },
      { width: 1366, height: 768 },
    ]
    for (const source of sources) {
      for (const zoom of [1, 1.3, 1.75, 2.4, 3]) {
        for (const panX of [0, 0.33, 0.5, 1]) {
          const crop = computeCrop(source, framing({ zoom, panX }))
          expect(crop.width % 2, `w ${JSON.stringify({ source, zoom })}`).toBe(0)
          expect(crop.height % 2).toBe(0)
          expect(crop.x % 2).toBe(0)
          expect(crop.y % 2).toBe(0)
          expect(crop.x + crop.width).toBeLessThanOrEqual(source.width)
          expect(crop.y + crop.height).toBeLessThanOrEqual(source.height)
        }
      }
    }
  })

  it('stays close to 9:16 after even-snapping', () => {
    for (const source of [
      { width: 1920, height: 1080 },
      { width: 3840, height: 2160 },
      { width: 1280, height: 720 },
    ]) {
      const crop = computeCrop(source, framing())
      const ratio = crop.width / crop.height
      expect(Math.abs(ratio - VERTICAL_ASPECT)).toBeLessThan(0.01)
    }
  })
})

describe('upscale detection', () => {
  it('flags a 1080p webcam feeding a 1920-tall recording', () => {
    // Cropping 1920x1080 to vertical leaves only 1080 lines, so a 1080x1920
    // master is a 78% upscale. This is the single most common quality
    // complaint in crop-based vertical workflows and the UI must say so.
    const crop = computeCrop({ width: 1920, height: 1080 }, framing())
    expect(isUpscaling(crop, 1920)).toBe(true)
    expect(resolutionHeadroom(crop, 1920)).toBeCloseTo(1080 / 1920, 3)
  })

  it('does not flag a 4K source feeding the same target', () => {
    const crop = computeCrop({ width: 3840, height: 2160 }, framing())
    expect(crop.height).toBe(2160)
    expect(isUpscaling(crop, 1920)).toBe(false)
  })

  it('flags a 1080p source at 720x1280 too', () => {
    const crop = computeCrop({ width: 1920, height: 1080 }, framing())
    expect(isUpscaling(crop, 1280)).toBe(true)
  })

  it('reports zero headroom for a nonsense target', () => {
    const crop = computeCrop({ width: 1920, height: 1080 }, framing())
    expect(resolutionHeadroom(crop, 0)).toBe(0)
  })
})
