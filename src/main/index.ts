import { app, BrowserWindow, ipcMain, dialog, shell } from 'electron'
import { join } from 'node:path'
import { readFile, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'

import { IPC, type EnvironmentInfo, type StartSessionRequest } from '../shared/ipc.js'
import { SettingsStore, redactSettings } from './settings/store.js'
import { encryptSecret, decryptSecret } from './settings/secrets.js'
import { SessionManager } from './session.js'
import { enumerateDevices, enumerateFormats, reconcileSelection, defaultFormatFor } from './devices/index.js'
import { locateFfmpeg, probeFfmpeg, type FfmpegInfo } from './ffmpeg/locate.js'
import { selectEncoder } from './pipeline/encoders.js'
import { verifyLicense } from './licensing/license.js'
import { evaluateTrial, type TrialRecord } from './licensing/trial.js'
import { machineFingerprint } from './licensing/fingerprint.js'
import { LICENSE_PUBLIC_KEY_PEM, hasLicensingConfigured } from './licensing/public-key.js'
import type { AppSettings, CaptureDevice, LicenseStatus, Platform } from '../shared/types.js'

const isDev = !app.isPackaged

// --smoke works on every platform; the VL_SMOKE env form fails on Windows cmd.
const smokeRequested = Boolean(process.env.VL_SMOKE) || process.argv.includes('--smoke')

if (process.env.VL_DEBUG) console.error('[boot] module loaded')

let window: BrowserWindow | null = null
let settings: SettingsStore
let session: SessionManager
let ffmpeg: FfmpegInfo
let devices: CaptureDevice[] = []

const platform = process.platform as Platform

function licenseFilePath(): string {
  return join(app.getPath('userData'), 'license.key')
}
function trialFilePath(): string {
  return join(app.getPath('userData'), 'trial.json')
}

async function currentLicense(): Promise<LicenseStatus> {
  // No signing key configured means this is an unreleased build. Run fully
  // unlocked rather than pretending to be licensed software.
  if (!hasLicensingConfigured()) {
    return {
      valid: true,
      tier: 'studio',
      expiresAt: null,
      trialDaysLeft: null,
      licensedTo: 'Development build',
      reason: null,
    }
  }

  try {
    const key = await readFile(licenseFilePath(), 'utf8')
    const status = verifyLicense(key, {
      publicKeyPem: LICENSE_PUBLIC_KEY_PEM,
      fingerprint: machineFingerprint(),
    })
    if (status.valid) return status
  } catch {
    // No licence file: fall through to the trial.
  }

  let record: TrialRecord | null = null
  try {
    record = JSON.parse(await readFile(trialFilePath(), 'utf8')) as TrialRecord
  } catch {
    record = null
  }

  const evaluation = evaluateTrial(record)
  try {
    await writeFile(trialFilePath(), JSON.stringify(evaluation.record), { mode: 0o600 })
  } catch {
    // Read-only profile; the trial still works for this run.
  }
  return evaluation.status
}

async function refreshDevices(): Promise<CaptureDevice[]> {
  devices = await enumerateDevices(ffmpeg.path, platform)
  window?.webContents.send(IPC.onDevices, devices)
  return devices
}

/**
 * Fill in any source setting the user has not chosen yet.
 *
 * Auto-selection runs on first launch and whenever a saved device has
 * disappeared, so the app is usable without visiting a settings screen.
 */
async function ensureSourceSelection(current: AppSettings): Promise<AppSettings> {
  const video = reconcileSelection(current.source.videoDeviceId, devices, 'video')
  const audio = reconcileSelection(current.source.audioDeviceId, devices, 'audio')

  const videoId = video?.altName ?? video?.id ?? null
  const audioId = audio?.altName ?? audio?.id ?? null

  let captureFormat = current.source.captureFormat
  const deviceChanged = videoId !== current.source.videoDeviceId
  if (video && (deviceChanged || !captureFormat)) {
    const formats = await enumerateFormats(ffmpeg.path, video, platform)
    captureFormat = defaultFormatFor(formats, 30)
  }

  if (
    videoId === current.source.videoDeviceId &&
    audioId === current.source.audioDeviceId &&
    captureFormat === current.source.captureFormat
  ) {
    return current
  }

  return settings.update({
    source: { videoDeviceId: videoId, audioDeviceId: audioId, captureFormat },
  })
}

function createWindow(): void {
  window = new BrowserWindow({
    width: 1180,
    height: 820,
    minWidth: 940,
    minHeight: 680,
    backgroundColor: '#0d1117',
    show: false,
    autoHideMenuBar: true,
    title: 'Vertical Live',
    webPreferences: {
      preload: join(__dirname, '../preload/index.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      // Sandboxed: the preload only needs contextBridge and ipcRenderer,
      // both available inside the Chromium sandbox.
      sandbox: true,
    },
  })

  window.once('ready-to-show', () => window?.show())

  window.on('close', (event) => {
    // Closing mid-broadcast is almost always a misclick, and losing a
    // recording to one is unforgivable.
    if (session?.isRunning()) {
      event.preventDefault()
      const choice = dialog.showMessageBoxSync(window!, {
        type: 'warning',
        buttons: ['Keep going', 'Stop and quit'],
        defaultId: 0,
        cancelId: 0,
        title: 'A session is still running',
        message: 'You are still live or recording.',
        detail: 'Quitting now will end the broadcast and close the recording file.',
      })
      if (choice === 1) {
        void session.stop().then(() => {
          window?.destroy()
        })
      }
    }
  })

  window.on('closed', () => {
    window = null
  })

  if (isDev && process.env.ELECTRON_RENDERER_URL) {
    void window.loadURL(process.env.ELECTRON_RENDERER_URL)
  } else {
    void window.loadFile(join(__dirname, '../renderer/index.html'))
  }
}

function registerIpc(): void {
  ipcMain.handle(IPC.getSettings, () => settings.get())

  ipcMain.handle(IPC.updateSettings, async (_event, patch: Partial<AppSettings>) =>
    settings.update(patch),
  )

  ipcMain.handle(IPC.listDevices, async (_event, refresh?: boolean) => {
    if (refresh || devices.length === 0) await refreshDevices()
    return devices
  })

  ipcMain.handle(IPC.listFormats, async (_event, deviceId: string) => {
    const device = devices.find((d) => d.id === deviceId || d.altName === deviceId)
    if (!device) return []
    return enumerateFormats(ffmpeg.path, device, platform)
  })

  ipcMain.handle(IPC.startSession, async (_event, request: StartSessionRequest) => {
    const license = await currentLicense()
    if (!license.valid) {
      return { ok: false, error: license.reason ?? 'This copy is not licensed' }
    }
    if (devices.length === 0) await refreshDevices()
    return session.start(request.mode, settings.get(), devices)
  })

  ipcMain.handle(IPC.stopSession, async () => session.stop())
  ipcMain.handle(IPC.getStatus, () => session.getStatus())
  ipcMain.handle(IPC.getLicense, () => currentLicense())
  ipcMain.handle(IPC.getFingerprint, () => machineFingerprint())

  ipcMain.handle(IPC.activateLicense, async (_event, key: string) => {
    const status = verifyLicense(key, {
      publicKeyPem: LICENSE_PUBLIC_KEY_PEM,
      fingerprint: machineFingerprint(),
    })
    if (status.valid) {
      await writeFile(licenseFilePath(), key.trim(), { mode: 0o600 })
    }
    return status
  })

  ipcMain.handle(IPC.chooseRecordDir, async () => {
    if (!window) return null
    const result = await dialog.showOpenDialog(window, {
      title: 'Where should recordings go?',
      properties: ['openDirectory', 'createDirectory'],
      defaultPath: settings.get().record.directory,
    })
    return result.canceled ? null : result.filePaths[0]
  })

  ipcMain.handle(IPC.openRecordDir, async () => {
    await shell.openPath(settings.get().record.directory)
  })

  ipcMain.handle(IPC.exportDiagnostics, async () => {
    if (!window) return null
    const result = await dialog.showSaveDialog(window, {
      title: 'Save diagnostics',
      defaultPath: join(safePath('desktop', app.getPath('home')), `vertical-live-diagnostics-${Date.now()}.txt`),
      filters: [{ name: 'Text', extensions: ['txt'] }],
    })
    if (result.canceled || !result.filePath) return null

    // Settings are redacted: a diagnostics file gets emailed to support and
    // must never carry a stream key.
    const body = [
      `Vertical Live ${app.getVersion()}`,
      `Platform: ${process.platform} ${process.arch}`,
      `Electron: ${process.versions.electron}`,
      `FFmpeg: ${ffmpeg.version}${ffmpeg.gpl ? ' (GPL build)' : ''}`,
      `Machine: ${machineFingerprint()}`,
      '',
      '--- Devices ---',
      ...devices.map((d) => `${d.kind}: ${d.label}`),
      '',
      '--- Settings ---',
      JSON.stringify(redactSettings(settings.get()), null, 2),
      '',
      '--- Status ---',
      JSON.stringify(session.getStatus(), null, 2),
      '',
      '--- Recent engine log ---',
      ...session.getRecentLog(),
    ].join('\n')

    await writeFile(result.filePath, body, 'utf8')
    return result.filePath
  })

  ipcMain.handle(IPC.getEnvironment, (): EnvironmentInfo => {
    const encoder = selectEncoder(settings.get().encoder, ffmpeg.encoders, platform, {
      allowRestricted: isDev || ffmpeg.gpl,
    })
    return {
      appVersion: app.getVersion(),
      platform,
      ffmpegVersion: ffmpeg.version,
      encoderLabel: encoder?.label ?? null,
      hardwareEncoding: encoder?.hardware ?? false,
      gplBuild: ffmpeg.gpl,
    }
  })
}

/**
 * `app.getPath` throws for well-known folders that the OS has not defined —
 * a Linux account with no XDG user-dirs, or a locked-down Windows profile.
 * Left unhandled it rejects bootstrap and the app hangs with no window and no
 * message, which is the worst possible first-run experience.
 */
function safePath(name: Parameters<typeof app.getPath>[0], fallback: string): string {
  try {
    return app.getPath(name)
  } catch {
    return fallback
  }
}

/** Startup tracing, enabled with VL_DEBUG=1. Startup hangs are otherwise invisible. */
function trace(step: string): void {
  if (process.env.VL_DEBUG) console.error(`[boot] ${step}`)
}

async function bootstrap(): Promise<void> {
  trace('start')
  const userData = app.getPath('userData')
  settings = new SettingsStore(userData, safePath('videos', join(app.getPath('home'), 'Videos')), {
    encrypt: encryptSecret,
    decrypt: decryptSecret,
  })
  await settings.load()

  trace('settings loaded')
  const resources = app.isPackaged ? process.resourcesPath : join(app.getAppPath(), 'resources')
  const ffmpegPath = locateFfmpeg(existsSync(resources) ? resources : undefined)
  trace(`ffmpeg at ${ffmpegPath}`)
  ffmpeg = await probeFfmpeg(ffmpegPath)
  trace(`ffmpeg probed: ${ffmpeg.version}`)

  const rnnoiseModel = join(resources, 'rnnoise', 'speech.rnnn')

  session = new SessionManager({
    ffmpeg,
    platform,
    rnnoiseModelPath: existsSync(rnnoiseModel) ? rnnoiseModel : undefined,
    // Restricted (GPL) encoders are allowed in dev, and also when the FFmpeg
    // binary itself is a GPL build — that already marks this as an evaluation
    // build that must never be sold (the smoke test's gplBuild flag is the
    // release gate), and refusing x264 there would only strand machines
    // without a working hardware encoder.
    allowRestrictedEncoders: isDev || ffmpeg.gpl,
  })

  session.on('status', (status) => window?.webContents.send(IPC.onStatus, status))
  session.on('levels', (levels) => window?.webContents.send(IPC.onLevels, levels))
  session.on('log', (line) => window?.webContents.send(IPC.onLog, line))
  session.on('preview', (jpeg: Buffer) => {
    // Send the raw bytes; the renderer turns them into a Blob without copying
    // through a base64 string.
    window?.webContents.send(IPC.onPreview, jpeg)
  })

  registerIpc()
  trace('ipc registered')
  createWindow()
  trace('window created')

  await refreshDevices()
  trace(`devices: ${devices.length}`)
  await ensureSourceSelection(settings.get())
  trace('sources selected')

  if (smokeRequested) await runSmokeTest()
}

/**
 * Headless self-check used by CI and by `npm run smoke`.
 *
 * Boots the real app, waits for the renderer to settle, writes a screenshot and
 * prints a machine-readable summary. It is the only way to catch a renderer
 * that compiles but throws on mount.
 */
async function runSmokeTest(): Promise<void> {
  const target = process.env.VL_SMOKE_OUT ?? join(safePath('temp', '.'), 'vertical-live-smoke.png')
  const failures: string[] = []

  try {
    if (!window) throw new Error('no window was created')

    // Poll rather than sleep a fixed time: React mounts asynchronously after
    // the settings IPC round-trip, and a loaded machine made a fixed wait
    // flake. The panels appearing is the signal that the app truly settled.
    const deadline = Date.now() + 20_000
    let probe: Record<string, unknown> = {}
    for (;;) {
      probe = (await window.webContents.executeJavaScript(`(() => ({
        title: document.title,
        rootChildren: document.getElementById('root')?.childElementCount ?? 0,
        panels: document.querySelectorAll('.panel').length,
        transport: document.querySelectorAll('.go-button').length,
        bridge: typeof window.verticalLive === 'object',
        bodyText: (document.body.innerText || '').slice(0, 400),
      }))()`)) as Record<string, unknown>
      if ((probe.panels as number) >= 4 || Date.now() > deadline) break
      await new Promise((resolve) => setTimeout(resolve, 250))
    }

    if (probe.rootChildren === 0) failures.push('renderer mounted nothing')
    if (probe.bridge !== true) failures.push('preload bridge missing')
    if ((probe.panels as number) < 4) failures.push(`expected the control panels, saw ${probe.panels}`)
    if ((probe.transport as number) < 1) failures.push('go-live button missing')

    const image = await window.webContents.capturePage()
    await writeFile(target, image.toPNG())

    console.log(
      JSON.stringify(
        {
          ok: failures.length === 0,
          screenshot: target,
          ffmpeg: ffmpeg.version,
          gplBuild: ffmpeg.gpl,
          devices: devices.length,
          probe,
          failures,
        },
        null,
        2,
      ),
    )
  } catch (error) {
    console.log(JSON.stringify({ ok: false, failures: [String(error)] }, null, 2))
    app.exit(1)
    return
  }

  app.exit(failures.length === 0 ? 0 : 1)
}

// One instance only: two copies fighting over the same camera is a confusing
// failure that looks like a broken app.
if (process.env.VL_DEBUG) console.error('[boot] requesting single instance lock')

if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('second-instance', () => {
    if (window) {
      if (window.isMinimized()) window.restore()
      window.focus()
    }
  })

  void app.whenReady().then(async () => {
    try {
      await bootstrap()
    } catch (error) {
      // Without this the promise rejects unobserved and the app sits there
      // with no window, no error, and nothing to report.
      const message = error instanceof Error ? error.stack ?? error.message : String(error)
      console.error('Vertical Live failed to start:', message)
      if (smokeRequested) {
        console.log(JSON.stringify({ ok: false, failures: [message] }, null, 2))
        app.exit(1)
        return
      }
      dialog.showErrorBox('Vertical Live could not start', message)
      app.exit(1)
    }
  })

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit()
  })

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })

  app.on('before-quit', async () => {
    await session?.stop()
  })
}
