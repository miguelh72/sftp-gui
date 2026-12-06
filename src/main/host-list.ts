import { getAllHosts, readSshConfig } from './sftp/ssh-config-reader'
import { getHiddenHosts, hiddenHostId, unhideHosts, type HiddenHost } from './config-store'
import { HOST_RE } from './schemas'
import type { HostInfo } from './sftp/types'

/**
 * The host list as shown: ~/.ssh/config hosts and known_hosts entries (one row per machine), minus the rows the
 * user hid. Hiding never edits ~/.ssh/config or ~/.ssh/known_hosts: a known_hosts line holds a trusted host key.
 */
export function visibleHosts(): HostInfo[] {
  const hidden = new Set(getHiddenHosts().map(hiddenHostId))
  return getAllHosts().filter((h) => !hidden.has(hiddenHostId(asHidden(h))))
}

export function asHidden(h: HostInfo): HiddenHost {
  return { source: h.source === 'ssh-config' ? 'ssh-config' : 'known-hosts', name: h.name, hostname: h.hostname, port: h.port }
}

/**
 * What a row connects to: a config row by its alias (by its HostName when the alias holds characters outside
 * HOST_RE), a known_hosts row by its host name. The renderer's connectTarget is the same rule.
 */
function rowTarget(h: HostInfo): string {
  return (h.source === 'ssh-config' && HOST_RE.test(h.name) ? h.name : h.hostname).toLowerCase()
}

/**
 * After a successful connect typed by hand, the hidden rows for that machine come back: matched on the connect
 * target, as the host list's dedupe matches (an alias, or a HostName plus port). Nothing comes back when the target
 * is a visible row's own target (the user picked that row; its hidden siblings stay hidden). Returns the ids
 * unhidden.
 */
export function unhideAfterConnect(host: string, port: number | null): string[] {
  const target = host.toLowerCase()
  const visibleRow = visibleHosts().some((h) => rowTarget(h) === target && (port === null || port === h.port))
  if (visibleRow) return []
  const alias = readSshConfig().find((c) => c.name.toLowerCase() === target)
  const effectivePort = port ?? alias?.port ?? 22
  const machines = new Set([`${target}:${effectivePort}`])
  if (alias && (port === null || port === alias.port)) {
    machines.add(`${alias.name.toLowerCase()}:${alias.port}`)
    machines.add(`${alias.hostname.toLowerCase()}:${alias.port}`)
  }
  const ids = getHiddenHosts()
    .filter((h) => machines.has(`${h.name.toLowerCase()}:${h.port}`) || machines.has(`${h.hostname.toLowerCase()}:${h.port}`))
    .map(hiddenHostId)
  unhideHosts(ids)
  return ids
}
