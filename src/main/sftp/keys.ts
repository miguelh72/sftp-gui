import { createHash } from 'crypto'
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'fs'
import { dirname, join, normalize, sep } from 'path'
import { homedir } from 'os'
import { runsOwnAgent } from './binary-finder'
import { configIdentityFiles } from './ssh-config-reader'
import { identityFilesFor, keyListingResult, keyState, msysHome, type KeyState, type SshQuery } from './ssh-tools'
import { passphrasePreview } from './agent'
import type { KeyInfo, HostKeyInfo, OfferedKey } from './types'

/**
 * The keys shown on the connection screen. Everything comes from the OpenSSH next to the sftp in use, the same way
 * agent.ts resolves keys for the sign-in, so the screen and the sign-in agree. A private key's contents are never
 * read or shown by SFTP GUI: `ssh-keygen -l` reads the public part, `ssh-keygen -y -P ""` only says whether a
 * passphrase is needed.
 */
export type { KeyInfo, HostKeyInfo }

/** The ~/.ssh folders the sftp in use can mean: the Windows profile's, and an MSYS2/Cygwin build's HOME. */
export function sshDirs(sftpPath: string): string[] {
  const dirs = [join(homedir(), '.ssh')]
  if (runsOwnAgent(dirname(sftpPath))) dirs.push(join(msysHome(), '.ssh'))
  const unique: string[] = []
  for (const d of dirs) {
    if (!unique.some((u) => u.toLowerCase() === d.toLowerCase())) unique.push(d)
  }
  return unique
}

function real(p: string): string {
  return realpathSync.native(p)
}

/** Files in ~/.ssh that are never private keys */
const NOT_KEYS = /^(config|known_hosts2?(\.old)?|authorized_keys2?|allowed_signers|environment|rc)$/i

/** The identity files ssh tries by default, listed even without a .pub beside them */
const DEFAULT_KEYS = /^id_(rsa|ecdsa|ecdsa_sk|ed25519|ed25519_sk|xmss|dsa)$/i

/** `%` is a token and `${...}` an environment variable to ssh in a `-i` path: such a path would not mean itself */
function expandable(p: string): string | null {
  if (p.includes('%')) return '%'
  if (p.includes('$')) return '$'
  return null
}

/**
 * A chosen key path, checked before it is saved or used: no control characters, no `%` or `$` (ssh would expand them
 * in `-i`), an existing regular file inside the user's ~/.ssh (after resolving links), not a .pub and not one of
 * ~/.ssh's other files. Returns the resolved path, or throws why not. `validateKeyFile` also asks ssh-keygen.
 */
export function validateKeyPath(sftpPath: string, p: string): string {
  if (/[\x00-\x1f\x7f]/.test(p)) throw new Error('The key path contains control characters')
  const bad = expandable(p)
  if (bad) throw new Error(`The key path contains '${bad}', which ssh would expand: ${p}`)
  if (!/^[a-zA-Z]:[\\/]/.test(p)) throw new Error(`The key path must be a full path: ${p}`)
  let resolved: string
  try {
    resolved = real(p)
  } catch {
    throw new Error(`The key file does not exist: ${p}`)
  }
  if (!statSync(resolved).isFile()) throw new Error(`The key is not a file: ${p}`)
  const name = resolved.split(/[\\/]/).pop() ?? ''
  if (/\.pub$/i.test(name)) throw new Error(`Choose the private key, not its .pub: ${p}`)
  if (NOT_KEYS.test(name)) throw new Error(`${name} is not a key: ${p}`)
  const badResolved = expandable(resolved)
  if (badResolved) throw new Error(`The key path contains '${badResolved}', which ssh would expand: ${resolved}`)
  const inside = sshDirs(sftpPath).some((d) => {
    if (!existsSync(d)) return false
    const root = real(d)
    return resolved.toLowerCase().startsWith((root.endsWith(sep) ? root : root + sep).toLowerCase())
  })
  if (!inside) throw new Error(`The key must be in your .ssh folder: ${p}`)
  return resolved
}

/** validateKeyPath, and ssh-keygen must read the file itself as a private key (with or without a passphrase). */
export async function validateKeyFile(sftpPath: string, p: string): Promise<string> {
  const resolved = validateKeyPath(sftpPath, p)
  const { info, why } = await describeKey(dirname(sftpPath), resolved)
  if (!info) throw new Error(`${why}: ${p}`)
  return resolved
}

interface Described {
  info: KeyInfo | null
  state: KeyState
  /** Why there is no info */
  why: string
}

// ssh-keygen per key costs ~100 ms with an MSYS build: remember each key's description until the file changes. A
// run that could not start or timed out is never remembered.
const keyCache = new Map<string, { stamp: string; value: Described }>()

