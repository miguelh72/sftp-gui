import { useState, useEffect } from 'react'
import { Settings } from 'lucide-react'
import { Modal } from './Modal'
import { api } from '../../lib/api'
import type { HiddenHost } from '../../types'

interface Props {
  open: boolean
  onClose: () => void
  /** Called after the settings were saved */
  onSaved?: () => void
  /** Called after a hidden host was unhidden (at once, not on Save) */
  onHostsChanged?: () => void
}

export function SettingsModal({ open, onClose, onSaved, onHostsChanged }: Props) {
  const [maxConcurrent, setMaxConcurrent] = useState(6)
  const [cancelCleanup, setCancelCleanup] = useState<'remove-partial' | 'remove-all'>('remove-partial')
  const [opensshDir, setOpensshDir] = useState('')
  const [hiddenHosts, setHiddenHosts] = useState<HiddenHost[]>([])
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [hiddenError, setHiddenError] = useState<string | null>(null)

  useEffect(() => {
    if (!open) return
    setError(null)
    setHiddenError(null)
    api.getSettings().then(s => {
      setMaxConcurrent(s.maxConcurrentTransfers)
      setCancelCleanup(s.cancelCleanup)
      setOpensshDir(s.opensshDir ?? '')
    })
    api.getHiddenHosts().then(setHiddenHosts, err => setHiddenError(`Could not read the hidden hosts: ${String(err)}`))
  }, [open])

  const unhide = async (host: HiddenHost): Promise<void> => {
    setHiddenError(null)
    try {
      await api.unhideHost(host)
      onHostsChanged?.()
      setHiddenHosts(await api.getHiddenHosts())
    } catch (err) {
      setHiddenError(`Could not unhide ${host.name}: ${String(err).replace(/^Error: Error invoking remote method '[^']*': (Error: )?/, '')}`)
    }
  }

  const handleSave = async () => {
    setSaving(true)
    setError(null)
    try {
      await api.setSettings({
        maxConcurrentTransfers: maxConcurrent,
        cancelCleanup,
        opensshDir: opensshDir.trim() || null
      })
      onSaved?.()
      onClose()
    } catch (err) {
      // Electron prefixes errors thrown in the main process; show only what the main process said
      setError(String(err).replace(/^Error: Error invoking remote method '[^']*': (Error: )?/, ''))
    } finally {
      setSaving(false)
    }
  }

  return (
    <Modal open={open} onClose={onClose}>
      <div className="p-5 space-y-4">
        <div className="flex items-center gap-3">
          <Settings className="h-5 w-5 text-primary shrink-0" />
          <h3 className="font-semibold">Settings</h3>
        </div>

        <div className="space-y-2">
          <label className="text-sm text-muted-foreground">
            Max concurrent transfers
          </label>
          <input
            type="number"
            min={1}
            max={10}
            value={maxConcurrent}
            onChange={e => {
              const v = parseInt(e.target.value, 10)
              if (v >= 1 && v <= 10) setMaxConcurrent(v)
            }}
            className="w-full rounded-lg border border-border bg-zinc-800 px-3 py-2 text-sm text-foreground focus:outline-none focus:ring-1 focus:ring-primary"
          />
          <p className="text-xs text-zinc-500">
            Number of simultaneous sftp sessions for file transfers (1–10)
          </p>
        </div>

        <div className="space-y-2">
          <label className="text-sm text-muted-foreground">
            On cancel
          </label>
          <select
            value={cancelCleanup}
            onChange={e => {
              const v = e.target.value
              if (v === 'remove-partial' || v === 'remove-all') setCancelCleanup(v)
            }}
            className="w-full rounded-lg border border-border bg-zinc-800 px-3 py-2 text-sm text-foreground focus:outline-none focus:ring-1 focus:ring-primary"
          >
            <option value="remove-partial">Keep completed files</option>
            <option value="remove-all">Remove all files</option>
          </select>
          <p className="text-xs text-zinc-500">
            When cancelling a folder transfer, keep already-completed files or remove everything
          </p>
        </div>

        <div className="space-y-2">
          <label className="text-sm text-muted-foreground">
            OpenSSH folder
          </label>
          <input
            type="text"
            value={opensshDir}
            placeholder="Automatic: the first sftp.exe in PATH"
            spellCheck={false}
            onChange={e => setOpensshDir(e.target.value)}
            className="w-full rounded-lg border border-border bg-zinc-800 px-3 py-2 text-sm text-foreground placeholder:text-zinc-500 focus:outline-none focus:ring-1 focus:ring-primary"
          />
          <p className="text-xs text-zinc-500">
            The folder whose sftp.exe SFTP GUI runs, e.g. C:\Program Files\Git\usr\bin for Git for Windows' OpenSSH. Empty means automatic. Applies from the next connection.
          </p>
        </div>

        <div className="space-y-2">
          <label className="text-sm text-muted-foreground">
            Hidden hosts
          </label>
          {hiddenHosts.length === 0 ? (
            <p className="text-xs text-zinc-500">None. Hide a host with the trash icon on its row.</p>
          ) : (
            <ul className="max-h-32 space-y-1 overflow-y-auto">
              {hiddenHosts.map(h => (
                <li
                  key={`${h.source}:${h.name}:${h.port}`}
                  className="flex items-center justify-between gap-2 rounded-lg bg-zinc-800 px-3 py-1.5 text-sm"
                >
                  <span className="truncate">
                    {h.name}
                    {h.hostname !== h.name ? ` (${h.hostname})` : ''}
                    {h.port !== 22 ? `:${h.port}` : ''}
                    <span className="ml-2 text-xs text-zinc-500">{h.source === 'ssh-config' ? 'config' : 'known'}</span>
                  </span>
                  <button
                    type="button"
                    onClick={() => void unhide(h)}
                    className="shrink-0 rounded px-2 py-0.5 text-xs text-primary hover:bg-zinc-700"
                  >
                    Unhide
                  </button>
                </li>
              ))}
            </ul>
          )}
          {hiddenError && <p className="text-xs text-red-400 break-all">{hiddenError}</p>}
          <p className="text-xs text-zinc-500">
            Hiding only removes a row from SFTP GUI's list: ~/.ssh/config and ~/.ssh/known_hosts are never changed. A hidden host also comes back when you connect to it by typing its name.
          </p>
        </div>

        {error && (
          <p className="rounded-lg bg-destructive/10 border border-destructive/20 px-3 py-2 text-xs text-red-400">
            {error}
          </p>
        )}

        <div className="flex gap-3 justify-end pt-1">
          <button
            onClick={onClose}
            className="rounded-lg border border-border px-4 py-2 text-sm hover:bg-accent transition-colors"
          >
            Cancel
          </button>
          <button
            onClick={handleSave}
            disabled={saving}
            className="rounded-lg bg-primary px-4 py-2 text-sm font-medium text-white hover:bg-primary/90 transition-colors disabled:opacity-50"
          >
            Save
          </button>
        </div>
      </div>
    </Modal>
  )
}
