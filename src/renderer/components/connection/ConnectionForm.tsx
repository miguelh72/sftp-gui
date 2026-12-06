import { useState, useEffect, useRef, useCallback } from 'react'
import { Loader2, ArrowRight, KeyRound } from 'lucide-react'
import { api } from '../../lib/api'
import { HOST_RE, aliasUsable, connectTarget, portToSend } from '../../lib/connect-target'
import type { HostInfo, ConnectionConfig, HostKeyInfo, KeyInfo, OfferedKey } from '../../types'

interface Props {
  selectedHost: HostInfo | null
  connecting: boolean
  disabled: boolean
  onConnect: (config: ConnectionConfig) => void
}

// The same check main applies (schemas.ts): only then is a target worth asking ssh about
const USER_RE = /^[a-zA-Z0-9._][a-zA-Z0-9._\-]*$/

// The select's value for a saved key that can no longer be used (a key path is always a full path, never this)
const SAVED_UNUSABLE = '<saved key that cannot be used>'

const ipcMessage = (err: unknown): string => String(err).replace(/^Error: Error invoking remote method '[^']*': (Error: )?/, '')

/** What key information is asked for: a target as sftp would get it */
interface Target {
  host: string
  port: number | null
  username: string | null
}

const sameTarget = (a: Target | null, b: Target | null): boolean => JSON.stringify(a) === JSON.stringify(b)

function samePath(a: string, b: string): boolean {
  return a.replace(/\\/g, '/').toLowerCase() === b.replace(/\\/g, '/').toLowerCase()
}

/** What will happen about this key's passphrase at connect, as main decided it (the same rule the sign-in uses) */
function passphraseText(key: KeyInfo, info: HostKeyInfo): string {
  if (key.passphrase === 'no') return 'passphrase: none'
  if (key.passphrase === 'unknown') return 'passphrase: unknown (this OpenSSH cannot read the key)'
  if (info.willAsk.some(p => samePath(p, key.path))) {
    const others = info.willAsk.filter(p => !samePath(p, key.path)).map(p => p.split(/[\\/]/).pop())
    return `passphrase: yes, asked once per launch${others.length ? ` (with ${others.join(', ')})` : ''}`
  }
  return info.passphraseReason ? `passphrase: yes; ${info.passphraseReason}` : 'passphrase: yes'
}

function keyLabel(key: KeyInfo): string {
  const parts = [key.type, key.comment && key.comment !== 'no comment' ? key.comment : ''].filter(Boolean)
  return `${key.name} (${parts.length ? parts.join(', ') : 'encrypted, no .pub'})`
}

/** The key files ssh will try, in order; without IdentitiesOnly an agent's keys are tried too, ahead of the files it lacks */
function offeredText(info: HostKeyInfo): string {
  const label = (k: OfferedKey): string =>
    `${k.name} (${k.source === 'chosen' ? 'chosen' : k.source === 'config' ? 'from ~/.ssh/config' : "ssh's default"})`
  const files = info.offered.length === 0 ? 'none found' : info.offered.map(label).join(', then ')
  const agent = info.agentKeysTried ? '; keys held by an ssh-agent are tried too, before any of these the agent does not hold' : ''
  return `Key files ssh will try: ${files}${agent}`
}