/**
 * What identifies a key file's version: size, times and file id of the key and its .pub, and the .pub's contents
 * (a public key, cheap to hash). The private key's bytes are never read.
 */
function stampOf(path: string): string {
  const s = (p: string): string => {
    try {
      const st = statSync(p)
      return `${st.size}:${st.mtimeMs}:${st.ctimeMs}:${st.ino}`
    } catch {
      return '-'
    }
  }
  let pubHash = '-'
  try {
    pubHash = createHash('sha256').update(readFileSync(path + '.pub')).digest('hex')
  } catch {
    // no .pub
  }
  return `${s(path)}|${s(path + '.pub')}|${pubHash}`
}

const TOOL_FAILED = 'ssh-keygen could not run, so SFTP GUI could not check the key'

async function describeKey(dir: string, path: string): Promise<Described> {
  const cacheKey = `${dir}|${path}`.toLowerCase()
  const stamp = stampOf(path)
  const cached = keyCache.get(cacheKey)
  if (cached && cached.stamp === stamp) return cached.value
  // The private file itself decides: a .pub beside a file that is not a key proves nothing
  const state = await keyState(dir, path)
  if (state === 'error') return { info: null, state, why: TOOL_FAILED }
  let value: Described
  if (state === 'unusable') {
    value = { info: null, state, why: 'ssh-keygen does not read this file as a private key' }
  } else {
    // The fingerprint from the .pub, else from the key (an OpenSSH-format key keeps its public part unencrypted;
    // an encrypted PEM or PKCS#8 key without a .pub has no readable fingerprint, and is still a key)
    const fromPub = existsSync(path + '.pub') ? await keyListingResult(dir, path + '.pub') : null
    const fromKey = fromPub?.listing ? null : await keyListingResult(dir, path)
    const listing = fromPub?.listing ?? fromKey?.listing ?? null
    if (!listing && (fromPub?.failed || fromKey?.failed)) return { info: null, state: 'error', why: TOOL_FAILED }
    const name = path.split(/[\\/]/).pop() ?? path
    value = {
      info: {
        path,
        name,
        type: listing?.type ?? '',
        bits: listing?.bits ?? 0,
        fingerprint: listing?.fingerprint ?? '',
        comment: listing?.comment ?? '',
        passphrase: state === 'locked' ? 'yes' : 'no'
      },
      state,
      why: ''
    }
  }
  keyCache.set(cacheKey, { stamp, value })
  return value
}

/**
 * Usable private keys: files in ~/.ssh with a .pub sibling or one of ssh's default names, plus IdentityFiles from
 * ~/.ssh/config inside ~/.ssh, that ssh-keygen reads as a private key.
 */
export async function listKeys(sftpPath: string): Promise<KeyInfo[]> {
  const dir = dirname(sftpPath)
  const candidates: string[] = []
  const add = (p: string): void => {
    if (!candidates.some((c) => c.toLowerCase() === p.toLowerCase())) candidates.push(p)
  }
  for (const d of sshDirs(sftpPath)) {
    let names: string[] = []
    try {
      names = readdirSync(d)
    } catch {
      continue
    }
    for (const n of names) {
      if (n.toLowerCase().endsWith('.pub') || !(names.includes(n + '.pub') || DEFAULT_KEYS.test(n))) continue
      try {
        add(validateKeyPath(sftpPath, join(d, n)))
      } catch {
        // not a usable key file
      }
    }
  }
  for (const raw of configIdentityFiles()) {
    if (!(raw === '~' || raw.startsWith('~/') || /^[a-zA-Z]:[\\/]/.test(raw)) || /[%$]/.test(raw)) continue
    const p = raw.startsWith('~') ? join(msysHome(), raw.slice(2)) : raw
    try {
      add(validateKeyPath(sftpPath, p))
    } catch {
      // missing, or outside ~/.ssh: not offered
    }
  }
  const keys: KeyInfo[] = []
  for (const p of candidates) {
    const { info } = await describeKey(dir, p)
    if (info) keys.push(info)
  }
  return keys.sort((a, b) => a.name.localeCompare(b.name))
}

function resolvedPath(f: string): string {
  try {
    return real(f)
  } catch {
    return normalize(f)
  }
}

interface Offered {
  offered: Omit<OfferedKey, 'passphrase'>[]
  unresolved: string[]
  /** IdentitiesOnly applies (the Host block's, or a chosen key's): no other agent key is tried */
  identitiesOnly: boolean
}

// ssh -G per committed target: a short cache absorbs repeats (a pick, then the refresh after a save)
const offeredCache = new Map<string, { at: number; value: Offered }>()

/**
 * The key files sftp will offer for this target, in order, as `ssh -G` reports them with the same options sftp
 * gets: a chosen key first, then the Host block's IdentityFiles (`-i` cannot remove those), or ssh's defaults.
 * ⚠️ Without IdentitiesOnly, ssh also tries every key an ssh-agent holds: the listed files the agent holds come
 * first, then the agent's other keys, then the files the agent does not hold (OpenSSH 10.3, `ssh -v`).
 */
