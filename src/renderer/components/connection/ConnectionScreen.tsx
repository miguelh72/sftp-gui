import { useState, useEffect } from 'react'
import { motion } from 'framer-motion'
import { Monitor, AlertCircle, Loader2, Terminal, Settings } from 'lucide-react'
import { SettingsModal } from '../ui/SettingsModal'
import { ConfirmDialog } from '../ui/ConfirmDialog'
import { PassphraseNotice } from '../ui/PassphraseNotice'
import { HostList } from './HostList'
import { ConnectionForm } from './ConnectionForm'
import { HostKeyDialog } from './HostKeyDialog'
import { api } from '../../lib/api'
import type { HostInfo, ConnectionConfig, SftpInfo, PassphraseWindowState } from '../../types'

interface Props {
  hosts: HostInfo[]
  sftpInfo: SftpInfo | null
  connecting: boolean
  error: string | null
  hostKeyPrompt: string | null
  onConnect: (config: ConnectionConfig) => void
  onRespondHostKey: (accept: boolean) => void
  onClearError: () => void
  /** Settings were saved: the sftp in use may have changed */
  onSettingsSaved: () => void
  /** A host was hidden or unhidden: reload the list */
  onHostsChanged: () => void
  /** A passphrase window is open, for these keys */
  passphraseWindow: PassphraseWindowState | null
}

export function ConnectionScreen({
  hosts,
  sftpInfo,
  connecting,
  error,
  hostKeyPrompt,
  onConnect,
  onRespondHostKey,
  onClearError,
  onSettingsSaved,
  onHostsChanged,
  passphraseWindow
}: Props) {
  const [search, setSearch] = useState('')
  const [selectedHost, setSelectedHost] = useState<HostInfo | null>(null)
  const [showSettings, setShowSettings] = useState(false)
  const [hostToHide, setHostToHide] = useState<HostInfo | null>(null)
  const [hideError, setHideError] = useState<string | null>(null)

  const confirmHide = async (): Promise<void> => {
    const h = hostToHide
    setHostToHide(null)
    if (!h) return
    try {
      await api.hideHost({ source: h.source === 'ssh-config' ? 'ssh-config' : 'known-hosts', name: h.name, hostname: h.hostname, port: h.port })
      setHideError(null)
      if (selectedHost && selectedHost.name === h.name && selectedHost.source === h.source) setSelectedHost(null)
      onHostsChanged()
    } catch (err) {
      setHideError(`Could not hide ${h.name}: ${String(err).replace(/^Error: Error invoking remote method '[^']*': (Error: )?/, '')}`)
    }
  }

  const filteredHosts = hosts.filter(h =>
    h.name.toLowerCase().includes(search.toLowerCase()) ||
    h.hostname.toLowerCase().includes(search.toLowerCase())
  )

  return (
    <div className="flex h-screen flex-col items-center justify-center p-8">
      <motion.div
        initial={{ opacity: 0, y: 20 }}
        animate={{ opacity: 1, y: 0 }}
        className="w-full max-w-2xl space-y-6"
      >
        {/* Header */}
        <div className="text-center space-y-2">
          <div className="flex items-center justify-center gap-3">
            <Terminal className="h-8 w-8 text-primary" />
            <h1 className="text-3xl font-bold">SFTP GUI</h1>
          </div>
          <div className="flex items-center justify-center gap-2">
            {sftpInfo && !sftpInfo.found ? (
              <p className="text-sm text-red-400">{sftpInfo.error ?? 'sftp.exe not found: install OpenSSH'}</p>
            ) : (
              <p className="text-muted-foreground text-sm">
                {sftpInfo?.found
                  ? `Using ${sftpInfo.path}${sftpInfo.source === 'setting' ? ' (OpenSSH folder in Settings)' : ''}`
                  : ''}
              </p>
            )}
            <button
              onClick={() => setShowSettings(true)}
              title="Settings"
              className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground transition-colors"
            >
              <Settings className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>

        {/* Error */}
        {error && (
          <motion.div
            initial={{ opacity: 0, height: 0 }}
            animate={{ opacity: 1, height: 'auto' }}
            className="flex items-center gap-2 rounded-lg bg-destructive/10 border border-destructive/20 px-4 py-3 text-sm text-red-400"
          >
            <AlertCircle className="h-4 w-4 shrink-0" />
            <span className="flex-1">{error}</span>
            <button onClick={onClearError} className="text-red-400 hover:text-red-300 font-medium">
              Dismiss
            </button>
          </motion.div>
        )}

        {/* A passphrase window is open: say where to type */}
        {passphraseWindow && <PassphraseNotice state={passphraseWindow} />}

        {/* Host Key Dialog */}
        {hostKeyPrompt && (
          <HostKeyDialog
            prompt={hostKeyPrompt}
            onAccept={() => onRespondHostKey(true)}
            onReject={() => onRespondHostKey(false)}
          />
        )}

        {/* Search */}
        <input
          type="text"
          placeholder="Search hosts..."
          value={search}
          onChange={e => setSearch(e.target.value)}
          className="w-full rounded-lg border border-border bg-card px-4 py-2.5 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring"
        />

        {/* Host List */}
        {filteredHosts.length > 0 && (
          <HostList
            hosts={filteredHosts}
            selectedHost={selectedHost}
            onSelect={setSelectedHost}
            onHide={setHostToHide}
          />
        )}
        {hideError && <p className="text-xs text-red-400">{hideError}</p>}

        {/* Connection Form */}
        <ConnectionForm
          selectedHost={selectedHost}
          connecting={connecting}
          disabled={!sftpInfo?.found}
          onConnect={onConnect}
        />
      </motion.div>
      <SettingsModal
        open={showSettings}
        onClose={() => setShowSettings(false)}
        onSaved={onSettingsSaved}
        onHostsChanged={onHostsChanged}
      />
      <ConfirmDialog
        open={!!hostToHide}
        title="Hide host"
        message={
          hostToHide
            ? `Hide ${hostToHide.name} from this list? Nothing is deleted: ${
                hostToHide.source === 'ssh-config' ? '~/.ssh/config' : '~/.ssh/known_hosts (and its trusted host key)'
              } stays as it is. Unhide it in Settings, or connect to it by typing its name.`
            : ''
        }
        confirmLabel="Hide"
        onConfirm={() => void confirmHide()}
        onCancel={() => setHostToHide(null)}
      />
    </div>
  )
}
