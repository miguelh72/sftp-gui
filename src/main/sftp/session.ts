import { EventEmitter } from 'events'
import { v4 as uuidv4 } from 'uuid'
import * as pty from 'node-pty'
import stripAnsi from 'strip-ansi'
import { dirname } from 'path'
import { authEnv } from './agent'
import { runsOwnAgent } from './binary-finder'
import { sshOptions } from './ssh-tools'
import { HOST_RE } from '../schemas'
import {
  detectHostKeyPrompt,
  detectAuthPrompt,
  detectSftpPrompt,
  detectConnectionError,
  detectDisconnection,
  parseLsOutput,
  parseTransferProgress
} from './output-parser'
import type { ConnectionConfig, RemoteFileEntry, SftpCommand, TransferProgress } from './types'

// In a pty, Enter sends \r on Windows (conpty) and \n on Unix
const EOL = process.platform === 'win32' ? '\r' : '\n'

/**
 * English, unlocalised output for parsing. An MSYS2/Cygwin sftp (Git for Windows') needs `C.UTF-8`: in plain `C` it
 * drops the UTF-8 bytes 0x80-0x9F of typed commands and escapes them in listings, so a name such as `Ünïcödé.txt`
 * cannot be uploaded, downloaded or deleted. Win32-OpenSSH keeps `C`.
 */
function sftpLocale(sftpPath: string): Record<string, string> {
  const locale = runsOwnAgent(dirname(sftpPath)) ? 'C.UTF-8' : 'C'
  return { LC_ALL: locale, LANG: locale }
}

/** What sftp's password or passphrase prompt means, which SFTP GUI never answers. */
function authPromptError(output: string, note: string | undefined): string {
  // note: what SFTP GUI did about keys with a passphrase, and why (from authEnv; none with Win32-OpenSSH)
  const why = note ? ` ${note.charAt(0).toUpperCase()}${note.slice(1)}.` : ''
  const key = /passphrase for key '([^']*)'/i.exec(output)
  if (key || /passphrase/i.test(output)) {
    const advice = note
      ? ''
      : ' With Win32-OpenSSH, load the key into the Windows ssh-agent service (ssh-add); with Git for Windows, MSYS2 or Cygwin OpenSSH (Settings, OpenSSH folder), SFTP GUI asks for it once in a window of its own.'
    return `sftp asked for the passphrase of ${key ? key[1] : 'a key'}, which SFTP GUI never types.${why}${advice}`
  }
  return `The server asked for a password: none of your SSH keys was accepted. SFTP GUI signs in with SSH keys only.${why}`
}

export class SftpSession extends EventEmitter {
  private ptyProcess: pty.IPty | null = null
  private buffer = ''
  private commandQueue: SftpCommand[] = []
  private currentCommand: SftpCommand | null = null
  private connected = false
  private connecting = false
  private binaryPath: string
  private lastConfig: ConnectionConfig | null = null
  private ptyGeneration = 0
  private connectAttempt = 0
  private dataDisposable: { dispose(): void } | null = null

  /** @param sftpPath the sftp to run (from `locateSftp`); a transfer session uses its browsing session's */
  constructor(sftpPath: string) {
    super()
    this.binaryPath = sftpPath
  }

  get isConnected(): boolean {
    return this.connected
  }

  get sftpPath(): string {
    return this.binaryPath
  }

  // No leading '-', no whitespace or shell metacharacters (schemas.ts HOST_RE)
  private static readonly SAFE_HOST = HOST_RE
  // No leading '-': sftp would read `-x@host` as an option
  private static readonly SAFE_USER = /^[a-zA-Z0-9._][a-zA-Z0-9._\-]*$/

