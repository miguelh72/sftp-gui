import { spawn, execFile, type ChildProcess } from 'child_process'
import { existsSync, mkdirSync, readdirSync, unlinkSync } from 'fs'
import { dirname, join } from 'path'
import { homedir, hostname, userInfo } from 'os'
import { runsOwnAgent, missingAgentTools } from './binary-finder'
import { dataDir } from '../config-store'

/** Who sftp signs in as, which decides the keys ssh tries (`~/.ssh/config` can name them per host). */
export interface SignInTarget {
  host: string
  port: number
  username: string
}

/**
 * What an sftp session needs to sign in: extra environment, and what SFTP GUI did or could not do about keys with
 * a passphrase (shown if sftp then asks for a passphrase or password).
 */
export interface AuthEnv {
  env: Record<string, string>
  note?: string
}

let agent: ChildProcess | null = null
let agentDir: string | null = null
let socketPath: string | null = null
let loading: Promise<void> | null = null
/** Keys whose passphrase window was closed without unlocking them; not asked for again while another key works */
const declined = new Set<string>()

interface RunResult {
  code: number
  stdout: string
  stderr: string
  /** Why the tool could not run at all (code -1) */
  error?: string
}

/** Runs a tool without a shell. Never rejects: a tool that cannot start, or times out, gives code -1 and `error`. */
function run(file: string, args: string[], env: NodeJS.ProcessEnv): Promise<RunResult> {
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

/** The tools here are MSYS2/Cygwin builds: `C.UTF-8` keeps non-ASCII paths intact, and messages in English. */
function toolEnv(): NodeJS.ProcessEnv {
  return { ...process.env, LC_ALL: 'C.UTF-8', LANG: 'C.UTF-8' }
}

function agentEnv(): NodeJS.ProcessEnv {
  return { ...toolEnv(), SSH_AUTH_SOCK: socketPath ?? '' }
}

/** The home folder an MSYS2/Cygwin ssh means by `~`: `HOME` when set (as Git for Windows configures it), else the Windows profile. */
function msysHome(): string {
  const home = process.env.HOME
  if (!home) return homedir()
  const drive = /^\/([a-zA-Z])(\/.*)?$/.exec(home)
  return drive ? `${drive[1].toUpperCase()}:${drive[2] ?? '/'}` : home
}

/** `ssh -G`'s answer for one sign-in. */
interface SshConfig {
  identityFiles: string[]
  hostname: string
  user: string
  port: string
}

/**
 * Expands what `ssh -G` leaves in an IdentityFile: `~`, the tokens `%%`, `%d`, `%h`, `%n`, `%p`, `%r`, `%u`, `%l`,
 * `%L`, and `${VAR}`. Returns null when it holds anything else (`%C`, `%i`, ...), which SFTP GUI cannot resolve.
 */
function expandIdentityFile(raw: string, cfg: SshConfig, target: SignInTarget): string | null {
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
 * connection. The identity files come in ssh's own order.
 */
async function sshConfig(dir: string, target: SignInTarget): Promise<SshConfig> {
  const args = ['-G']
  if (target.port !== 22) args.push('-p', String(target.port))
  args.push('--', `${target.username}@${target.host}`)
  const result = await run(join(dir, 'ssh.exe'), args, toolEnv())
  if (result.code !== 0) {
    const reason = result.error ?? (result.stderr.trim().split('\n').pop() || `exit code ${result.code}`)
    throw new Error(`SFTP GUI could not ask ssh which keys apply (ssh -G: ${reason})`)
  }
  const cfg: SshConfig = { identityFiles: [], hostname: target.host, user: target.username, port: String(target.port) }
  for (const line of result.stdout.split(/\r?\n/)) {
    const m = /^(\S+) (.+)$/.exec(line.trim())
    if (!m) continue
    const key = m[1].toLowerCase()
    if (key === 'identityfile') cfg.identityFiles.push(m[2])
    else if (key === 'hostname') cfg.hostname = m[2]
    else if (key === 'user') cfg.user = m[2]
    else if (key === 'port') cfg.port = m[2]
  }
  return cfg
}

type KeyState = 'open' | 'locked' | 'unusable'

/**
 * `ssh-keygen -y -P ""` reads a key with an empty passphrase and never prompts. It succeeds only for a key without
 * one; it reports "incorrect passphrase" only for a key with one. Anything else (no such file, not a key, a format
 * this OpenSSH cannot read) is not a key sftp could use either.
 */
async function keyState(dir: string, file: string): Promise<KeyState> {
  const result = await run(join(dir, 'ssh-keygen.exe'), ['-y', '-P', '', '-f', file], toolEnv())
  if (result.code === 0) return 'open'
  if (/incorrect passphrase/i.test(result.stderr)) return 'locked'
  return 'unusable'
}

interface ApplicableKeys {
  /** Applicable keys with a passphrase; empty when an applicable key has none */
  locked: string[]
  /** The first applicable key without a passphrase: sftp reads it directly, so nothing is unlocked */
  open: string | null
  /** IdentityFile values holding something SFTP GUI cannot resolve */
  unresolved: string[]
}

async function applicableKeys(dir: string, target: SignInTarget): Promise<ApplicableKeys> {
  const missing = ['ssh.exe', 'ssh-keygen.exe'].filter((t) => missingAgentTools(dir).includes(t))
  if (missing.length > 0) throw new Error(`${dir} has no ${missing.join(', ')}, so SFTP GUI could not check your keys`)
  const cfg = await sshConfig(dir, target)
  const result: ApplicableKeys = { locked: [], open: null, unresolved: [] }
  const seen = new Set<string>()
  for (const raw of cfg.identityFiles) {
    const file = expandIdentityFile(raw, cfg, target)
    if (file === null) {
      result.unresolved.push(raw)
      continue
    }
    if (seen.has(file)) continue
    seen.add(file)
    const state = await keyState(dir, file)
    if (state === 'open') return { locked: [], open: file, unresolved: result.unresolved }
    if (state === 'locked') result.locked.push(file)
  }
  return result
}

/** An agent the user already runs, reachable and holding keys: SFTP GUI then leaves the environment alone. */
async function userAgentAnswers(dir: string): Promise<boolean> {
  if (!process.env.SSH_AUTH_SOCK) return false
  return (await run(join(dir, 'ssh-add.exe'), ['-l'], toolEnv())).code === 0
}

function removeSocket(): void {
  if (socketPath && existsSync(socketPath)) {
    try {
      unlinkSync(socketPath)
    } catch {
      // already gone
    }
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/** Socket files left by SFTP GUI instances that ended without removing theirs. */
function removeStaleSockets(folder: string): void {
  let names: string[]
  try {
    names = readdirSync(folder)
  } catch {
    return
  }
  for (const name of names) {
    const m = /^ssh-agent-(\d+)\.sock$/.exec(name)
    if (!m) continue
    const pid = Number(m[1])
    if (pid === process.pid || isAlive(pid)) continue
    try {
      unlinkSync(join(folder, name))
    } catch {
      // in use or already gone
    }
  }
}

/**
 * SFTP GUI's own ssh-agent, running for as long as the app does, on a socket named for this process so that two
 * instances never share or remove each other's. The socket file is in the app's data folder (with config.json). The
 * agent holds keys in memory only: nothing is written to disk, and quitting the app ends it.
 */
async function startAgent(dir: string): Promise<void> {
  if (agent && agent.exitCode === null && agentDir === dir) return
  stopAgent()
  const folder = dataDir()
  mkdirSync(folder, { recursive: true })
  removeStaleSockets(folder)
  // A forward-slash Windows path works for both the agent and the sftp it serves
  const socket = join(folder, `ssh-agent-${process.pid}.sock`).replace(/\\/g, '/')
  socketPath = socket
  removeSocket() // left by an agent of this process that did not exit cleanly: the agent refuses to bind over it
  const file = join(dir, 'ssh-agent.exe')
  let child: ChildProcess
  try {
    child = spawn(file, ['-D', '-a', socket], { env: process.env, stdio: 'ignore', windowsHide: true })
  } catch (err) {
    // Some failures (a file that is not a program: EFTYPE) throw here rather than emit 'error'
    throw new Error(`Could not start ${file}: ${err instanceof Error ? err.message : String(err)}`)
  }
  agent = child
  agentDir = dir
  try {
    await new Promise<void>((resolve, reject) => {
      let settled = false
      const finish = (err?: Error): void => {
        if (settled) return
        settled = true
        clearInterval(poll)
        clearTimeout(timeout)
        if (err) reject(err)
        else resolve()
      }
      child.on('error', (err) => {
        if (agent === child) agent = null
        finish(new Error(`Could not start ${file}: ${err.message}`))
      })
      child.on('exit', (code, signal) => {
        if (agent === child) agent = null
        finish(new Error(`${file} stopped at once (${code !== null ? `exit code ${code}` : signal})`))
      })
      const poll = setInterval(() => {
        if (existsSync(socket)) finish()
      }, 50)
      const timeout = setTimeout(() => finish(new Error(`${file} did not open its socket within 5 seconds`)), 5000)
    })
  } catch (err) {
    stopAgent()
    throw err
  }
}

/**
 * Asks for the keys' passphrase in ssh-add's own console window, so the passphrase goes from the keyboard to
 * ssh-add and never passes through SFTP GUI.
 */
function addKeysInConsole(dir: string, keys: string[]): Promise<void> {
  // `start /wait` gives ssh-add a console window of its own as its keyboard and screen. Spawned directly, its
  // input would be Node's (nothing): ssh-add sees no terminal, never prompts, and fails at once.
  // The command line is built by hand for cmd, so refuse any path holding a character cmd would interpret.
  const paths = [join(dir, 'ssh-add.exe'), ...keys]
  const bad = paths.find((p) => /["%^&|<>!]/.test(p))
  if (bad) {
    return Promise.reject(new Error(`SFTP GUI cannot open the passphrase window: this path holds a character cmd would interpret: ${bad}`))
  }
  const commandLine = [
    '/d /c start "SFTP GUI: type your SSH key\'s passphrase" /wait',
    ...paths.map((p) => `"${p}"`)
  ].join(' ')
  const cmd = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe')
  return new Promise((resolve, reject) => {
    let child: ChildProcess
    try {
      child = spawn(cmd, [commandLine], {
        env: agentEnv(),
        stdio: 'ignore',
        windowsHide: true, // cmd itself stays hidden; the window `start` opens is ssh-add's
        windowsVerbatimArguments: true
      })
    } catch (err) {
      reject(new Error(`SFTP GUI could not open the passphrase window: ${err instanceof Error ? err.message : String(err)}`))
      return
    }
    child.on('exit', () => resolve())
    child.on('error', (err) => reject(new Error(`SFTP GUI could not open the passphrase window: ${err.message}`)))
  })
}

async function fingerprint(dir: string, key: string): Promise<string | null> {
  const result = await run(join(dir, 'ssh-keygen.exe'), ['-l', '-f', key], toolEnv())
  return result.code === 0 ? (/SHA256:\S+/.exec(result.stdout)?.[0] ?? null) : null
}

/** Whether SFTP GUI's agent holds at least one key. */
async function agentHoldsKeys(dir: string): Promise<boolean> {
  if (!socketPath || !agent || agent.exitCode !== null) return false
  return (await run(join(dir, 'ssh-add.exe'), ['-l'], agentEnv())).code === 0
}

/**
 * The keys the agent does not hold yet. A key's fingerprint is read from its public part, which needs no
 * passphrase; a key whose fingerprint cannot be read counts as held once the agent holds any key.
 */
async function notInAgent(dir: string, keys: string[]): Promise<string[]> {
  const listed = await run(join(dir, 'ssh-add.exe'), ['-l'], agentEnv())
  const missing: string[] = []
  for (const key of keys) {
    const fp = await fingerprint(dir, key)
    const held = fp ? listed.code === 0 && listed.stdout.includes(fp) : listed.code === 0
    if (!held) missing.push(key)
  }
  return missing
}

async function unlock(dir: string, keys: string[]): Promise<void> {
  const missing = ['ssh-agent.exe', 'ssh-add.exe'].filter((t) => missingAgentTools(dir).includes(t))
  if (missing.length > 0) {
    throw new Error(`${dir} has no ${missing.join(', ')}, which SFTP GUI needs to unlock a key with a passphrase`)
  }
  await startAgent(dir)
  // `ssh-add -l` exits 2 when it cannot reach the agent: start a fresh one
  if ((await run(join(dir, 'ssh-add.exe'), ['-l'], agentEnv())).code === 2) {
    stopAgent()
    await startAgent(dir)
    if ((await run(join(dir, 'ssh-add.exe'), ['-l'], agentEnv())).code === 2) {
      throw new Error("SFTP GUI's ssh-agent started but does not answer")
    }
  }
  let needed = await notInAgent(dir, keys)
  // While another key works, a key whose window was closed is not asked for again (a new connect asks again
  // only when the agent holds nothing)
  if (await agentHoldsKeys(dir)) needed = needed.filter((k) => !declined.has(k))
  if (needed.length === 0) return
  await addKeysInConsole(dir, needed)
  const still = await notInAgent(dir, needed)
  for (const key of needed) {
    if (still.includes(key)) declined.add(key)
    else declined.delete(key)
  }
}

function joinNotes(...notes: (string | undefined)[]): string | undefined {
  const present = notes.filter((n): n is string => !!n)
  return present.length > 0 ? present.join('; ') : undefined
}

/**
 * The environment an sftp session needs to sign in. A key without a passphrase needs nothing: sftp reads it
 * directly. For a key with one, and an OpenSSH that runs its own agent, the key is unlocked once into SFTP GUI's
 * agent, and every session (the browsing one and each transfer's) signs in through it. Never fails: when a key
 * cannot be unlocked, sftp still tries, and the note says what SFTP GUI did and why if sftp then asks for a
 * passphrase or a password.
 */
export async function authEnv(sftpPath: string, target: SignInTarget): Promise<AuthEnv> {
  const dir = dirname(sftpPath)
  if (!runsOwnAgent(dir)) return { env: {} }
  let keys: ApplicableKeys
  try {
    keys = await applicableKeys(dir, target)
  } catch (err) {
    return { env: {}, note: err instanceof Error ? err.message : String(err) }
  }
  const unresolved = keys.unresolved.length
    ? `SFTP GUI could not resolve the tokens in IdentityFile ${keys.unresolved.join(', ')}, so it did not check that key`
    : undefined
  if (keys.locked.length === 0) {
    const why = keys.open
      ? `SFTP GUI unlocked no key because ${keys.open} has no passphrase and sftp uses it directly`
      : 'SFTP GUI found no key file with a passphrase among those ssh tries for this host'
    return { env: {}, note: joinNotes(why, unresolved) }
  }
  if (await userAgentAnswers(dir)) {
    return {
      env: {},
      note: joinNotes(
        'SFTP GUI left your own ssh-agent (SSH_AUTH_SOCK) in charge: it holds keys, but apparently not this one; add it there with ssh-add',
        unresolved
      )
    }
  }
  let failure: string | undefined
  try {
    if (!loading) {
      loading = unlock(dir, keys.locked).finally(() => {
        loading = null
      })
    }
    await loading
  } catch (err) {
    failure = err instanceof Error ? err.message : String(err)
  }
  const notUnlocked = keys.locked.filter((k) => declined.has(k))
  const closed = notUnlocked.length
    ? `the passphrase window was closed without unlocking ${notUnlocked.join(', ')}`
    : undefined
  const note = joinNotes(failure, closed, unresolved)
  // Any key the agent holds may be the one the server accepts: sftp offers them all
  if (await agentHoldsKeys(dir)) return { env: { SSH_AUTH_SOCK: socketPath as string }, note }
  return { env: {}, note: note ?? "SFTP GUI's ssh-agent holds no key" }
}

/** Ends SFTP GUI's agent, which forgets the unlocked keys, and removes its socket file. */
export function stopAgent(): void {
  if (agent && agent.exitCode === null) agent.kill()
  agent = null
  agentDir = null
  removeSocket()
}
