import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'
import { IPC, type VerticalLiveApi } from '../shared/ipc.js'

/**
 * The only bridge between the renderer and the system.
 *
 * Context isolation is on and the renderer has no Node access, so everything it
 * can do is enumerated here. Each subscription returns its own unsubscribe
 * function — React effects need that to avoid stacking listeners across
 * re-renders.
 */
function subscribe<T>(channel: string, handler: (payload: T) => void): () => void {
  const listener = (_event: IpcRendererEvent, payload: T) => handler(payload)
  ipcRenderer.on(channel, listener)
  return () => {
    ipcRenderer.removeListener(channel, listener)
  }
}

const api: VerticalLiveApi = {
  getSettings: () => ipcRenderer.invoke(IPC.getSettings),
  updateSettings: (patch) => ipcRenderer.invoke(IPC.updateSettings, patch),
  listDevices: (refresh) => ipcRenderer.invoke(IPC.listDevices, refresh),
  listFormats: (deviceId) => ipcRenderer.invoke(IPC.listFormats, deviceId),
  startSession: (request) => ipcRenderer.invoke(IPC.startSession, request),
  stopSession: () => ipcRenderer.invoke(IPC.stopSession),
  getStatus: () => ipcRenderer.invoke(IPC.getStatus),
  getLicense: () => ipcRenderer.invoke(IPC.getLicense),
  activateLicense: (key) => ipcRenderer.invoke(IPC.activateLicense, key),
  getFingerprint: () => ipcRenderer.invoke(IPC.getFingerprint),
  chooseRecordDirectory: () => ipcRenderer.invoke(IPC.chooseRecordDir),
  openRecordDirectory: () => ipcRenderer.invoke(IPC.openRecordDir),
  exportDiagnostics: () => ipcRenderer.invoke(IPC.exportDiagnostics),
  getEnvironment: () => ipcRenderer.invoke(IPC.getEnvironment),

  onStatus: (handler) => subscribe(IPC.onStatus, handler),
  onLevels: (handler) => subscribe(IPC.onLevels, handler),
  onDevices: (handler) => subscribe(IPC.onDevices, handler),
  onLog: (handler) => subscribe(IPC.onLog, handler),
  onPreview: (handler) =>
    subscribe<Uint8Array>(IPC.onPreview, (bytes) => {
      // Electron delivers Buffers as Uint8Array. Hand the renderer a plain
      // ArrayBuffer so it can build a Blob without another copy.
      const copy = new Uint8Array(bytes)
      handler(copy.buffer)
    }),
}

contextBridge.exposeInMainWorld('verticalLive', api)
