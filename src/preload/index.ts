import { contextBridge, ipcRenderer } from 'electron'
import type {
  ConnectionRequest,
  HostInfo,
  RemoteFileEntry,
  TransferProgress,
  SftpSource,
  HiddenHost,
  HostKeyInfo,
  PassphraseWindowState
} from '../main/sftp/types'
import type { LocalFileEntry } from '../main/local-fs'
import type { AppSettings } from '../main/schemas'

const api = {
  // Connection
  getHosts: (): Promise<HostInfo[]> => ipcRenderer.invoke('get-hosts'),
  getSftpInfo: (): Promise<{
    found: boolean
    path: string | null
    source: SftpSource | null
    error: string | null
  }> => ipcRenderer.invoke('get-sftp-info'),
  getRememberedUser: (host: string): Promise<string | undefined> =>
    ipcRenderer.invoke('get-remembered-user', host),
  hideHost: (host: HiddenHost): Promise<void> => ipcRenderer.invoke('hide-host', host),
  unhideHost: (host: HiddenHost): Promise<void> => ipcRenderer.invoke('unhide-host', host),
  getHiddenHosts: (): Promise<HiddenHost[]> => ipcRenderer.invoke('get-hidden-hosts'),
  getHostKeyInfo: (query: { host: string; port: number | null; username: string | null }): Promise<HostKeyInfo> =>
    ipcRenderer.invoke('get-host-key-info', query),
  setHostKey: (host: string, keyPath: string | null): Promise<void> => ipcRenderer.invoke('set-host-key', host, keyPath),
  connect: (config: ConnectionRequest): Promise<{ connected: boolean; cwd: string }> =>
    ipcRenderer.invoke('connect', config),
  respondHostKey: (accept: boolean): Promise<void> =>
    ipcRenderer.invoke('respond-host-key', accept),
  disconnect: (): Promise<void> => ipcRenderer.invoke('disconnect'),

  // Remote FS
  remoteLs: (path: string): Promise<RemoteFileEntry[] | null> => ipcRenderer.invoke('remote-ls', path),
  remotePwd: (): Promise<string> => ipcRenderer.invoke('remote-pwd'),
  remoteMkdir: (path: string): Promise<void> => ipcRenderer.invoke('remote-mkdir', path),
  remoteRm: (path: string): Promise<void> => ipcRenderer.invoke('remote-rm', path),
  remoteRmdir: (path: string): Promise<void> => ipcRenderer.invoke('remote-rmdir', path),
  remoteRename: (oldPath: string, newPath: string): Promise<void> =>
    ipcRenderer.invoke('remote-rename', oldPath, newPath),

  // Local FS
  localLs: (path: string): Promise<LocalFileEntry[]> => ipcRenderer.invoke('local-ls', path),
  localDrives: (): Promise<string[]> => ipcRenderer.invoke('local-drives'),
  localHome: (): Promise<string> => ipcRenderer.invoke('local-home'),
  localDelete: (path: string): Promise<void> => ipcRenderer.invoke('local-delete', path),

  // Transfers
  checkTransferConflicts: (direction: 'upload' | 'download', sourcePath: string, destDir: string, filename: string): Promise<string[]> =>
    ipcRenderer.invoke('check-transfer-conflicts', direction, sourcePath, destDir, filename),
  checkTransferConflictsBatch: (direction: 'upload' | 'download', items: Array<{ sourcePath: string; destDir: string; filename: string }>): Promise<Array<{ filename: string; conflicts: string[] }>> =>
    ipcRenderer.invoke('check-transfer-conflicts-batch', direction, items),
  transferDownload: (remotePath: string, localPath: string, filename: string, skipFiles?: string[]): Promise<string> =>
    ipcRenderer.invoke('transfer-download', remotePath, localPath, filename, skipFiles),
  transferUpload: (localPath: string, remotePath: string, filename: string, skipFiles?: string[]): Promise<string> =>
    ipcRenderer.invoke('transfer-upload', localPath, remotePath, filename, skipFiles),
  transferCancel: (id: string): Promise<void> => ipcRenderer.invoke('transfer-cancel', id),
  transferRetryFailed: (id: string): Promise<string | null> => ipcRenderer.invoke('transfer-retry-failed', id),
  transferList: (): Promise<TransferProgress[]> => ipcRenderer.invoke('transfer-list'),

  // Error Log
  saveErrorLog: (content: string): Promise<boolean> =>
    ipcRenderer.invoke('save-error-log', content),

  // Settings
  getSettings: (): Promise<AppSettings> => ipcRenderer.invoke('get-settings'),
  setSettings: (settings: AppSettings): Promise<AppSettings> => ipcRenderer.invoke('set-settings', settings),

  // Events from main
  onHostKeyPrompt: (cb: (prompt: string) => void) => {
    const handler = (_e: Electron.IpcRendererEvent, prompt: string) => cb(prompt)
    ipcRenderer.on('host-key-prompt', handler)
    return () => ipcRenderer.removeListener('host-key-prompt', handler)
  },
  onDisconnected: (cb: (code: number) => void) => {
    const handler = (_e: Electron.IpcRendererEvent, code: number) => cb(code)
    ipcRenderer.on('disconnected', handler)
    return () => ipcRenderer.removeListener('disconnected', handler)
  },
  onTransferUpdate: (cb: (data: TransferProgress) => void) => {
    const handler = (_e: Electron.IpcRendererEvent, data: TransferProgress) => cb(data)
    ipcRenderer.on('transfer-update', handler)
    return () => ipcRenderer.removeListener('transfer-update', handler)
  },
  onTransferSessionInfo: (cb: (info: { active: number; max: number }) => void) => {
    const handler = (_e: Electron.IpcRendererEvent, info: { active: number; max: number }) => cb(info)
    ipcRenderer.on('transfer-session-info', handler)
    return () => ipcRenderer.removeListener('transfer-session-info', handler)
  },
  // A passphrase window opened or closed (key paths and state only)
  onPassphraseWindow: (cb: (state: PassphraseWindowState) => void) => {
    const handler = (_e: Electron.IpcRendererEvent, state: PassphraseWindowState) => cb(state)
    ipcRenderer.on('passphrase-window', handler)
    return () => ipcRenderer.removeListener('passphrase-window', handler)
  },
  // Hidden hosts changed in main (a hidden machine was connected to, so its row is back)
  onHostsChanged: (cb: () => void) => {
    const handler = (): void => cb()
    ipcRenderer.on('hosts-changed', handler)
    return () => ipcRenderer.removeListener('hosts-changed', handler)
  }
}

export type ElectronAPI = typeof api

contextBridge.exposeInMainWorld('electronAPI', api)
