import { existsSync, statSync } from 'fs'
import { join, delimiter, normalize } from 'path'
import type { SftpSource } from './types'

const EXE = process.platform === 'win32' ? '.exe' : ''

/** The tools SFTP GUI runs from the same folder as sftp to unlock a key with a passphrase (MSYS2/Cygwin builds). */
export const AGENT_TOOLS = ['ssh-agent', 'ssh-add', 'ssh-keygen', 'ssh'].map((t) => t + EXE)

export type { SftpSource }

export interface SftpLocation {
  path: string
  source: SftpSource
}

function systemRoot(env: NodeJS.ProcessEnv): string {
  return env.SystemRoot || env.windir || 'C:\\Windows'
}

function sameDir(a: string, b: string): boolean {
  const clean = (p: string): string => normalize(p).replace(/[\\/]+$/, '').toLowerCase()
  return clean(a) === clean(b)
}

/** A full local path (`C:\...`) or a UNC one (`\\server\share\...`): never relative to the working directory. */
function isFullPath(p: string): boolean {
  if (process.platform !== 'win32') return p.startsWith('/')
  return /^[a-zA-Z]:[\\/]/.test(p) || /^\\\\[^\\]/.test(p)
}

function isFile(p: string): boolean {
  try {
    return statSync(p).isFile()
  } catch {
    return false
  }
}

/**
 * The OpenSSH builds that Git for Windows, MSYS2 and Cygwin ship sit beside their runtime DLL, and their ssh-agent
 * runs as a plain process on a socket file. Microsoft's Win32-OpenSSH has no such DLL: its sftp talks to the Windows
 * ssh-agent service, which SFTP GUI leaves to the user.
 */
export function runsOwnAgent(dir: string): boolean {
  return existsSync(join(dir, 'msys-2.0.dll')) || existsSync(join(dir, 'cygwin1.dll'))
}

/** The agent tools missing from an OpenSSH folder. */
export function missingAgentTools(dir: string): string[] {
  return AGENT_TOOLS.filter((t) => !isFile(join(dir, t)))
}

/**
 * Why an OpenSSH folder chosen in Settings cannot be used, or null when it can. It must hold sftp; an MSYS2/Cygwin
 * build must also hold the tools that unlock a key with a passphrase, so that adding one to a key keeps working.
 */
export function checkOpenSshFolder(dir: string): string | null {
  if (/[\x00-\x1f\x7f]/.test(dir)) return 'The OpenSSH folder in Settings contains control characters'
  if (!/^[a-zA-Z]:[\\/]/.test(dir)) {
    return `The OpenSSH folder in Settings must be a full path such as C:\\Program Files\\Git\\usr\\bin, not "${dir}"`
  }
  let isDir = false
  try {
    isDir = statSync(dir).isDirectory()
  } catch {
    // missing
  }
  if (!isDir) return `The OpenSSH folder in Settings does not exist: ${dir}`
  if (!isFile(join(dir, 'sftp' + EXE))) return `The OpenSSH folder in Settings has no sftp${EXE}: ${dir}`
  if (runsOwnAgent(dir)) {
    const missing = missingAgentTools(dir)
    if (missing.length > 0) {
      return `The OpenSSH folder in Settings (${dir}) has no ${missing.join(', ')}, which SFTP GUI needs to unlock a key with a passphrase`
    }
  }
  return null
}

function builtInDir(env: NodeJS.ProcessEnv): string {
  return join(systemRoot(env), 'System32', 'OpenSSH')
}

/**
 * Every sftp in PATH, in PATH order, read in-process: no `where` (which looks in the working folder first) and no
 * child process. Empty and relative entries are skipped. Windows' built-in OpenSSH is returned apart.
 */
function sftpOnPath(env: NodeJS.ProcessEnv): { others: string[]; builtIn: string | null } {
  const builtIn = builtInDir(env)
  const others: string[] = []
  let builtInFound: string | null = null
  for (const raw of (env.PATH ?? '').split(delimiter)) {
    const entry = raw.trim().replace(/^"(.*)"$/, '$1')
    if (!entry || !isFullPath(entry)) continue
    const candidate = join(entry, 'sftp' + EXE)
    if (!isFile(candidate)) continue
    if (sameDir(entry, builtIn)) builtInFound ??= candidate
    else if (!others.some((p) => sameDir(p, candidate))) others.push(candidate)
  }
  return { others, builtIn: builtInFound }
}

/** Where Win32-OpenSSH is usually installed. Git for Windows' is never picked automatically. */
function installFolders(env: NodeJS.ProcessEnv): string[] {
  const programFiles = env.ProgramFiles || 'C:\\Program Files'
  const programFilesX86 = env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)'
  return [join(programFiles, 'OpenSSH', 'sftp.exe'), join(programFilesX86, 'OpenSSH', 'sftp.exe')]
}

/**
 * The sftp to use. With an OpenSSH folder set in Settings, that folder's, or a clear error: never a silent
 * fallback. Automatic: the first sftp in PATH other than Windows' built-in one; else an installed Win32-OpenSSH
 * (`C:\Program Files\OpenSSH`, which may be newer than the built-in one even when only the built-in one is in PATH);
 * else the built-in one. `env` (PATH, SystemRoot, ProgramFiles) is the process's own except in tests.
 */
export function locateSftp(opensshDir: string | null, env: NodeJS.ProcessEnv = process.env): SftpLocation {
  if (opensshDir) {
    const problem = checkOpenSshFolder(opensshDir)
    if (problem) throw new Error(problem)
    return { path: join(opensshDir, 'sftp' + EXE), source: 'setting' }
  }
  const onPath = sftpOnPath(env)
  if (onPath.others[0]) return { path: onPath.others[0], source: 'path' }
  if (process.platform === 'win32') {
    const installed = installFolders(env).find(isFile)
    if (installed) return { path: installed, source: 'install-folder' }
  }
  if (onPath.builtIn) return { path: onPath.builtIn, source: 'path' }
  const builtIn = join(builtInDir(env), 'sftp' + EXE)
  if (process.platform === 'win32' && isFile(builtIn)) return { path: builtIn, source: 'install-folder' }
  throw new Error('sftp.exe not found: install OpenSSH, or choose its folder in Settings')
}