export async function offeredKeys(sftpPath: string, target: SshQuery): Promise<Offered> {
  const cacheKey = JSON.stringify([sftpPath, target]).toLowerCase()
  const hit = offeredCache.get(cacheKey)
  if (hit && Date.now() - hit.at < 3000) return hit.value
  const dir = dirname(sftpPath)
  const { entries, unresolved, identitiesOnly } = await identityFilesFor(dir, target)
  const fromConfig = new Set(configIdentityFiles())
  const offered: Omit<OfferedKey, 'passphrase'>[] = []
  for (const e of entries) {
    if (!existsSync(e.file)) continue // ssh skips a missing identity file
    const path = resolvedPath(e.file)
    const chosen = !!target.identityFile && path.toLowerCase() === resolvedPath(target.identityFile).toLowerCase()
    offered.push({
      path,
      name: path.split(/[\\/]/).pop() ?? path,
      source: chosen ? 'chosen' : fromConfig.has(e.raw) ? 'config' : 'default'
    })
  }
  const value = { offered, unresolved, identitiesOnly }
  offeredCache.set(cacheKey, { at: Date.now(), value })
  return value
}

/**
 * The key a connect uses: the one saved for this target (config.json hostKeys), checked again now, or null for
 * "Default (ssh decides)". Main is the authority, so a quick Connect never uses another host's key. Throws with a
 * clear message when the saved key can no longer be used.
 */
export async function keyForConnect(sftpPath: string, host: string, saved: string | null): Promise<string | null> {
  if (!saved) return null
  try {
    return await validateKeyFile(sftpPath, saved)
  } catch (err) {
    throw new Error(
      `The key chosen for ${host} cannot be used (${err instanceof Error ? err.message : String(err)}). Choose another in the Key list, or "Use default".`
    )
  }
}

/** The connection screen's key information for a target, with the key saved for it (config.json hostKeys). */
export async function hostKeyInfo(sftpPath: string, target: SshQuery, saved: string | null): Promise<HostKeyInfo> {
  const dir = dirname(sftpPath)
  const keys = await listKeys(sftpPath)
  let chosen: string | null = null
  let savedKeyError: string | null = null
  if (saved) {
    try {
      chosen = await validateKeyFile(sftpPath, saved)
    } catch (err) {
      // Shown with a way back to the default: every connect fails while this stays saved
      savedKeyError = err instanceof Error ? err.message : String(err)
    }
    if (chosen && !keys.some((k) => k.path.toLowerCase() === (chosen as string).toLowerCase())) {
      const { info } = await describeKey(dir, chosen)
      if (info) keys.push(info)
      keys.sort((a, b) => a.name.localeCompare(b.name))
    }
  }
  let resolved: KeyInfo | null = null
  let resolvedNote: string | null = null
  let offered: OfferedKey[] = []
  let ask: string[] = []
  let passphraseReason: string | null = null
  let agentKeysTried = false
  try {
    // what ssh offers by default (for "Default (ssh decides)"), and with the chosen key
    const byDefault = await offeredKeys(sftpPath, { ...target, identityFile: null })
    const first = byDefault.offered[0]
    if (first) {
      const d = await describeKey(dir, first.path)
      resolved = d.info
      if (!resolved) resolvedNote = `${first.path}: ${d.why}`
    } else {
      resolvedNote = byDefault.unresolved.length
        ? `no key file found; IdentityFile ${byDefault.unresolved.join(', ')} has tokens SFTP GUI cannot resolve`
        : 'none of the key files ssh tries for this host exists'
    }
    const used = chosen ? await offeredKeys(sftpPath, { ...target, identityFile: chosen }) : byDefault
    const states: { file: string; state: KeyState }[] = []
    for (const k of used.offered) {
      const { state } = await describeKey(dir, k.path)
      states.push({ file: k.path, state })
      offered.push({ ...k, passphrase: state === 'locked' ? 'yes' : state === 'open' ? 'no' : 'unknown' })
    }
    const preview = await passphrasePreview(sftpPath, states, !!chosen, used.identitiesOnly)
    ask = preview.ask
    passphraseReason = preview.reason
    agentKeysTried = preview.agentKeysTried
  } catch (err) {
    resolvedNote = err instanceof Error ? err.message : String(err)
    offered = []
  }
  return {
    resolved,
    resolvedNote,
    keys,
    chosen,
    savedKey: savedKeyError ? saved : null,
    savedKeyError,
    offered,
    unlocksInApp: runsOwnAgent(dir),
    willAsk: ask,
    passphraseReason,
    agentKeysTried
  }
}
