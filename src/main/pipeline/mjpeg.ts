/**
 * Demultiplexer for FFmpeg's `mpjpeg` muxer.
 *
 * The stream looks like:
 *
 *   --ffmpeg\r\n
 *   Content-Type: image/jpeg\r\n
 *   Content-Length: 12345\r\n
 *   \r\n
 *   <12345 bytes of JPEG>
 *   \r\n
 *
 * We drive the preview pane from this rather than sharing a GPU texture: it
 * costs a few percent of one core, and it works identically on every driver,
 * GPU and remote-desktop session a customer might have. The preview is for
 * framing, not for monitoring latency.
 */
export class MjpegDemuxer {
  private buffer: Buffer = Buffer.alloc(0)
  /** Guard against a desynchronised stream eating all available memory. */
  private readonly maxBuffer: number

  constructor(maxBuffer = 16 * 1024 * 1024) {
    this.maxBuffer = maxBuffer
  }

  push(chunk: Buffer): Buffer[] {
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk])
    const frames: Buffer[] = []

    for (;;) {
      const headerEnd = this.findHeaderEnd()
      if (headerEnd === -1) break

      const header = this.buffer.subarray(0, headerEnd).toString('latin1')
      const match = /Content-Length:\s*(\d+)/i.exec(header)
      if (!match) {
        // Not a header we understand — drop a byte and resynchronise rather
        // than spinning on the same offset forever.
        this.buffer = this.buffer.subarray(1)
        continue
      }

      const length = Number(match[1])
      const bodyStart = headerEnd
      if (this.buffer.length < bodyStart + length) break

      frames.push(Buffer.from(this.buffer.subarray(bodyStart, bodyStart + length)))
      this.buffer = this.buffer.subarray(bodyStart + length)
    }

    if (this.buffer.length > this.maxBuffer) {
      this.buffer = Buffer.alloc(0)
    }

    return frames
  }

  reset(): void {
    this.buffer = Buffer.alloc(0)
  }

  /** Offset just past the blank line that terminates the part header. */
  private findHeaderEnd(): number {
    const crlf = this.buffer.indexOf('\r\n\r\n', 0, 'latin1')
    if (crlf !== -1) return crlf + 4
    const lf = this.buffer.indexOf('\n\n', 0, 'latin1')
    if (lf !== -1) return lf + 2
    return -1
  }
}
