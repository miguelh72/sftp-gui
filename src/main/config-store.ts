import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'fs'
import { join } from 'path'
import { app } from 'electron'
import type { AppSettings } from './schemas'

export type { AppSettings }

const DEFAULT_SETTINGS: AppSettings = {
  maxConcurrentTransfers: 6,
  cancelCleanup: 'remove-partial',
  opensshDir: null
}

interface AppConfig {
  rememberedUsers: Record<string, string> // host -> username
  windowState?: {
    width: number
    height: number
    x?: number
    y?: number
    maximized?: boolean
  }
  settings?: AppSettings
}

const DEFAULT_CONFIG: AppConfig = {
  rememberedUsers: {}
}

/**
 * SFTP GUI's data folder: config.json and the agent's socket. It is Electron's userData, which `index.ts` sets to
 * `%APPDATA%\sftp-gui` unless `--user-data-dir` names another; a test sets it with `app.setPath('userData', ...)`.
 */
export function dataDir(): string {
  return app.getPath('userData')
}

function getConfigPath(): string {
  const dir = dataDir()
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  return join(dir, 'config.json')
}

export function loadConfig(): AppConfig {
  try {
    const data = readFileSync(getConfigPath(), 'utf-8')
    return { ...DEFAULT_CONFIG, ...JSON.parse(data) }
  } catch {
    return { ...DEFAULT_CONFIG }
  }
}

export function saveConfig(config: AppConfig): void {
  writeFileSync(getConfigPath(), JSON.stringify(config, null, 2), 'utf-8')
}

export function getRememberedUser(host: string): string | undefined {
  return loadConfig().rememberedUsers[host]
}

export function setRememberedUser(host: string, username: string): void {
  const config = loadConfig()
  config.rememberedUsers[host] = username
  saveConfig(config)
}

export function getWindowState(): AppConfig['windowState'] {
  return loadConfig().windowState
}

export function setWindowState(state: NonNullable<AppConfig['windowState']>): void {
  const config = loadConfig()
  config.windowState = state
  saveConfig(config)
}

export function getSettings(): AppSettings {
  const config = loadConfig()
  const settings = { ...DEFAULT_SETTINGS, ...config.settings }
  // A hand-edited value that is not text means automatic; text is checked by locateSftp, which refuses a bad folder
  if (typeof settings.opensshDir !== 'string' || !settings.opensshDir.trim()) settings.opensshDir = null
  return settings
}

export function setSettings(settings: AppSettings): void {
  const config = loadConfig()
  config.settings = settings
  saveConfig(config)
}
