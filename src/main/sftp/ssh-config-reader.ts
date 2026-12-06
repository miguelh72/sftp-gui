import { readFileSync, existsSync } from 'fs'
import { join } from 'path'
import { homedir } from 'os'
import SSHConfig, { LineType, type Line } from 'ssh-config'
import type { HostInfo } from './types'

export function readSshConfig(): HostInfo[] {
  const hosts: HostInfo[] = []
  const configPath = join(homedir(), '.ssh', 'config')

  if (!existsSync(configPath)) return hosts

  try {
    const content = readFileSync(configPath, 'utf-8')
    const config = SSHConfig.parse(content)

    for (const section of config) {
      if (section.type !== LineType.DIRECTIVE || section.param.toLowerCase() !== 'host') continue

      // `Host a b` lists several names; patterns (`*`, `?`) and negations (`!x`) are not hosts to connect to
      const values = Array.isArray(section.value) ? section.value.map((v) => String(typeof v === 'object' && v && 'val' in v ? v.val : v)) : String(section.value).split(/\s+/)
      const port = parseInt(findDirective(section, 'Port') || '22', 10)
      if (!Number.isInteger(port) || port < 1 || port > 65535) continue
      const user = findDirective(section, 'User') || undefined
      const identityFile = findDirective(section, 'IdentityFile') || undefined

      for (const name of values) {
        if (!name || name.includes('*') || name.includes('?') || name.startsWith('!')) continue
        // The app connects by this name (the alias), so ssh applies the whole block; HostName is shown beside it
        const hostname = findDirective(section, 'HostName') || name
        hosts.push({ name, hostname, port, user, identityFile, source: 'ssh-config' })
      }
    }
  } catch {
    // Malformed config — skip
  }

  return hosts
}

/** Every IdentityFile value in ~/.ssh/config (any section), as written (`~` and tokens not expanded). */
export function configIdentityFiles(): string[] {
  const configPath = join(homedir(), '.ssh', 'config')
  if (!existsSync(configPath)) return []
  const found: string[] = []
  const walk = (lines: Line[]): void => {
    for (const line of lines) {
      if (line.type !== LineType.DIRECTIVE) continue
      if (line.param.toLowerCase() === 'identityfile') found.push(String(line.value))
      if ('config' in line && Array.isArray(line.config)) walk(line.config)
    }
  }
  try {
    walk(SSHConfig.parse(readFileSync(configPath, 'utf-8')))
  } catch {
    // Malformed config: none
  }
  return found
}

function findDirective(section: Line, param: string): string | null {
  if (!('config' in section) || !Array.isArray(section.config)) return null
  for (const line of section.config) {
    // ssh_config keywords are case-insensitive (HostName, Hostname, hostname)
    if (line.type === LineType.DIRECTIVE && line.param.toLowerCase() === param.toLowerCase()) {
      return String(line.value)
    }
  }
  return null
}

export function readKnownHosts(): HostInfo[] {
  const hosts: HostInfo[] = []
  const knownHostsPath = join(homedir(), '.ssh', 'known_hosts')

  if (!existsSync(knownHostsPath)) return hosts

  try {
    const content = readFileSync(knownHostsPath, 'utf-8')
    const seen = new Set<string>()

    for (const line of content.split('\n')) {
      const trimmed = line.trim()
      if (!trimmed || trimmed.startsWith('#')) continue

      // Skip hashed entries (start with |1|)
      if (trimmed.startsWith('|')) continue

      const hostPart = trimmed.split(/\s+/)[0]
      if (!hostPart) continue

      // Can be comma-separated (e.g., "host,ip")
      for (const entry of hostPart.split(',')) {
        if (entry.startsWith('[')) continue // bracketed IP:port

        const key = entry.toLowerCase()
        if (seen.has(key)) continue
        seen.add(key)

        let hostname = entry
        let port = 22

        // Handle [host]:port format
        const bracketMatch = entry.match(/^\[(.+)\]:(\d+)$/)
        if (bracketMatch) {
          hostname = bracketMatch[1]
          port = parseInt(bracketMatch[2], 10)
        }

        hosts.push({
          name: hostname,
          hostname,
          port,
          source: 'known-hosts'
        })
      }
    }
  } catch {
    // Can't read known_hosts — skip
  }

  return hosts
}

/**
 * The host list: every `~/.ssh/config` host, plus the known_hosts entries that are not one of them. A known_hosts
 * entry whose host and port are a config host's HostName (or alias) is the same machine, so it is hidden: one
 * machine, one row, and that row connects by the alias.
 */
export function getAllHosts(): HostInfo[] {
  const configHosts = readSshConfig()
  const knownHosts = readKnownHosts()

  const byName = new Map<string, HostInfo>()
  const configMachines = new Set<string>()
  for (const h of configHosts) {
    byName.set(h.name.toLowerCase(), h)
    configMachines.add(`${h.hostname.toLowerCase()}:${h.port}`)
    configMachines.add(`${h.name.toLowerCase()}:${h.port}`)
  }

  for (const h of knownHosts) {
    const key = h.name.toLowerCase()
    if (byName.has(key) || configMachines.has(`${h.hostname.toLowerCase()}:${h.port}`)) continue
    byName.set(key, h)
  }

  return Array.from(byName.values()).sort((a, b) => a.name.localeCompare(b.name))
}
