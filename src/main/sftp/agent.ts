import { spawn, execFileSync, type ChildProcess } from 'child_process'
import { EventEmitter } from 'events'
import { existsSync, mkdirSync, readdirSync, realpathSync, statSync, unlinkSync } from 'fs'
import { homedir } from 'os'
import { dirname, join, resolve, sep } from 'path'
import { runsOwnAgent, missingAgentTools } from './binary-finder'
import { dataDir } from '../config-store'
import { run, toolEnv, identityFilesFor, keyState, fingerprint, unlockPlan, type KeyState } from './ssh-tools'
import type { PassphraseWindowState } from './types'

/** Who sftp signs in as, which decides the keys ssh tries (`~/.ssh/config` can name them per host). */
export interface SignInTarget {
  /** A hostname, an IP, or a ~/.ssh/config Host alias */
  host: string
  /** null: ~/.ssh/config's Port (or 22) applies */
  port: number | null
  username: string
  /**
   * The key chosen on the connection screen (sftp then runs with `-i <key> -o IdentitiesOnly=yes`): it is offered
   * first, and the Host block's IdentityFiles still follow it; no other agent key is offered. null: the key files
   * `ssh -G` reports apply, and without IdentitiesOnly also any key an ssh-agent holds.
   */
  identityFile?: string | null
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
/** Keys whose passphrase window was closed without unlocking them; not asked for again until the user connects */
const declined = new Set<string>()

function agentEnv(): NodeJS.ProcessEnv {
  return { ...toolEnv(), SSH_AUTH_SOCK: socketPath ?? '' }
}

interface ApplicableKeys {
  /** Applicable keys with a passphrase; empty when an applicable key has none */
  locked: string[]
  /** The first applicable key without a passphrase: sftp reads it directly, so nothing is unlocked */
  open: string | null
  /** IdentityFile values holding something SFTP GUI cannot resolve */
  unresolved: string[]
  /** A chosen key that is not a key this OpenSSH can read */
  unusable: string | null
}

async function applicableKeys(dir: string, target: SignInTarget): Promise<ApplicableKeys> {
  const missing = ['ssh.exe', 'ssh-keygen.exe'].filter((t) => missingAgentTools(dir).includes(t))
  if (missing.length > 0) throw new Error(`${dir} has no ${missing.join(', ')}, so SFTP GUI could not check your keys`)
  // The keys sftp will offer, in order, read from `ssh -G` with the same options sftp gets: a chosen key comes
  // first, and the host block's IdentityFiles still follow it (-i cannot remove them)
  const { files, unresolved } = await identityFilesFor(dir, {
    host: target.host,
    port: target.port,
    username: target.username,
    identityFile: target.identityFile ?? null
  })
  // States up to the first key without a passphrase: the rule (unlockPlan) looks no further
  const states: { file: string; state: KeyState }[] = []
  let unusable: string | null = null
  for (const file of files) {
    const state = await keyState(dir, file)
    states.push({ file, state })
    if ((state === 'unusable' || state === 'error') && target.identityFile && sameFile(file, target.identityFile)) unusable = file
    if (state === 'open') break
  }
  const plan = unlockPlan(states, !!target.identityFile)
  return { locked: plan.locked, open: plan.open, unresolved, unusable }
}

function sameFile(a: string, b: string): boolean {
  return a.replace(/\\/g, '/').toLowerCase() === b.replace(/\\/g, '/').toLowerCase()
}

/** Keys whose window was closed are asked for again from a connect the user starts (main calls this then). */
export function clearDeclined(): void {
  declined.clear()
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

/** The fixed title of the console window the fallback opens */
export const CONSOLE_TITLE = "SFTP GUI: type your SSH key's passphrase"

/**
 * Git for Windows' own passphrase dialog, `<git>\mingw64\bin\git-askpass.exe` (or mingw32), when the OpenSSH folder
 * is Git's `<git>\usr\bin`. null for any other OpenSSH (MSYS2, Cygwin): the console window is used then.
 */
export function gitAskpass(dir: string): string | null {
  // Only inside a Git for Windows installation: <git>\usr\bin with <git>\cmd\git.exe beside it, and the helper
  // resolved to a real path inside that same root. A folder two levels above any other OpenSSH (C:\cygwin64\bin ->
  // C:\mingw64\bin) could be another user's.
  let bin: string
  try {
    bin = realpathSync.native(dir)
  } catch {
    return null
  }
  if (!/[\\/]usr[\\/]bin$/i.test(bin)) return null
  const root = resolve(bin, '..', '..')
  if (!isFile(join(root, 'cmd', 'git.exe'))) return null
  for (const flavour of ['mingw64', 'mingw32']) {
    const candidate = join(root, flavour, 'bin', 'git-askpass.exe')
    if (!isFile(candidate)) continue
    const real = realpathSync.native(candidate)
    if (real.toLowerCase().startsWith((root.endsWith(sep) ? root : root + sep).toLowerCase())) return real
  }
  return null
}

function isFile(p: string): boolean {
  try {
    return statSync(p).isFile()
  } catch {
    return false
  }
}

export function powershellPath(): string {
  return join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
}

let lastFront: Promise<boolean> = Promise.resolve(false)
/** Whether the last bring-to-front found and activated its window (for tests). */
export function lastBringToFront(): Promise<boolean> {
  return lastFront
}

/**
 * Brings the passphrase window to the front once it appears (best effort: Windows may only flash it in the
 * taskbar). PowerShell with a fixed script and WScript.Shell's AppActivate: Git's dialog is found as a descendant of
 * the spawned ssh-add (ssh-add forks before running it, so it is a grandchild), the console window by its fixed
 * title. Never waited for by the sign-in.
 */
function bringToFront(match: { ancestorPid: number } | { title: string }): void {
  const find =
    'ancestorPid' in match
      ? `$all = @{}; Get-CimInstance Win32_Process | ForEach-Object { $all[[int]$_.ProcessId] = $_ }; ` +
        `$ok = $false; foreach ($p in $all.Values) { if ($p.Name -ne 'git-askpass.exe') { continue }; ` +
        `$q = $p; for ($d = 0; $d -lt 6 -and $q; $d++) { if ([int]$q.ParentProcessId -eq ${Math.trunc(match.ancestorPid)}) { $ok = $ws.AppActivate([int]$p.ProcessId); break }; $q = $all[[int]$q.ParentProcessId] } }`
      : `$ok = $ws.AppActivate('${match.title.replace(/'/g, "''")}')`
  const script = `$ws = New-Object -ComObject WScript.Shell; for ($i = 0; $i -lt 40; $i++) { ${find}; if ($ok) { exit 0 }; Start-Sleep -Milliseconds 250 }; exit 1`
  endFront()
  lastFront = new Promise((done) => {
    try {
      const ps = spawn(powershellPath(), ['-NoProfile', '-NonInteractive', '-Command', script], { stdio: 'ignore', windowsHide: true })
      front = ps
      ps.on('error', () => done(false))
      ps.on('exit', (code) => {
        if (front === ps) front = null
        done(code === 0)
      })
    } catch {
      done(false)
    }
  })
}

/** The PowerShell bringing a passphrase window to the front, while it still looks for it */
let front: ChildProcess | null = null

/** Ends that PowerShell: the window it looks for has closed, or the app quits. */
function endFront(): void {
  const ps = front
  front = null
  if (ps && ps.exitCode === null && ps.signalCode === null) ps.kill()
}

/** The ssh-add (or console cmd) asking for a passphrase right now, ended with its window when the app quits. */
let asking: ChildProcess | null = null

function endAsking(): void {
  endFront()
  const child = asking
  asking = null
  if (!child?.pid || child.exitCode !== null) return
  try {
    // the whole tree: ssh-add's forked child and Git's dialog, or cmd's ssh-add and its console window
    execFileSync(join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe'), ['/PID', String(child.pid), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true,
      timeout: 5000
    })
  } catch {
    // already gone
  }
}

/**
 * Asks for the keys' passphrase in Git's own dialog: ssh-add runs it as SSH_ASKPASS and reads the answer from the
 * helper's stdout through a pipe between those two processes only. SFTP GUI gives ssh-add no pipe at all
 * (stdio 'ignore'), so the passphrase never passes through SFTP GUI. ssh-add asks again after a wrong passphrase,
 * and stops for a key when the dialog is cancelled or closed (the helper then exits without an answer).
 */
function addKeysWithAskpass(dir: string, keys: string[], helper: string): Promise<void> {
  return new Promise((resolvePromise, reject) => {
    let child: ChildProcess
    try {
      child = spawn(join(dir, 'ssh-add.exe'), keys, {
        env: { ...agentEnv(), SSH_ASKPASS: helper, SSH_ASKPASS_REQUIRE: 'force' },
        stdio: 'ignore',
        windowsHide: true
      })
    } catch (err) {
      reject(new Error(`SFTP GUI could not open the passphrase dialog: ${err instanceof Error ? err.message : String(err)}`))
      return
    }
    asking = child
    if (child.pid) bringToFront({ ancestorPid: child.pid })
    child.on('exit', () => {
      if (asking === child) asking = null
      endFront() // the dialog is gone: stop looking for it
      resolvePromise()
    })
    child.on('error', (err) => reject(new Error(`SFTP GUI could not open the passphrase dialog: ${err.message}`)))
  })
}

/**
 * Asks for the keys' passphrase in ssh-add's own console window, so the passphrase goes from the keyboard to
 * ssh-add and never passes through SFTP GUI. The fallback when there is no Git askpass helper.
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
  const commandLine = [`/d /c start "${CONSOLE_TITLE}" /wait`, ...paths.map((p) => `"${p}"`)].join(' ')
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
    asking = child
    bringToFront({ title: CONSOLE_TITLE })
    child.on('exit', () => {
      if (asking === child) asking = null
      endFront() // the window is gone: stop looking for it
      resolve()
    })
    child.on('error', (err) => reject(new Error(`SFTP GUI could not open the passphrase window: ${err.message}`)))
  })
}

/**
 * Tells the app a passphrase window is open (and for which keys) or has closed, so the connection screen can say
 * so. Carries key paths and the state only, never anything typed.
 */
export const passphraseEvents = new EventEmitter()
export type { PassphraseWindowState }

function shortPath(p: string): string {
  const home = homedir()
  return p.toLowerCase().startsWith(home.toLowerCase()) ? '~' + p.slice(home.length).replace(/\\/g, '/') : p
}

async function askForPassphrases(dir: string, keys: string[]): Promise<void> {
  const state: PassphraseWindowState = { open: true, keys: keys.map(shortPath) }
  passphraseEvents.emit('state', state)
  try {
    const helper = gitAskpass(dir)
    if (helper) await addKeysWithAskpass(dir, keys, helper)
    else await addKeysInConsole(dir, keys)
  } finally {
    passphraseEvents.emit('state', { ...state, open: false })
  }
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
  // A key whose window was closed is not asked for again until the user starts a connect (main then calls
  // clearDeclined): the pool's transfer sessions never reopen a window the user just cancelled
  const needed = (await notInAgent(dir, keys)).filter((k) => !declined.has(k))
  if (needed.length === 0) return
  await askForPassphrases(dir, needed)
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
    const why = keys.unusable
      ? `the chosen key ${keys.unusable} is not a key this OpenSSH can read`
      : keys.open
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
  // Any key the agent holds may be the one the server accepts: without IdentitiesOnly sftp offers them all, before
  // the key files the agent does not hold. With IdentitiesOnly (a chosen key's, or the Host block's), ssh takes from
  // the agent only the keys of the files it offers anyway: the chosen key and the Host block's IdentityFiles
  if (await agentHoldsKeys(dir)) return { env: { SSH_AUTH_SOCK: socketPath as string }, note }
  return { env: {}, note: note ?? "SFTP GUI's ssh-agent holds no key" }
}

/** What a connect would do about passphrases, for the connection screen (see passphrasePreview). */
export interface PassphrasePreview {
  /** The keys whose passphrase SFTP GUI will ask for, in order */
  ask: string[]
  /** Why SFTP GUI asks for none although an offered key has a passphrase; null otherwise */
  reason: string | null
  /**
   * Whether ssh also tries the keys an ssh-agent holds (no IdentitiesOnly, and an agent reachable for this sign-in);
   * they come before the key files the agent does not hold
   */
  agentKeysTried: boolean
}

function baseName(p: string): string {
  return p.split(/[\\/]/).pop() ?? p
}

/**
 * The same decisions authEnv makes, without asking for anything: which keys would be unlocked for key files offered
 * in this order with these states, and whether an agent's other keys are tried too. `chosen`: a key was chosen;
 * `identitiesOnly`: IdentitiesOnly applies (a chosen key's, or the Host block's). A key cancelled earlier is asked
 * for again at the user's next connect, so it counts as asked here.
 */
export async function passphrasePreview(
  sftpPath: string,
  states: { file: string; state: KeyState }[],
  chosen: boolean,
  identitiesOnly: boolean
): Promise<PassphrasePreview> {
  const dir = dirname(sftpPath)
  const anyLocked = states.some((s) => s.state === 'locked')
  if (!runsOwnAgent(dir)) {
    // Win32-OpenSSH: ssh uses the Windows ssh-agent service (or SSH_AUTH_SOCK) by itself; `ssh-add -l` exits 0 when
    // that agent holds keys
    const agentKeysTried = !identitiesOnly && (await run(join(dir, 'ssh-add.exe'), ['-l'], toolEnv())).code === 0
    const reason = anyLocked ? 'with Win32-OpenSSH, load it into the Windows ssh-agent service (ssh-add)' : null
    return { ask: [], reason, agentKeysTried }
  }
  const plan = unlockPlan(states, chosen)
  const userAgent = await userAgentAnswers(dir)
  // sftp gets an agent when the user's own answers, or SFTP GUI's once it unlocks a key for this sign-in
  const agentKeysTried = !identitiesOnly && (userAgent || plan.locked.length > 0)
  if (plan.locked.length === 0) {
    const reason = anyLocked && plan.open ? `not asked: ${baseName(plan.open)} has no passphrase and sftp uses it directly` : null
    return { ask: [], reason, agentKeysTried }
  }
  if (userAgent) {
    return { ask: [], reason: 'not asked: your own ssh-agent (SSH_AUTH_SOCK) is in charge; add the key there with ssh-add', agentKeysTried }
  }
  const ask = agent && agent.exitCode === null && socketPath ? await notInAgent(dir, plan.locked) : plan.locked
  return { ask, reason: ask.length === 0 ? 'already unlocked in this launch' : null, agentKeysTried }
}

/** Ends SFTP GUI's agent, which forgets the unlocked keys, and removes its socket file. */
export function stopAgent(): void {
  endAsking() // a passphrase window still open (and its ssh-add) ends with the app
  if (agent && agent.exitCode === null) agent.kill()
  agent = null
  agentDir = null
  removeSocket()
}
