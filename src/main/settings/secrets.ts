import { safeStorage } from 'electron'

/**
 * At-rest encryption for secrets inside settings.json.
 *
 * A stream key is a credential: anyone holding it can broadcast as the user.
 * File mode 0600 protects against other accounts, but not against the file
 * being copied, synced or pasted into a support ticket. safeStorage wraps the
 * OS keychain (DPAPI on Windows, Keychain on macOS, libsecret on Linux), so
 * the stored value only decrypts for this OS user on this machine.
 *
 * Values are prefixed so plaintext from older versions keeps loading, and so
 * a machine without a keyring (headless Linux) degrades to plaintext instead
 * of losing the key.
 */
const PREFIX = 'enc.v1.'

export function encryptSecret(value: string): string {
  if (!value || value.startsWith(PREFIX)) return value
  try {
    if (!safeStorage.isEncryptionAvailable()) return value
    return PREFIX + safeStorage.encryptString(value).toString('base64')
  } catch {
    return value
  }
}

export function decryptSecret(value: string): string {
  if (!value.startsWith(PREFIX)) return value
  try {
    return safeStorage.decryptString(Buffer.from(value.slice(PREFIX.length), 'base64'))
  } catch {
    // Settings file copied from another machine or user profile: the key is
    // unrecoverable by design. Treat it as absent so the UI asks for it again,
    // rather than sending garbage to the ingest server.
    return ''
  }
}
