import type { HostInfo } from '../types'

/**
 * The host names SFTP GUI passes to sftp, as main checks them (schemas.ts HOST_RE): letters, digits and
 * `. _ - : [ ] + / = ~`, never a leading `-`, so the target is one argument sftp cannot read as an option.
 */
export const HOST_RE = /^[a-zA-Z0-9._:[\]+/=~][a-zA-Z0-9._\-:[\]+/=~]*$/

/** Whether a ~/.ssh/config Host alias can be passed to sftp as it is. */
export function aliasUsable(host: HostInfo): boolean {
  return host.source === 'ssh-config' && HOST_RE.test(host.name)
}

/**
 * What the Host field connects to for a host picked from the list. A ~/.ssh/config host connects by its alias, so
 * ssh applies its whole Host block (HostName, User, Port, IdentityFile, IdentitiesOnly, KexAlgorithms...); ssh
 * matches Host blocks against the name on the command line, so connecting to the HostName would skip the block.
 * An alias with characters outside HOST_RE (`$`, `,`, `@`, a space, ...) connects by its HostName instead, and the
 * form says so. A known_hosts entry connects by its host name.
 */
export function connectTarget(host: HostInfo): string {
  return aliasUsable(host) ? host.name : host.hostname
}

/**
 * The port to pass to sftp, from the Port field: only a port the user typed. An untouched or empty field passes
 * none (null), so ~/.ssh/config's Port (or 22) applies, exactly as `sftp user@host` without -P. A typed value that
 * is not a port is an error, never silently dropped.
 */
export function portToSend(port: string, edited: boolean): { port: number | null; error: string | null } {
  const text = port.trim()
  if (!edited || text === '') return { port: null, error: null }
  if (!/^\d+$/.test(text)) return { port: null, error: `Port must be a number from 1 to 65535, not "${text}"` }
  const n = Number(text)
  return n >= 1 && n <= 65535 ? { port: n, error: null } : { port: null, error: `Port must be from 1 to 65535, not ${n}` }
}
