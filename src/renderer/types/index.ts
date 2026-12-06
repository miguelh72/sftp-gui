export interface RemoteFileEntry {
  name: string
  isDirectory: boolean
  size: number
  modified: string
  permissions: string
  owner: string
  group: string
}

export interface LocalFileEntry {
  name: string
  isDirectory: boolean
  size: number
  modified: string
  path: string
}

export interface HostInfo {
  name: string
  hostname: string
  port: number
  user?: string
  identityFile?: string
  source: 'ssh-config' | 'known-hosts' | 'remembered'
}

export interface ConnectionConfig {
  host: string
  port: number
  username: string
}

export interface FailedFile {
  name: string
  error: string
  sourcePath: string
  destPath: string
}

export interface TransferProgress {
  id: string
  filename: string
  currentFile?: string
  direction: 'upload' | 'download'
  percent: number
  transferred: number
  total: number
  speed: string
  eta: string
  status: 'queued' | 'active' | 'completed' | 'failed' | 'cancelled'
  error?: string
  isFolder?: boolean
  sourcePath?: string
  failedFiles?: FailedFile[]
}

export interface SftpInfo {
  found: boolean
  path: string | null
  /** setting: the OpenSSH folder chosen in Settings; path / install-folder: found automatically */
  source: 'setting' | 'path' | 'install-folder' | null
  /** Why no sftp can be used, e.g. an OpenSSH folder in Settings without sftp.exe */
  error: string | null
}

export interface AppSettings {
  maxConcurrentTransfers: number
  cancelCleanup: 'remove-partial' | 'remove-all'
  /** null = automatic */
  opensshDir: string | null
}