export function ConnectionForm({ selectedHost, connecting, disabled, onConnect }: Props) {
  const [host, setHost] = useState('')
  // Empty = not passed; a row's port is shown but only a typed port is passed (see portToSend)
  const [port, setPort] = useState('')
  const [portEdited, setPortEdited] = useState(false)
  const [username, setUsername] = useState('')
  // The target the key information is about: set when a row is picked or a field is left (or Enter), never while
  // typing. `ssh -G` reads the user's config (a `Match exec` runs, CanonicalizeHostname looks names up), so it is
  // not run for half-typed names.
  const [committed, setCommitted] = useState<Target | null>(null)
  // For display only: what ssh offers for this target and the key chosen for it. Main applies the saved choice
  // itself at connect, so a quick Connect never uses another host's key.
  const [keyInfo, setKeyInfo] = useState<HostKeyInfo | null>(null)
  const [keyError, setKeyError] = useState<string | null>(null)
  // A key just picked, shown until main has saved it and answered (undefined: none pending; null: the default)
  const [pendingChoice, setPendingChoice] = useState<string | null | undefined>(undefined)
  const pendingSave = useRef<Promise<unknown>>(Promise.resolve())
  const committedRef = useRef<Target | null>(null)
  const request = useRef(0)
  const lastAsked = useRef(0)
  const choice = useRef(0)
  const fields = useRef({ host, port, portEdited, username })
  fields.current = { host, port, portEdited, username }

  const targetOf = (h: string, p: string, pEdited: boolean, u: string): Target | null => {
    const { port: sent, error } = portToSend(p, pEdited)
    if (!h || !HOST_RE.test(h) || error) return null
    return { host: h, port: sent, username: u && USER_RE.test(u) ? u : null }
  }
  const commit = (t: Target | null): void => setCommitted(prev => (sameTarget(prev, t) ? prev : t))
  const commitFields = (): void => {
    const f = fields.current
    commit(targetOf(f.host, f.port, f.portEdited, f.username))
  }

  /** Asks main again for the committed target; only the newest answer is shown, and only when it changed. */
  const refresh = useCallback((t: Target | null = committedRef.current): Promise<void> => {
    if (!t) return Promise.resolve()
    const id = ++request.current
    lastAsked.current = Date.now()
    return api
      .getHostKeyInfo(t)
      .then(info => {
        if (id !== request.current) return
        setKeyInfo(prev => (prev && JSON.stringify(prev) === JSON.stringify(info) ? prev : info))
        setKeyError(null)
      })
      .catch(err => {
        if (id === request.current) setKeyError(ipcMessage(err))
      })
  }, [])

  useEffect(() => {
    if (!selectedHost) return
    const target = connectTarget(selectedHost)
    const p = String(selectedHost.port)
    setHost(target)
    setPort(p)
    setPortEdited(false)
    if (selectedHost.user) {
      setUsername(selectedHost.user)
      commit(targetOf(target, p, false, selectedHost.user))
      return
    }
    commit(targetOf(target, p, false, fields.current.username))
    // remembered by the connect target; an alias may have been remembered by its HostName before 0.3.1
    api.getRememberedUser(target).then(async u => {
      const user = u ?? (target !== selectedHost.hostname ? await api.getRememberedUser(selectedHost.hostname) : undefined)
      if (!user || fields.current.host !== target) return
      setUsername(user)
      commit(targetOf(target, p, false, user))
    })
  }, [selectedHost])

  // A new target: its own answer, error and selection. Another host's answer is dropped at once; for the same host
  // (another user or port) the old answer stays until the new one arrives, so the block does not flicker.
  useEffect(() => {
    const previous = committedRef.current
    committedRef.current = committed
    choice.current++
    setPendingChoice(undefined)
    setKeyError(null)
    if (!committed) {
      request.current++
      setKeyInfo(null)
      return
    }
    if (!previous || previous.host.toLowerCase() !== committed.host.toLowerCase()) setKeyInfo(null)
    void refresh(committed)
  }, [committed, refresh])

  // Opening the list asks again, once (focus and mousedown both come with a click)
  const refreshForList = (): void => {
    if (Date.now() - lastAsked.current > 1000) void refresh()
  }

  // A key file may have changed while the app was in the background (ssh-keygen -p, a new key): ask again
  useEffect(() => {
    const onFocus = (): void => void refresh()
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [refresh])

  const changeHost = (value: string): void => {
    setHost(value)
    // A row's port no longer applies to another host: blank it rather than show a port that is not used
    if (!portEdited) setPort('')
  }

  const { port: sentPort, error: portError } = portToSend(port, portEdited)

  const chooseKey = (value: string): void => {
    const t = committedRef.current
    if (!t || value === SAVED_UNUSABLE) return
    const keyPath = value || null
    const id = ++choice.current
    setPendingChoice(keyPath)
    setKeyError(null)
    const save = api
      .setHostKey(t.host, keyPath)
      .then(() => refresh(t))
      .catch(err => {
        if (id === choice.current) setKeyError(ipcMessage(err))
      })
      .finally(() => {
        if (id === choice.current) setPendingChoice(undefined)
      })
    pendingSave.current = save
  }

  const aliasNote = !!selectedHost && selectedHost.source === 'ssh-config' && host === connectTarget(selectedHost)
  const aliasFallback = aliasNote && !!selectedHost && !aliasUsable(selectedHost)
  // The key block is about the committed host; while another host is being typed it is not shown
  const info = keyInfo && committed && committed.host === host ? keyInfo : null
  const shownChoice = pendingChoice !== undefined ? pendingChoice : (info?.chosen ?? null)
  const brokenSaved = !!info?.savedKey && pendingChoice === undefined
  const shownKey = !info || brokenSaved
    ? null
    : shownChoice
      ? (info.keys.find(k => samePath(k.path, shownChoice)) ?? null)
      : info.resolved
  const selectValue = brokenSaved ? SAVED_UNUSABLE : (shownChoice ?? '')

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    commitFields()
    if (!host || !username || portError) return
    await pendingSave.current // a key just picked is saved before main reads it at connect
    onConnect({ host, port: sentPort, username })
  }

  return (
    <form onSubmit={handleSubmit} className="space-y-4">
      <div className="grid grid-cols-[1fr_80px] gap-3">
        <div>
          <label className="text-xs text-muted-foreground mb-1 block">Host</label>
          <input
            type="text"
            value={host}
            onChange={e => changeHost(e.target.value)}
            onBlur={commitFields}
            placeholder="hostname, IP or ~/.ssh/config alias"
            className="w-full rounded-lg border border-border bg-card px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-ring"
          />
          {aliasNote && selectedHost && !aliasFallback && (
            <p className="mt-1 text-xs text-muted-foreground">
              ~/.ssh/config host{selectedHost.hostname !== selectedHost.name ? ` (${selectedHost.hostname})` : ''}: its settings apply
            </p>
          )}
          {aliasFallback && selectedHost && (
            <p className="mt-1 text-xs text-amber-400 break-all">
              ~/.ssh/config host "{selectedHost.name}" has characters SFTP GUI does not pass to sftp, so this connects to its
              HostName: only the Host blocks that match {selectedHost.hostname} apply, not "{selectedHost.name}"
            </p>
          )}
        </div>
        <div>
          <label className="text-xs text-muted-foreground mb-1 block">Port</label>
          <input
            type="text"
            value={port}
            onChange={e => {
              setPort(e.target.value)
              setPortEdited(true)
            }}
            onBlur={commitFields}
            placeholder="default"
            title="Empty: the port from ~/.ssh/config, or 22"
            className={`w-full rounded-lg border bg-card px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-ring ${portError ? 'border-red-500' : 'border-border'}`}
          />
        </div>
      </div>
      {portError && <p className="text-xs text-red-400">{portError}</p>}

      <div>
        <label className="text-xs text-muted-foreground mb-1 block">Username</label>
        <input
          type="text"
          value={username}
          onChange={e => setUsername(e.target.value)}
          onBlur={commitFields}
          placeholder="username"
          className="w-full rounded-lg border border-border bg-card px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-ring"
        />
      </div>

      {info && (
        <div className="space-y-1">
          <label className="text-xs text-muted-foreground mb-1 flex items-center gap-1.5">
            <KeyRound className="h-3.5 w-3.5" />
            Key
          </label>
          <select
            value={selectValue}
            onChange={e => chooseKey(e.target.value)}
            // the key files may have changed since the last answer: ask again as the list is opened
            onFocus={refreshForList}
            onMouseDown={refreshForList}
            className="w-full rounded-lg border border-border bg-card px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-ring"
          >
            <option value="">
              Default (ssh decides){info.resolved ? `: ${info.resolved.name}` : ''}
            </option>
            {brokenSaved && info.savedKey && (
              <option value={SAVED_UNUSABLE} disabled>
                {info.savedKey.split(/[\\/]/).pop()} (cannot be used)
              </option>
            )}
            {info.keys.map(k => (
              <option key={k.path} value={k.path}>
                {keyLabel(k)}
              </option>
            ))}
          </select>
          {brokenSaved ? (
            <div className="space-y-1 text-xs text-red-400">
              <p className="break-all">
                The key saved for this host cannot be used, so connecting fails until you change it: {info.savedKeyError}
              </p>
              <button
                type="button"
                onClick={() => chooseKey('')}
                className="rounded border border-red-400/50 px-2 py-0.5 text-red-300 hover:bg-red-400/10"
              >
                Use default (ssh decides)
              </button>
            </div>
          ) : shownKey ? (
            <p className="text-xs text-muted-foreground break-all">
              {shownKey.path} · {shownKey.fingerprint || 'fingerprint unknown until unlocked (no .pub)'} ·{' '}
              {pendingChoice !== undefined ? 'saving...' : passphraseText(shownKey, info)}
            </p>
          ) : (
            <p className="text-xs text-muted-foreground">{info.resolvedNote ?? 'No key found'}</p>
          )}
          {/* The truth about what sftp will offer: ssh still adds the host block's IdentityFiles after a chosen key */}
          {!brokenSaved && pendingChoice === undefined && (
            <p className="text-xs text-muted-foreground break-all">{offeredText(info)}</p>
          )}
        </div>
      )}
      {keyError && <p className="text-xs text-red-400">{keyError}</p>}

      <button
        type="submit"
        disabled={disabled || connecting || !host || !username || !!portError}
        className="flex w-full items-center justify-center gap-2 rounded-lg bg-primary px-4 py-2.5 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-50 disabled:cursor-not-allowed"
      >
        {connecting ? (
          <>
            <Loader2 className="h-4 w-4 animate-spin" />
            Connecting...
          </>
        ) : (
          <>
            Connect
            <ArrowRight className="h-4 w-4" />
          </>
        )}
      </button>
    </form>
  )
}
