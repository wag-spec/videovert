import { spawn, type ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { ProgressParser } from './progress.js'
import { MjpegDemuxer } from './mjpeg.js'
import { HealthMonitor, type HealthSnapshot } from './health.js'
import { isMeterLine, parseLevelsLine } from './levels.js'
import { RECONNECT_BACKOFF_MS } from '../../shared/constants.js'
import type {
  AudioLevels,
  PipelineState,
  ProgressSnapshot,
} from '../../shared/types.js'

export interface SupervisorEvents {
  state: (state: PipelineState) => void
  progress: (snapshot: ProgressSnapshot) => void
  levels: (levels: AudioLevels) => void
  health: (health: HealthSnapshot) => void
  preview: (jpeg: Buffer) => void
  log: (line: string) => void
  error: (message: string) => void
  exit: (code: number | null, expected: boolean) => void
}

export interface SupervisorOptions {
  ffmpegPath: string
  args: string[]
  /** Working directory; useful so relative filter asset paths resolve. */
  cwd?: string
  /** Restart automatically if FFmpeg exits unexpectedly. */
  autoRestart: boolean
  /** How long to wait for a graceful stop before killing. */
  gracefulStopMs?: number
  /** Injected for tests. */
  spawnFn?: typeof spawn
  now?: () => number
}

/**
 * Owns the FFmpeg process for one session.
 *
 * Two behaviours matter more than anything else here:
 *
 * 1. Stopping writes "q" to stdin and waits. FFmpeg then flushes and finalises
 *    every output. Killing the process instead can leave a recording without a
 *    usable index — the difference between a file and a lost broadcast.
 *
 * 2. Congestion never restarts anything. The fifo muxer already absorbs network
 *    trouble in-process, so a restart here would mean the capture genuinely
 *    died. Restarting is a last resort with backoff, and it is the only path
 *    that interrupts a recording.
 */
export class PipelineSupervisor extends EventEmitter {
  private options: SupervisorOptions
  private child: ChildProcess | null = null
  private state: PipelineState = 'idle'
  private stopping = false
  private restartIndex = 0
  private restartTimer: NodeJS.Timeout | null = null
  private killTimer: NodeJS.Timeout | null = null

  private progress = new ProgressParser()
  private demuxer = new MjpegDemuxer()
  private monitor: HealthMonitor
  private stderrTail: string[] = []
  private stderrPartial = ''

  constructor(options: SupervisorOptions) {
    super()
    this.options = options
    this.monitor = new HealthMonitor({}, options.now)
  }

  getState(): PipelineState {
    return this.state
  }

  getHealth(): HealthSnapshot {
    return this.monitor.snapshot()
  }

  /** Last few stderr lines, for the diagnostics bundle after a failure. */
  getRecentLog(): string[] {
    return [...this.stderrTail]
  }

  start(): void {
    if (this.child) return
    this.stopping = false
    this.monitor.update({ type: 'reset' })
    this.spawnChild()
  }

  private setState(state: PipelineState): void {
    if (this.state === state) return
    this.state = state
    this.emit('state', state)
  }

  private spawnChild(): void {
    this.setState(this.restartIndex > 0 ? 'restarting' : 'starting')

    const spawnFn = this.options.spawnFn ?? spawn
    const child = spawnFn(this.options.ffmpegPath, this.options.args, {
      cwd: this.options.cwd,
      windowsHide: true,
      // stdin: graceful stop. stdout: preview. stderr: logs + meter. fd3: progress.
      stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
    })
    this.child = child

    child.stdout?.on('data', (chunk: Buffer) => {
      for (const frame of this.demuxer.push(chunk)) {
        this.emit('preview', frame)
      }
    })

    child.stderr?.on('data', (chunk: Buffer) => this.consumeStderr(chunk.toString()))

    const progressPipe = child.stdio[3]
    if (progressPipe && typeof (progressPipe as NodeJS.ReadableStream).on === 'function') {
      ;(progressPipe as NodeJS.ReadableStream).on('data', (chunk: Buffer) => {
        for (const snapshot of this.progress.push(chunk.toString())) {
          this.emit('progress', snapshot)
          this.emit('health', this.monitor.update({ type: 'progress', snapshot }))
          if (this.state === 'starting' || this.state === 'restarting') {
            this.setState('running')
            this.restartIndex = 0
          }
        }
      })
    }

    child.on('error', (error) => {
      this.emit('error', `Could not start the video engine: ${error.message}`)
      this.setState('error')
    })

    child.on('close', (code) => this.handleExit(code))
  }

  private consumeStderr(text: string): void {
    this.stderrPartial += text
    let nl: number
    while ((nl = this.stderrPartial.indexOf('\n')) !== -1) {
      const line = this.stderrPartial.slice(0, nl).replace(/\r$/, '')
      this.stderrPartial = this.stderrPartial.slice(nl + 1)
      if (line.length === 0) continue

      const levels = parseLevelsLine(line)
      if (levels) {
        this.emit('levels', levels)
        continue
      }

      // Meter output is 10 lines a second; keeping it out of the log is the
      // difference between a readable diagnostic bundle and a wall of noise.
      if (isMeterLine(line)) continue

      this.emit('health', this.monitor.update({ type: 'stderr', line }))
      this.emit('log', line)

      this.stderrTail.push(line)
      if (this.stderrTail.length > 400) this.stderrTail.shift()
    }
  }

  private handleExit(code: number | null): void {
    this.child = null
    this.clearKillTimer()

    const expected = this.stopping || code === 0
    this.emit('exit', code, expected)

    if (this.stopping) {
      this.setState('idle')
      return
    }

    if (!this.options.autoRestart) {
      this.setState(code === 0 ? 'idle' : 'error')
      return
    }

    // Reaching here means the capture itself died — a camera unplugged, a
    // driver crash. Network trouble never gets this far.
    const delay = RECONNECT_BACKOFF_MS[Math.min(this.restartIndex, RECONNECT_BACKOFF_MS.length - 1)]
    this.restartIndex += 1
    this.setState('restarting')
    this.emit('log', `Video engine exited with code ${code}; restarting in ${delay}ms`)

    this.restartTimer = setTimeout(() => {
      this.restartTimer = null
      if (!this.stopping) this.spawnChild()
    }, delay)
  }

  /** Stop gracefully, giving FFmpeg time to finalise every output file. */
  async stop(): Promise<void> {
    this.stopping = true

    if (this.restartTimer) {
      clearTimeout(this.restartTimer)
      this.restartTimer = null
    }

    const child = this.child
    if (!child) {
      this.setState('idle')
      return
    }

    this.setState('stopping')

    await new Promise<void>((resolve) => {
      let settled = false
      const finish = () => {
        if (settled) return
        settled = true
        this.clearKillTimer()
        resolve()
      }

      child.once('close', finish)

      try {
        // "q" is FFmpeg's documented graceful quit. It flushes encoders and
        // writes container indexes before exiting.
        child.stdin?.write('q')
        child.stdin?.end()
      } catch {
        // stdin already gone; fall through to the kill timer.
      }

      this.killTimer = setTimeout(() => {
        // It did not go quietly. On Windows there is no SIGINT, so kill() maps
        // to TerminateProcess; the fragmented-MP4 and Matroska containers we
        // write are specifically chosen to survive this.
        try {
          child.kill()
        } catch {
          /* already gone */
        }
        setTimeout(finish, 2000)
      }, this.options.gracefulStopMs ?? 8000)
    })

    this.setState('idle')
  }

  private clearKillTimer(): void {
    if (this.killTimer) {
      clearTimeout(this.killTimer)
      this.killTimer = null
    }
  }
}

export declare interface PipelineSupervisor {
  on<E extends keyof SupervisorEvents>(event: E, listener: SupervisorEvents[E]): this
  emit<E extends keyof SupervisorEvents>(
    event: E,
    ...args: Parameters<SupervisorEvents[E]>
  ): boolean
}
