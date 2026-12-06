import { execFile } from 'child_process'
import { join } from 'path'
import { homedir, hostname, userInfo } from 'os'

/**
 * Small helpers that ask the OpenSSH next to the sftp in use (`dir`) about keys and configuration, without a shell
 * and without ever reading or printing a private key's contents. Shared by agent.ts (unlocking) and keys.ts (the
 * connection screen), so the screen and the sign-in agree.
 */

export interface RunResult {
  code: number
  stdout: string
  stderr: string
  /** Why the tool could not run at all (code -1) */
  error?: string
}

/** Runs a tool without a shell. Never rejects: a tool that cannot start, or times out, gives code -1 and `error`. */
export function run(file: string, args: string[], env: NodeJS.ProcessEnv): Promise<RunResult> {
  return new Promise((resolve) => {
    try {
      execFile(file, args, { env, timeout: 10000, windowsHide: true, encoding: 'utf8' }, (err, stdout, stderr) => {
        if (!err) return resolve({ code: 0, stdout: String(stdout), stderr: String(stderr) })
        const result = { stdout: String(stdout), stderr: String(stderr) }
        if (typeof err.code === 'number') return resolve({ ...result, code: err.code })
        const why = err.killed ? 'it did not finish within 10 seconds' : err.message
        resolve({ ...result, code: -1, error: `could not run ${file}: ${why}` })
      })
    } catch (err) {
      // some failures (a file that is not a program: EFTYPE) throw here instead of reaching the callback
      resolve({ code: -1, stdout: '', stderr: '', error: `could not run ${file}: ${err instanceof Error ? err.message : String(err)}` })
    }
  })
}

/** `C.UTF-8` keeps non-ASCII paths intact for MSYS2/Cygwin tools (Win32-OpenSSH ignores it); messages in English. */
export function toolEnv(): NodeJS.ProcessEnv {
  return { ...process.env, LC_ALL: 'C.UTF-8', LANG: 'C.UTF-8' }
}

/** The home folder ssh means by `~`: `HOME` when set (as Git for Windows configures it), else the Windows profile. */
export function msysHome(): string {
  const home = process.env.HOME
  if (!home) return homedir()
  const drive = /^\/([a-zA-Z])(\/.*)?$/.exec(home)
  return drive ? `${drive[1].toUpperCase()}:${drive[2] ?? '/'}` : home
}

/** Who sftp signs in as, as far as ssh's configuration is concerned. */
export interface SshQuery {
  /** A hostname, an IP, or a ~/.ssh/config Host alias */
  host: string
  /** null: ~/.ssh/config's Port (or 22) applies */
  port: number | null
  /** null: ~/.ssh/config's User (or the local user) applies */
  username: string | null
  /** A key chosen on the connection screen: sftp gets `-i <key> -o IdentitiesOnly=yes`, and so does `ssh -G` */
  identityFile?: string | null
}

/**
 * The options SFTP GUI adds to every sftp (and its `ssh -G` twin) besides the target: the chosen key, and options
 * that keep a Host block's RemoteCommand or RequestTTY from breaking the sftp subsystem.
 * ⚠️ `-i` adds the key in front of the block's IdentityFiles; ssh still offers those after it (nothing removes
 * them short of editing ~/.ssh/config), so the offered list is read back from `ssh -G`.
 */
export function sshOptions(identityFile: string | null | undefined): string[] {
  const args = ['-o', 'RemoteCommand=none', '-o', 'RequestTTY=no']
  if (identityFile) args.push('-i', identityFile.replace(/\\/g, '/'), '-o', 'IdentitiesOnly=yes')
  return args
}

/** `ssh -G`'s answer for one sign-in. */
export interface SshConfig {
  identityFiles: string[]
  /** IdentitiesOnly yes (from the Host block, or a chosen key): ssh then uses no agent key but those of the files */
  identitiesOnly: boolean
  hostname: string
  user: string
  port: string
}

/**
 * Expands what `ssh -G` leaves in an IdentityFile: `~`, the tokens `%%`, `%d`, `%h`, `%n`, `%p`, `%r`, `%u`, `%l`,
 * `%L`, and `${VAR}`. Returns null when it holds anything else (`%C`, `%i`, ...), which SFTP GUI cannot resolve.
 */
export function expandIdentityFile(raw: string, cfg: SshConfig, target: SshQuery): string | null {
  const home = msysHome().replace(/[\\/]+$/, '')
  let p = raw === '~' || raw.startsWith('~/') ? home + raw.slice(1) : raw
  let unresolved = false
  p = p.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_m, name: string) => {
    const value = process.env[name]
    if (value === undefined) unresolved = true
    return value ?? ''
  })
  const tokens: Record<string, string> = {
    '%': '%',
    d: home,
    h: cfg.hostname,
    n: target.host,
    p: cfg.port,
    r: cfg.user,
    u: userInfo().username,
    l: hostname(),
    L: hostname().split('.')[0]
  }
  p = p.replace(/%(.)/g, (_m, t: string) => {
    if (t in tokens) return tokens[t]
    unresolved = true
    return ''
  })
  return unresolved ? null : p
}

/**
 * What ssh would use for this sign-in: `ssh -G` prints the configuration, `~/.ssh/config` included, and makes no
 * connection. The identity files come in ssh's own order. The target is the one sftp gets (an alias selects its
 * ~/.ssh/config block), with a port and user only when sftp gets them.
 */
