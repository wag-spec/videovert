import { VERTICAL_ASPECT } from '../../shared/constants.js'
import type { CropRect, Framing, VideoFormat } from '../../shared/types.js'

/** Round down to an even number, never below `min`. H.264 chroma needs even dimensions. */
export function toEven(value: number, min = 2): number {
  const floored = Math.floor(value)
  const even = floored - (floored % 2)
  return Math.max(min, even)
}

export function clamp(value: number, lo: number, hi: number): number {
  if (Number.isNaN(value)) return lo
  return Math.min(hi, Math.max(lo, value))
}

/** The largest `aspect`-ratio rectangle that fits inside `width` x `height`. */
export function largestFittingRect(
  width: number,
  height: number,
  aspect: number = VERTICAL_ASPECT,
): { width: number; height: number } {
  let w = Math.min(width, height * aspect)
  let h = w / aspect
  if (h > height) {
    h = height
    w = h * aspect
  }
  return { width: w, height: h }
}

/**
 * Work out which rectangle of the landscape source becomes the vertical frame.
 *
 * Zoom 1 is the tallest 9:16 window the source can give us — for a 1920x1080
 * webcam that is a 608x1080 slice, i.e. we keep all the vertical resolution the
 * sensor produced and throw away the sides. Zoom above 1 shrinks that window
 * (punching in), and pan slides it around. Everything is snapped to even
 * coordinates because most hardware encoders reject odd crop offsets on
 * yuv420p.
 */
export function computeCrop(
  source: Pick<VideoFormat, 'width' | 'height'>,
  framing: Framing,
  aspect: number = VERTICAL_ASPECT,
): CropRect {
  const srcW = Math.max(2, Math.floor(source.width))
  const srcH = Math.max(2, Math.floor(source.height))

  const zoom = clamp(framing.zoom, 1, 4)
  const base = largestFittingRect(srcW, srcH, aspect)

  const cropW = toEven(Math.min(srcW, base.width / zoom))
  const cropH = toEven(Math.min(srcH, base.height / zoom))

  const panX = clamp(framing.panX, 0, 1)
  const panY = clamp(framing.panY, 0, 1)

  const x = toEven(clamp((srcW - cropW) * panX, 0, srcW - cropW), 0)
  const y = toEven(clamp((srcH - cropH) * panY, 0, srcH - cropH), 0)

  return { x, y, width: cropW, height: cropH }
}

/**
 * How much real resolution the crop leaves us, relative to an output target.
 * Below 1 means we are upscaling and the stream will look soft — the UI warns
 * on this because "why is my 4K camera blurry" is the single most common
 * support question for crop-based vertical workflows.
 */
export function resolutionHeadroom(crop: CropRect, targetHeight: number): number {
  if (targetHeight <= 0) return 0
  return crop.height / targetHeight
}

export function isUpscaling(crop: CropRect, targetHeight: number): boolean {
  return resolutionHeadroom(crop, targetHeight) < 1
}
