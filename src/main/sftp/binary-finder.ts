import { existsSync } from 'fs'
import { execFileSync } from 'child_process'

// Windows' built-in OpenSSH (8.1 on current releases) has no post-quantum key exchange: used only when there is
// no other OpenSSH
const BUILT_IN = 'C:\\Windows\\System32\\OpenSSH\\sftp.exe'

const KNOWN_LOCATIONS = [
  'C:\\Program Files\\OpenSSH\\sftp.exe',
  'C:\\Program Files (x86)\\OpenSSH\\sftp.exe',
  'C:\\Program Files\\Git\\usr\\bin\\sftp.exe'
]

function onPath(): string[] {
  // `where` lists every match in PATH order (no shell interpretation with execFileSync)
  try {
    const result = execFileSync('where', ['sftp.exe'], { encoding: 'utf-8', timeout: 5000 })
    return result
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line && existsSync(line))
  } catch {
    return [] // not on PATH
  }
}

/**
 * The sftp to use: the first in PATH, so the OpenSSH the user put first wins (Microsoft's Win32-OpenSSH, or the one
 * Git for Windows, MSYS2 or Cygwin ships), then the usual install folders, then Windows' built-in one.
 */
export function findSftpBinary(): string | null {
  const isBuiltIn = (p: string): boolean => p.toLowerCase() === BUILT_IN.toLowerCase()
  const candidates = [...onPath(), ...KNOWN_LOCATIONS.filter((loc) => existsSync(loc))]
  const preferred = candidates.find((p) => !isBuiltIn(p))
  if (preferred) return preferred
  return existsSync(BUILT_IN) ? BUILT_IN : null
}

export function getSftpVersion(binaryPath: string): string | null {
  try {
    // sftp -V writes to stderr and may exit non-zero
    const result = execFileSync(binaryPath, ['-V'], {
      encoding: 'utf-8',
      timeout: 5000,
      stdio: ['pipe', 'pipe', 'pipe']
    })
    return result.trim()
  } catch (err: unknown) {
    // sftp -V often exits non-zero but writes version to stderr
    if (err && typeof err === 'object' && 'stderr' in err) {
      const stderr = (err as { stderr: string }).stderr
      if (stderr) return stderr.trim()
    }
    return null
  }
}

export function findSshBinary(): string | null {
  const sshLocations = [
    'C:\\Program Files\\OpenSSH\\ssh.exe',
    'C:\\Windows\\System32\\OpenSSH\\ssh.exe'
  ]

  for (const loc of sshLocations) {
    if (existsSync(loc)) return loc
  }

  try {
    const result = execFileSync('where', ['ssh.exe'], { encoding: 'utf-8', timeout: 5000 })
    const first = result.trim().split('\n')[0]?.trim()
    if (first && existsSync(first)) return first
  } catch {
    // not on PATH
  }

  return null
}
