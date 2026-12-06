import { Monitor, Trash2 } from 'lucide-react'
import type { HostInfo } from '../../types'

interface Props {
  host: HostInfo
  selected: boolean
  onClick: () => void
  /** Hide this row in the app (never edits ~/.ssh/config or known_hosts) */
  onHide: () => void
}

export function HostEntry({ host, selected, onClick, onHide }: Props) {
  return (
    <div
      role="button"
      tabIndex={0}
      onClick={onClick}
      onKeyDown={e => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          onClick()
        }
      }}
      className={`
        group flex w-full cursor-pointer items-center gap-3 px-4 py-3 text-left text-sm transition-colors
        border-b border-border last:border-b-0
        hover:bg-accent focus:outline-none focus-visible:ring-2 focus-visible:ring-ring
        ${selected ? 'bg-accent' : 'bg-card'}
      `}
    >
      <Monitor className="h-4 w-4 shrink-0 text-muted-foreground" />
      <div className="flex-1 min-w-0">
        <div className="font-medium truncate">{host.name}</div>
        {host.hostname !== host.name && (
          <div className="text-xs text-muted-foreground truncate">{host.hostname}</div>
        )}
      </div>
      {host.user && (
        <span className="text-xs text-muted-foreground">{host.user}</span>
      )}
      {host.port !== 22 && (
        <span className="text-xs text-muted-foreground">:{host.port}</span>
      )}
      <span className={`
        text-[10px] px-1.5 py-0.5 rounded
        ${host.source === 'ssh-config'
          ? 'bg-primary/20 text-primary'
          : 'bg-zinc-700 text-zinc-400'}
      `}>
        {host.source === 'ssh-config' ? 'config' : 'known'}
      </span>
      <button
        type="button"
        title="Hide this host in SFTP GUI"
        aria-label={`Hide ${host.name}`}
        onClick={e => {
          e.stopPropagation()
          onHide()
        }}
        // Enter/Space here hide the host (the button's own click), not select the row
        onKeyDown={e => e.stopPropagation()}
        className="rounded p-1 text-muted-foreground opacity-0 transition-opacity hover:bg-zinc-700 hover:text-red-400 focus:opacity-100 group-hover:opacity-100"
      >
        <Trash2 className="h-3.5 w-3.5" />
      </button>
    </div>
  )
}