export async function sshConfig(dir: string, target: SshQuery): Promise<SshConfig> {
  const args = ['-G', ...sshOptions(target.identityFile)]
  if (target.port !== null) args.push('-p', String(target.port))
  args.push('--', target.username ? `${target.username}@${target.host}` : target.host)
  const result = await run(join(dir, 'ssh.exe'), args, toolEnv())
  if (result.code !== 0) {
    const reason = result.error ?? (result.stderr.trim().split('\n').pop() || `exit code ${result.code}`)
    throw new Error(`SFTP GUI could not ask ssh which keys apply (ssh -G: ${reason})`)
  }
  const cfg: SshConfig = { identityFiles: [], identitiesOnly: false, hostname: target.host, user: target.username ?? '', port: String(target.port ?? 22) }
  for (const line of result.stdout.split(/\r?\n/)) {
    const m = /^(\S+) (.+)$/.exec(line.trim())
    if (!m) continue
    const key = m[1].toLowerCase()
    if (key === 'identityfile') cfg.identityFiles.push(m[2])
    else if (key === 'identitiesonly') cfg.identitiesOnly = m[2].toLowerCase() === 'yes'
    else if (key === 'hostname') cfg.hostname = m[2]
    else if (key === 'user') cfg.user = m[2]
    else if (key === 'port') cfg.port = m[2]
  }
  return cfg
}

export interface IdentityEntry {
  /** As `ssh -G` printed it (e.g. `~/.ssh/id_ed25519`), to tell config entries from defaults */
  raw: string
  /** Expanded */
  file: string
}

/**
 * The identity files ssh offers for the target, in ssh's order (a chosen key first), expanded, without repeats:
 * read from `ssh -G` with the same options sftp gets.
 */
export async function identityFilesFor(
  dir: string,
  target: SshQuery
): Promise<{ files: string[]; entries: IdentityEntry[]; unresolved: string[]; identitiesOnly: boolean }> {
  const cfg = await sshConfig(dir, target)
  const entries: IdentityEntry[] = []
  const unresolved: string[] = []
  for (const raw of cfg.identityFiles) {
    const file = expandIdentityFile(raw, cfg, target)
    if (file === null) unresolved.push(raw)
    else if (!entries.some((e) => e.file.replace(/\\/g, '/').toLowerCase() === file.replace(/\\/g, '/').toLowerCase())) {
      entries.push({ raw, file })
    }
  }
  return { files: entries.map((e) => e.file), entries, unresolved, identitiesOnly: cfg.identitiesOnly }
}

/** open: no passphrase; locked: has one; unusable: not a key this OpenSSH reads; error: ssh-keygen could not run */
export type KeyState = 'open' | 'locked' | 'unusable' | 'error'

/**
 * `ssh-keygen -y -P ""` reads a key with an empty passphrase and never prompts. It succeeds only for a key without
 * one; it reports "incorrect passphrase" only for a key with one (any format, PEM and PKCS#8 included). Anything else
 * (no such file, not a key, a format this OpenSSH cannot read) is not a key sftp could use either. Its output (the
 * public key) is discarded.
 */
export async function keyState(dir: string, file: string): Promise<KeyState> {
  const result = await run(join(dir, 'ssh-keygen.exe'), ['-y', '-P', '', '-f', file], toolEnv())
  if (result.code === 0) return 'open'
  if (result.code === -1) return 'error'
  if (/incorrect passphrase/i.test(result.stderr)) return 'locked'
  return 'unusable'
}

/**
 * Which keys SFTP GUI unlocks for a sign-in, from the keys ssh will offer in order and their states. Without a
 * chosen key, a key without a passphrase anywhere in the list means none (sftp reads it directly). With one, the
 * locked keys offered before the first key without a passphrase (the chosen key comes first).
 */
export function unlockPlan(states: { file: string; state: KeyState }[], chosen: boolean): { locked: string[]; open: string | null } {
  const locked: string[] = []
  for (const { file, state } of states) {
    if (state === 'open') {
      if (!chosen) return { locked: [], open: file }
      return { locked, open: locked.length ? null : file }
    }
    if (state === 'locked') locked.push(file)
  }
  return { locked, open: null }
}

/** What `ssh-keygen -l` says about a key (read from its public part: no passphrase needed). */
export interface KeyListing {
  bits: number
  fingerprint: string
  comment: string
  type: string
}

/** `ssh-keygen -l`'s answer; `failed` when the tool itself could not run (then nothing should be cached). */
export async function keyListingResult(dir: string, file: string): Promise<{ listing: KeyListing | null; failed: boolean }> {
  const result = await run(join(dir, 'ssh-keygen.exe'), ['-l', '-f', file], toolEnv())
  if (result.code === -1) return { listing: null, failed: true }
  if (result.code !== 0) return { listing: null, failed: false }
  const m = /^(\d+) (\S+) (.*) \(([^()]+)\)\s*$/.exec(result.stdout.trim())
  return { listing: m ? { bits: Number(m[1]), fingerprint: m[2], comment: m[3], type: m[4] } : null, failed: false }
}

export async function keyListing(dir: string, file: string): Promise<KeyListing | null> {
  return (await keyListingResult(dir, file)).listing
}

export async function fingerprint(dir: string, key: string): Promise<string | null> {
  return (await keyListing(dir, key))?.fingerprint ?? null
}