  async connect(config: ConnectionConfig): Promise<void> {
    if (this.connected || this.connecting) {
      throw new Error('Already connected or connecting')
    }

    // Validate host and username to prevent argument injection
    if (!SftpSession.SAFE_HOST.test(config.host)) {
      throw new Error('Invalid hostname: contains disallowed characters')
    }
    if (!SftpSession.SAFE_USER.test(config.username)) {
      throw new Error('Invalid username: contains disallowed characters')
    }
    if (config.port !== null && (config.port < 1 || config.port > 65535)) {
      throw new Error('Invalid port number')
    }

    this.connecting = true
    this.buffer = ''
    this.lastConfig = config
    const attempt = ++this.connectAttempt

    // Designed never to fail (when a key cannot be unlocked, sftp still tries and auth.note says why if it asks for a
    // passphrase); should it throw anyway, this attempt must not leave the session stuck as connecting
    let auth: Awaited<ReturnType<typeof authEnv>>
    try {
      auth = await authEnv(this.binaryPath, config)
    } catch (err) {
      if (attempt === this.connectAttempt) this.connecting = false
      throw err
    }
    // Killed, aborted or reconnected while the passphrase window was open: this attempt must not start sftp
    if (attempt !== this.connectAttempt) throw new Error('Connection cancelled')

    // config.host may be a ~/.ssh/config alias: ssh then applies that Host block (HostName, IdentityFile, ...).
    // A port is passed only when the user set one; otherwise the config's Port (or 22) applies.
    const args: string[] = []
    if (config.port !== null) {
      args.push('-P', String(config.port))
    }
    // RemoteCommand=none / RequestTTY=no (a Host block's RemoteCommand would stop the sftp subsystem), and a key
    // chosen on the connection screen, offered first in every session (the block's IdentityFiles follow it)
    args.push(...sshOptions(config.identityFile))
    args.push(`${config.username}@${config.host}`)

    return new Promise<void>((resolve, reject) => {
      try {
        this.ptyProcess = pty.spawn(this.binaryPath, args, {
          name: 'xterm',
          cols: 500,
          rows: 30,
          env: {
            ...process.env,
            ...auth.env,
            ...sftpLocale(this.binaryPath)
          } as Record<string, string>
        })
      } catch (err) {
        this.connecting = false
        reject(new Error(`Failed to spawn sftp: ${err}`))
        return
      }

      // Store the disposable so we can remove this listener once connected
      let settled = false
      let connectTimeout = setTimeout(() => {
        settled = true
        this.connecting = false
        this.kill()
        reject(new Error('Connection timed out'))
      }, 30000)

      const connectDisposable = this.ptyProcess.onData((data: string): void => {
        const clean = stripAnsi(data)
        this.buffer += clean

        // Check for host key prompt
        const hostKeyPrompt = detectHostKeyPrompt(this.buffer)
        if (hostKeyPrompt) {
          this.emit('host-key-prompt', hostKeyPrompt)
          return
        }

        // Check for auth prompt (unsupported)
        if (detectAuthPrompt(this.buffer)) {
          if (settled) return
          settled = true
          clearTimeout(connectTimeout)
          this.connecting = false
          this.kill()
          reject(new Error(authPromptError(this.buffer, auth.note)))
          return
        }

        // Check for connection errors
        const error = detectConnectionError(this.buffer)
        if (error) {
          if (settled) return
          settled = true
          clearTimeout(connectTimeout)
          this.connecting = false
          this.kill()
          reject(new Error(error))
          return
        }

        // Check for sftp prompt (connected!)
        if (detectSftpPrompt(this.buffer)) {
          if (settled) return
          settled = true
          clearTimeout(connectTimeout)
          this.connecting = false
          this.connected = true
          this.buffer = ''

          // Dispose the connection listener BEFORE registering handleData
          connectDisposable.dispose()

          this.emit('connected')
          resolve()

          // Set up ongoing data handling (now the only listener)
          this.dataDisposable = this.ptyProcess!.onData(this.handleData.bind(this))
          return
        }
      })

      const generation = this.ptyGeneration
      this.ptyProcess.onExit(({ exitCode }) => {
        clearTimeout(connectTimeout)

        // sftp ended before reaching its prompt with output none of the checks above recognised (or was killed):
        // settle the connect, so no caller waits forever
        if (!settled) {
          settled = true
          if (generation === this.ptyGeneration) this.connecting = false
          const lastLine = this.buffer.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).pop()
          reject(new Error(`sftp ended before connecting${lastLine ? `: ${lastLine}` : ` (exit code ${exitCode})`}`))
        }

        // If abort() incremented the generation, this is a stale PTY — skip cleanup
        if (generation !== this.ptyGeneration) return

        this.connected = false
        this.connecting = false
        this.ptyProcess = null

        // Reject pending commands
        if (this.currentCommand) {
          this.currentCommand.reject(new Error('Connection closed'))
          this.currentCommand = null
        }
        for (const cmd of this.commandQueue) {
          cmd.reject(new Error('Connection closed'))
        }
        this.commandQueue = []

        this.emit('disconnected', exitCode)
      })
    })
  }

  respondToHostKey(accept: boolean): void {
    if (!this.ptyProcess) return
    this.ptyProcess.write(accept ? `yes${EOL}` : `no${EOL}`)
    if (!accept) {
      this.kill()
    }
    this.buffer = ''
  }

  private handleData(data: string): void {
    const clean = stripAnsi(data)

    // Check for transfer progress lines.
    // sftp overwrites progress with \r. On Unix this is \r without \n.
    // On Windows conpty, \r may be followed by \n or arrive in mixed chunks.
    // Try to parse each \r-delimited segment as a progress line.
    if (clean.includes('\r')) {
      const segments = clean.split('\r')
      let allProgress = true
      let anyProgress = false
      for (const seg of segments) {
        const trimmed = seg.replace(/\n/g, '').trim()
        if (!trimmed) continue
        const progress = parseTransferProgress(trimmed)
        if (progress) {
          this.emit('transfer-progress', progress)
          anyProgress = true
        } else {
          allProgress = false
        }
      }
      // If entire chunk was progress lines, don't buffer it
      if (allProgress && anyProgress) return
    }

    // Normalize \r\n to \n (conpty on Windows produces \r\n)
    this.buffer += clean.replace(/\r\n/g, '\n').replace(/\r/g, '')

    // Check if current command's sentinel appeared in the command output.
    // The sentinel appears twice in the buffer:
    //   1. Input echo: "!echo __DONE_xxx__" (part of the command we typed)
    //   2. Command output: "__DONE_xxx__" (the actual echo result)
    // We find the output occurrence: sentinel preceded by \n (start of line).
    if (this.currentCommand) {
      const sentinel = this.currentCommand.sentinel
      const outputMarker = '\n' + sentinel
      const markerIdx = this.buffer.indexOf(outputMarker)
      if (markerIdx !== -1) {
        const output = this.buffer.substring(0, markerIdx)
        this.buffer = this.buffer.substring(markerIdx + 1 + sentinel.length)

        const cleanOutput = this.cleanCommandOutput(output, this.currentCommand.command)
        this.currentCommand.resolve(cleanOutput)
        this.currentCommand = null
        this.processQueue()
      }
    }

    // Check for disconnection (only real connection loss, not command errors)
    if (detectDisconnection(clean)) {
      this.connected = false
      this.emit('disconnected', -1)
    }
  }

  private cleanCommandOutput(output: string, command: string): string {
    const lines = output.split('\n')
    const cleaned: string[] = []

    for (const line of lines) {
      // Strip any stray \r from conpty
      const trimmed = line.replace(/\r/g, '').trim()
      // Strip leading sftp prompt for comparison
      const stripped = trimmed.replace(/^(sftp>\s*)+/, '')
      // Skip any line containing a sentinel echo command
      if (/!echo .*__DONE_/.test(trimmed)) continue
      // Skip command echo (with or without sftp prompt prefix)
      if (stripped === command) continue
      // Skip bare sftp prompt lines
      if (stripped === '') continue
      cleaned.push(trimmed)
    }

    return cleaned.join('\n').trim()
  }

  async execute(command: string): Promise<string> {
    if (!this.connected || !this.ptyProcess) {
      throw new Error('Not connected')
    }

    return new Promise<string>((resolve, reject) => {
      const sentinel = `__DONE_${uuidv4()}__`
      this.commandQueue.push({ command, resolve, reject, sentinel })
      this.processQueue()
    })
  }

  private processQueue(): void {
    if (this.currentCommand || this.commandQueue.length === 0) return
    if (!this.ptyProcess) return

    this.currentCommand = this.commandQueue.shift()!
    this.buffer = ''

    // Send command then sentinel — use EOL (\r on Windows, \n on Unix)
    this.ptyProcess.write(`${this.currentCommand.command}${EOL}`)
    this.ptyProcess.write(`!echo ${this.currentCommand.sentinel}${EOL}`)
  }

  async listDirectory(remotePath: string): Promise<RemoteFileEntry[]> {
    const output = await this.execute(`ls -la ${this.escapePath(remotePath)}`)
    return parseLsOutput(output, remotePath)
  }

  async listDirectoryRecursive(remotePath: string, prefix: string): Promise<string[]> {
    const entries = await this.listDirectory(remotePath)
    const results: string[] = []
    for (const entry of entries) {
      const childPath = remotePath.endsWith('/')
        ? remotePath + entry.name
        : remotePath + '/' + entry.name
      const relativePath = prefix ? prefix + '/' + entry.name : entry.name
      if (entry.isDirectory) {
        results.push(...await this.listDirectoryRecursive(childPath, relativePath))
      } else {
        results.push(relativePath)
      }
    }
    return results
  }

  async totalSize(remotePath: string): Promise<number> {
    const entries = await this.listDirectory(remotePath)
    let total = 0
    for (const entry of entries) {
      const childPath = remotePath.endsWith('/')
        ? remotePath + entry.name
        : remotePath + '/' + entry.name
      if (entry.isDirectory) {
        total += await this.totalSize(childPath)
      } else {
        total += entry.size
      }
    }
    return total
  }

  async pwd(): Promise<string> {
    const output = await this.execute('pwd')
    return output.trim().replace(/^Remote working directory:\s*/, '')
  }

  async cd(remotePath: string): Promise<void> {
    await this.execute(`cd ${this.escapePath(remotePath)}`)
  }

  async mkdir(remotePath: string): Promise<void> {
    await this.execute(`mkdir ${this.escapePath(remotePath)}`)
  }

  private checkSftpError(output: string): void {
    if (!output) return
    // sftp errors: known prefixes at start of line, or trailing ": Failure" / ": Permission denied"
    if (/^(Couldn't|Cannot|Permission denied|Failure|No such|remote \w+:|File "[^"]*" not found)/im.test(output)) {
      throw new Error(output)
    }
    if (/:\s*(Failure|Permission denied|No such file or directory)\s*$/m.test(output)) {
      throw new Error(output)
    }
  }

  async rm(remotePath: string): Promise<void> {
    const output = await this.execute(`rm ${this.escapePath(remotePath)}`)
    this.checkSftpError(output)
  }

  async rmdir(remotePath: string): Promise<void> {
    // sftp has no recursive delete — manually recurse
    const entries = await this.listDirectory(remotePath)
    for (const entry of entries) {
      const childPath = remotePath.endsWith('/')
        ? remotePath + entry.name
        : remotePath + '/' + entry.name
      if (entry.isDirectory) {
        await this.rmdir(childPath)
      } else {
        await this.rm(childPath)
      }
    }
    const output = await this.execute(`rmdir ${this.escapePath(remotePath)}`)
    this.checkSftpError(output)
  }

  async rename(oldPath: string, newPath: string): Promise<void> {
    const output = await this.execute(`rename ${this.escapePath(oldPath)} ${this.escapePath(newPath)}`)
    this.checkSftpError(output)
  }

  async download(remotePath: string, localPath: string): Promise<void> {
    const output = await this.execute(`get -r ${this.escapePath(remotePath)} ${this.escapeLocalPath(localPath)}`)
    this.checkSftpError(output)
  }

  async upload(localPath: string, remotePath: string): Promise<void> {
    const output = await this.execute(`put -r ${this.escapeLocalPath(localPath)} ${this.escapePath(remotePath)}`)
    this.checkSftpError(output)
  }

  /**
   * A local path with forward slashes (`C:/Users/...`), which every Windows sftp reads. Git for Windows' sftp globs
   * a local path and takes each backslash as an escape, so `C:\Users\...` would lose them.
   */
  private escapeLocalPath(p: string): string {
    return this.escapePath(process.platform === 'win32' ? p.replace(/\\/g, '/') : p)
  }

  private escapePath(p: string): string {
    // Reject paths with control characters (newlines, null bytes, etc.)
    // to prevent command injection via crafted filenames
    if (/[\x00-\x1f\x7f]/.test(p)) {
      throw new Error(`Path contains invalid control characters: ${JSON.stringify(p)}`)
    }
    // Escape backslashes and double quotes, then always wrap in double quotes
    const escaped = p.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
    return `"${escaped}"`
  }

  async abort(): Promise<void> {
    if (!this.ptyProcess) return
    if (!this.lastConfig) throw new Error('No connection config available for reconnect')

    // Invalidate the old PTY's onExit handler before any async work
    this.ptyGeneration++
    this.connectAttempt++

    // Reject current command and all queued commands
    if (this.currentCommand) {
      this.currentCommand.reject(new Error('Transfer cancelled'))
      this.currentCommand = null
    }
    for (const cmd of this.commandQueue) {
      cmd.reject(new Error('Transfer cancelled'))
    }
    this.commandQueue = []

    // Dispose the old data listener so dying PTY output doesn't trigger detectDisconnection
    if (this.dataDisposable) {
      this.dataDisposable.dispose()
      this.dataDisposable = null
    }

    // Kill the PTY — the old onExit handler will see a stale generation and skip
    if (this.ptyProcess) {
      this.ptyProcess.kill()
      this.ptyProcess = null
    }
    this.connected = false
    this.connecting = false
    this.buffer = ''

    // Wait for the server to finish cleaning up the old connection before reconnecting
    await new Promise(resolve => setTimeout(resolve, 500))

    // Reconnect transparently with the same config
    try {
      await this.connect(this.lastConfig)
    } catch {
      // Reconnect failed — session stays disconnected, emit so UI shows reconnect banner
      this.emit('disconnected', -1)
    }
  }

  disconnect(): void {
    if (this.ptyProcess) {
      this.ptyProcess.write(`exit${EOL}`)
    }
  }

  kill(): void {
    this.connectAttempt++ // a connect still waiting for the passphrase window must not start sftp
    if (this.ptyProcess) {
      this.ptyProcess.kill()
      this.ptyProcess = null
    }
    this.connected = false
    this.connecting = false
  }

  /**
   * Ends sftp and resolves once its process has exited, so callers can end sessions one at a time (see
   * TransferManager.closeInTurn). sftp is killed rather than sent `exit`: node-pty reports a process that exits by
   * itself about a second late, while a kill is reported in about 100 ms; the server sees the connection close
   * either way. Gives up waiting after a few seconds.
   */
  async close(): Promise<void> {
    const p = this.ptyProcess
    if (!p) {
      this.kill()
      return
    }
    const exited = new Promise<void>((resolve) => {
      const listener = p.onExit(() => {
        listener.dispose()
        resolve()
      })
    })
    this.kill()
    await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 5000))])
  }
}
