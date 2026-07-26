import { readFile, writeFile, mkdir, rename } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { defaultSettings } from '../../shared/constants.js'
import type { AppSettings } from '../../shared/types.js'

/**
 * Settings persistence.
 *
 * Two rules: a corrupt or partial file must never prevent the app from
 * starting, and a stream key must never be written anywhere it could be shared
 * by accident. Writes are atomic — a power cut during a save leaves the
 * previous settings intact rather than a truncated file.
 */
/** Codec applied to secret fields on their way to and from disk. */
export interface SecretsCodec {
  encrypt(value: string): string
  decrypt(value: string): string
}

const IDENTITY_CODEC: SecretsCodec = { encrypt: (v) => v, decrypt: (v) => v }

export class SettingsStore {
  private readonly path: string
  private readonly fallbackRecordDir: string
  private readonly secrets: SecretsCodec
  private cache: AppSettings | null = null

  constructor(userDataDir: string, recordDir: string, secrets: SecretsCodec = IDENTITY_CODEC) {
    this.path = join(userDataDir, 'settings.json')
    this.fallbackRecordDir = recordDir
    this.secrets = secrets
  }

  async load(): Promise<AppSettings> {
    const defaults = defaultSettings(this.fallbackRecordDir)

    try {
      const raw = await readFile(this.path, 'utf8')
      const parsed = JSON.parse(raw) as unknown
      const merged = mergeSettings(defaults, parsed)
      // The in-memory cache is always plaintext; only the file is encrypted.
      merged.stream.streamKey = this.secrets.decrypt(merged.stream.streamKey)
      this.cache = merged
    } catch {
      // Missing or unreadable: start clean rather than refusing to launch.
      this.cache = defaults
    }

    return this.cache
  }

  get(): AppSettings {
    return this.cache ?? defaultSettings(this.fallbackRecordDir)
  }

  async save(settings: AppSettings): Promise<void> {
    this.cache = settings
    await mkdir(dirname(this.path), { recursive: true })

    const onDisk: AppSettings = {
      ...settings,
      stream: { ...settings.stream, streamKey: this.secrets.encrypt(settings.stream.streamKey) },
    }

    const temp = `${this.path}.tmp`
    await writeFile(temp, JSON.stringify(onDisk, null, 2), { mode: 0o600 })
    await rename(temp, this.path)
  }

  async update(patch: Partial<AppSettings>): Promise<AppSettings> {
    const next = { ...this.get(), ...patch }
    await this.save(next)
    return next
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Deep-merge stored settings over the defaults.
 *
 * Anything missing, of the wrong type, or added by a newer version falls back
 * to the default for that field alone, so one bad value cannot discard an
 * entire configuration.
 */
export function mergeSettings(defaults: AppSettings, stored: unknown): AppSettings {
  if (!isRecord(stored)) return defaults

  const merge = <T>(base: T, incoming: unknown): T => {
    if (!isRecord(incoming) || !isRecord(base)) return base

    const result: Record<string, unknown> = { ...base }
    for (const [key, defaultValue] of Object.entries(base)) {
      const value = incoming[key]
      if (value === undefined) continue

      if (isRecord(defaultValue)) {
        result[key] = merge(defaultValue, value)
      } else if (typeof value === typeof defaultValue || defaultValue === null) {
        result[key] = value
      }
      // Type mismatch: keep the default.
    }
    return result as T
  }

  return merge(defaults, stored)
}

/** Strip secrets before anything leaves the machine (logs, diagnostics, telemetry). */
export function redactSettings(settings: AppSettings): AppSettings {
  return {
    ...settings,
    stream: {
      ...settings.stream,
      streamKey: settings.stream.streamKey ? '<redacted>' : '',
    },
  }
}
