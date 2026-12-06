import { spawn, execFile, type ChildProcess } from 'child_process'
import { existsSync, unlinkSync } from 'fs'
import { dirname, join } from 'path'
import { homedir } from 'os'
import { app } from 'electron'

// The keys OpenSSH tries by default, in its own order
const DEFAULT_KEYS = ['id_ed25519', 'id_ecdsa', 'id_ed25519_sk', 'id_ecdsa_sk', 'id_rsa']

let agent: ChildProcess | null = null
let socketPath: string | null = null
let loading: Promise<void> | null = null

/**
 * The OpenSSH builds that Git for Windows, MSYS2 and Cygwin ship sit beside their runtime DLL, and their ssh-agent
 * runs as a plain process on a socket file. Microsoft's Win32-OpenSSH has no such DLL: its sftp talks to the Windows
 * ssh-agent service, which SFTP GUI leaves to the user.
 */
function runsOwnAgent(sftpPath: string): boolean {
  const dir = dirname(sftpPath)
  return existsSync(join(dir, 'msys-2.0.dll')) || existsSync(join(dir, 'cygwin1.dll'))
}

function tool(sftpPath: string, name: string): string {
  return join(dirname(sftpPath), name)
}

function exitCode(file: string, args: string[], env: NodeJS.ProcessEnv): Promise<number> {
  return new Promise((resolve) => {
    execFile(file, args, { env, timeout: 10000, windowsHide: true }, (err) => {
      if (!err) return resolve(0)
      resolve(typeof (err as { code?: unknown }).code === 'number' ? (err as { code: number }).code : 1)
    })
  })
}

/**
 * The default keys that have a passphrase. `ssh-keygen -y -P ""` reads a key with an empty passphrase and never
 * prompts: it succeeds only for a key without one.
 */
async function keysWithPassphrase(sftpPath: string): Promise<string[]> {
  const sshDir = join(homedir(), '.ssh')
  const keys = DEFAULT_KEYS.map((k) => join(sshDir, k)).filter((k) => existsSync(k))
  const locked: string[] = []
  for (const key of keys) {
    if ((await exitCode(tool(sftpPath, 'ssh-keygen.exe'), ['-y', '-P', '', '-f', key], process.env)) !== 0) {
      locked.push(key)
    }
  }
  return locked
}

function agentEnv(): NodeJS.ProcessEnv {
  return { ...process.env, SSH_AUTH_SOCK: socketPath ?? '' }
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

/**
 * SFTP GUI's own ssh-agent, running for as long as the app does. Its socket file is in the app's data folder,
 * which only this Windows user can read. It holds keys in memory only: nothing is written to disk, and quitting
 * the app ends it.
 */
async function startAgent(sftpPath: string): Promise<void> {
  if (agent && agent.exitCode === null) return
  // A forward-slash Windows path works for both the agent and the sftp it serves
  socketPath = join(app.getPath('userData'), 'ssh-agent.sock').replace(/\\/g, '/')
  removeSocket() // left by an agent that did not exit cleanly: the agent refuses to bind over it
  const child = spawn(tool(sftpPath, 'ssh-agent.exe'), ['-D', '-a', socketPath], {
    env: process.env,
    stdio: 'ignore',
    windowsHide: true
  })
  agent = child
  child.on('exit', () => {
    if (agent === child) agent = null
  })
  for (let i = 0; i < 50 && !existsSync(socketPath); i++) {
    await new Promise((r) => setTimeout(r, 100))
  }
  if (!existsSync(socketPath)) {
    stopAgent()
    throw new Error('Could not start ssh-agent')
  }
}

/**
 * Asks for the keys' passphrase in ssh-add's own console window, so the passphrase goes from the keyboard to
 * ssh-add and never passes through SFTP GUI.
 */
function addKeysInConsole(sftpPath: string, keys: string[]): Promise<void> {
  // `start /wait` gives ssh-add a console window of its own as its keyboard and screen. Spawned directly, its
  // input would be Node's (nothing): ssh-add sees no terminal, never prompts, and fails at once.
  // The command line is built by hand for cmd, so refuse any path holding a character cmd would interpret.
  const paths = [tool(sftpPath, 'ssh-add.exe'), ...keys]
  if (paths.some((p) => /["%^&|<>!]/.test(p))) {
    return Promise.reject(new Error('Cannot ask for the passphrase: a key or OpenSSH path contains a special character'))
  }
  const commandLine = [
    '/d /c start "SFTP GUI: type your SSH key\'s passphrase" /wait',
    ...paths.map((p) => `"${p}"`)
  ].join(' ')
  return new Promise((resolve) => {
    const child = spawn(process.env.ComSpec || 'cmd.exe', [commandLine], {
      env: agentEnv(),
      stdio: 'ignore',
      windowsHide: true, // cmd itself stays hidden; the window `start` opens is ssh-add's
      windowsVerbatimArguments: true
    })
    child.on('exit', () => resolve())
    child.on('error', () => resolve())
  })
}

async function ensureKeysLoaded(sftpPath: string, keys: string[]): Promise<void> {
  await startAgent(sftpPath)
  if ((await exitCode(tool(sftpPath, 'ssh-add.exe'), ['-l'], agentEnv())) === 0) return
  await addKeysInConsole(sftpPath, keys)
  if ((await exitCode(tool(sftpPath, 'ssh-add.exe'), ['-l'], agentEnv())) !== 0) {
    throw new Error('Your SSH key was not unlocked: its passphrase was not entered')
  }
}

/**
 * The environment an sftp session needs to sign in. A key without a passphrase needs nothing: sftp reads it
 * directly. For a key with one, and an OpenSSH that runs its own agent, the key is unlocked once into SFTP GUI's
 * agent, and every session (the browsing one and each transfer's) signs in through it.
 */
export async function authEnv(sftpPath: string): Promise<Record<string, string>> {
  if (!runsOwnAgent(sftpPath)) return {}
  const locked = await keysWithPassphrase(sftpPath)
  if (locked.length === 0) return {}
  if (!loading) {
    loading = ensureKeysLoaded(sftpPath, locked).finally(() => {
      loading = null
    })
  }
  await loading
  return { SSH_AUTH_SOCK: socketPath as string }
}

/** Ends SFTP GUI's agent, which forgets the unlocked keys, and removes its socket file. */
export function stopAgent(): void {
  if (agent && agent.exitCode === null) agent.kill()
  agent = null
  removeSocket()
}
