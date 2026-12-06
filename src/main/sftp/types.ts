export interface RemoteFileEntry {
  name: string
  isDirectory: boolean
  size: number
  modified: string
  permissions: string
  owner: string
  group: string
}

export type { ConnectionConfig, ConnectionRequest, HiddenHost } from '../schemas'

/**
 * A private key as the connection screen shows it: from `ssh-keygen -l` (the public part) and whether it needs a
 * passphrase. Never its contents.
 */
export interface KeyInfo {
  path: string
  /** The file name, e.g. id_ed25519 */
  name: string
  /** Empty (with bits 0 and no fingerprint) for an encrypted PEM or PKCS#8 key without a .pub: unreadable without the passphrase */
  type: string
  bits: number
  fingerprint: string
  comment: string
  /** yes: has a passphrase; no: none; unknown: this OpenSSH could not tell */
  passphrase: 'yes' | 'no' | 'unknown'
}

/** A key file sftp will offer, in order: the chosen one, then the Host block's IdentityFiles, or ssh's defaults. */
export interface OfferedKey {
  path: string
  name: string
  source: 'chosen' | 'config' | 'default'
  passphrase: 'yes' | 'no' | 'unknown'
}

export interface HostKeyInfo {
  /** The key ssh uses by default for this target: the first identity `ssh -G` reports that exists */
  resolved: KeyInfo | null
  /** The key files sftp will offer, in order, with the chosen key if any (from `ssh -G -i <key> ...`) */
  offered: OfferedKey[]
  /** Why there is no resolved key, or what else applies */
  resolvedNote: string | null
  /** Usable private keys in ~/.ssh, for the dropdown */
  keys: KeyInfo[]
  /** The key chosen for this target (saved in config.json and usable), or null for "default (ssh decides)" */
  chosen: string | null
  /** A key saved for this target that can no longer be used (every connect fails until it is changed); else null */
  savedKey: string | null
  /** Why savedKey cannot be used */
  savedKeyError: string | null
  /** Whether SFTP GUI can unlock a key with a passphrase itself (MSYS2/Cygwin OpenSSH: its own agent) */
  unlocksInApp: boolean
  /** The key files whose passphrase SFTP GUI will ask for at connect (once per launch), in order */
  willAsk: string[]
  /** Why none is asked for although an offered key has a passphrase; null otherwise */
  passphraseReason: string | null
  /**
   * No IdentitiesOnly (no chosen key, none in the Host block) and an ssh-agent reachable for this sign-in: ssh also
   * tries every key the agent holds, before the key files the agent does not hold
   */
  agentKeysTried: boolean
}

/** A passphrase window opened or closed, for the keys named (paths only, never anything typed). */
export interface PassphraseWindowState {
  open: boolean
  keys: string[]
}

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
