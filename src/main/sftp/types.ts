export interface RemoteFileEntry {
  name: string
  isDirectory: boolean
  size: number
  modified: string
  permissions: string
  owner: string
  group: string
}

export type { ConnectionConfig } from '../schemas'

/** Where the sftp in use came from: the OpenSSH folder in Settings, or found automatically */
export type SftpSource = 'setting' | 'path' | 'install-folder'

export interface HostInfo {
  name: string
  hostname: string
  port: number
  user?: string
  identityFile?: string
  source: 'ssh-config' | 'known-hosts' | 'remembered'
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

export interface SftpCommand {
  command: string
  resolve: (output: string) => void
  reject: (error: Error) => void
  sentinel: string
}
