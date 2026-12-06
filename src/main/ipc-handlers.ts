import { ipcMain, BrowserWindow, dialog } from 'electron'
import { homedir } from 'os'
import { SftpSession } from './sftp/session'
import { visibleHosts, unhideAfterConnect } from './host-list'
import { hostKeyInfo, validateKeyFile, keyForConnect } from './sftp/keys'
import { passphraseEvents, clearDeclined, type PassphraseWindowState } from './sftp/agent'
import { locateSftp, checkOpenSshFolder } from './sftp/binary-finder'
import {
  loadConfig,
  setRememberedUser,
  getRememberedUser,
  getSettings,
  setSettings,
  getHostKey,
  setHostKey,
  getHiddenHosts,
  hideHost,
  unhideHosts,
  hiddenHostId
} from './config-store'
import { listLocalDirectory, listDrives, deleteLocalEntry, findLocalFiles, localExists } from './local-fs'
import { join } from 'path'
import { TransferManager } from './transfers/transfer-manager'
import * as z from 'zod'
import {
  safePathSchema,
  connectionConfigSchema,
  keyQuerySchema,
  keyPathSchema,
  hostSchema,
  hiddenHostSchema,
  appSettingsSchema,
  directionSchema,
  conflictBatchInputSchema,
  skipFilesSchema,
  errorLogContentSchema
} from './schemas'
import type { TransferProgress, ConnectionConfig } from './sftp/types'

/** Convert ZodError to a plain Error with a human-readable message. */
function formatZodError(err: z.ZodError): Error {
  const msg = err.issues.map(i => {
    const path = i.path.length > 0 ? `${i.path.join('.')}: ` : ''
    return `${path}${i.message}`
  }).join('; ')
  return new Error(msg)
}

/** Rethrow ZodErrors as plain Errors with readable messages for IPC. */
function parseOrThrow<T>(schema: { parse: (v: unknown) => T }, value: unknown): T {
  try {
    return schema.parse(value)
  } catch (err) {
    if (err instanceof z.ZodError) throw formatZodError(err)
    throw err
  }
}

// ---

let session: SftpSession | null = null
let transferManager: TransferManager | null = null

function getWindow(): BrowserWindow | null {
  const windows = BrowserWindow.getAllWindows()
  return windows[0] ?? null
}

function sendToRenderer(channel: string, ...args: unknown[]): void {
  getWindow()?.webContents.send(channel, ...args)
}

/**
 * Ends the connection: the transfer sessions one at a time, then the browsing session, each after the previous
 * one's process has exited (ptys exiting together can crash node-pty on Windows; see TransferManager.closeInTurn).
 */
async function endConnection(): Promise<void> {
  const tm = transferManager
  const s = session
  transferManager = null
  session = null
  if (tm) await tm.destroy()
  if (s) await s.close()
}

export function registerIpcHandlers(): void {
  // A passphrase window opened or closed: the renderer shows a notice naming the key (paths and state only)
  passphraseEvents.on('state', (state: PassphraseWindowState) => {
    sendToRenderer('passphrase-window', state)
  })

  // --- Connection ---

  ipcMain.handle('get-hosts', () => {
    return visibleHosts()
  })

  // Hiding a row only records it in config.json: ~/.ssh/config and known_hosts (trusted host keys) are never edited
  ipcMain.handle('hide-host', (_e, raw: unknown) => {
    hideHost(parseOrThrow(hiddenHostSchema, raw))
  })

  ipcMain.handle('unhide-host', (_e, raw: unknown) => {
    unhideHosts([hiddenHostId(parseOrThrow(hiddenHostSchema, raw))])
  })

  ipcMain.handle('get-hidden-hosts', () => {
    return getHiddenHosts()
  })

  // The key the connection screen shows for a target, the usable keys in ~/.ssh, and the one chosen for it
  ipcMain.handle('get-host-key-info', async (_e, raw: unknown) => {
    const query = parseOrThrow(keyQuerySchema, raw)
    const sftpPath = locateSftp(getSettings().opensshDir).path
    return hostKeyInfo(sftpPath, query, getHostKey(query.host))
  })

  ipcMain.handle('set-host-key', async (_e, rawHost: unknown, rawKey: unknown) => {
    const host = parseOrThrow(hostSchema, rawHost)
    const key = parseOrThrow(keyPathSchema, rawKey)
    const sftpPath = locateSftp(getSettings().opensshDir).path
    setHostKey(host, key === null ? null : await validateKeyFile(sftpPath, key))
  })

  ipcMain.handle('get-sftp-info', () => {
    try {
      const location = locateSftp(getSettings().opensshDir)
      return { found: true, path: location.path, source: location.source, error: null }
    } catch (err) {
      return { found: false, path: null, source: null, error: err instanceof Error ? err.message : String(err) }
    }
  })

  ipcMain.handle('get-remembered-user', (_e, host: unknown) => {
    return getRememberedUser(parseOrThrow(safePathSchema,host))
  })

  ipcMain.handle('connect', async (_e, rawConfig: unknown) => {
    const request = parseOrThrow(connectionConfigSchema, rawConfig)

    // An OpenSSH folder set in Settings that cannot be used is an error here, never a silent fallback
    const sftpPath = locateSftp(getSettings().opensshDir).path
    // Main is the authority on the key: the one saved for this target, checked again now (still a key, inside
    // ~/.ssh); every session then offers it first
    const identityFile = await keyForConnect(sftpPath, request.host, getHostKey(request.host))
    const config: ConnectionConfig = { ...request, identityFile }
    // A connect the user starts asks again for a key whose passphrase window was closed before
    clearDeclined()

    await endConnection()

    const current = new SftpSession(sftpPath)
    session = current

    current.on('host-key-prompt', (prompt: string) => {
      sendToRenderer('host-key-prompt', prompt)
    })

    current.on('disconnected', (code: number) => {
      sendToRenderer('disconnected', code)
      // Only when this is still the app's session: an ended one must not clear its successor
      if (session !== current) return
      session = null
      const tm = transferManager
      transferManager = null
      void tm?.destroy()
    })

    await current.connect(config)
    if (session !== current) throw new Error('Connection replaced')
    setRememberedUser(config.host, config.username)
    // A hidden row for this machine comes back once it has been connected to (typed in by hand)
    if (unhideAfterConnect(config.host, config.port).length > 0) sendToRenderer('hosts-changed')

    const settings = getSettings()
    transferManager = new TransferManager(current, config, settings.maxConcurrentTransfers, settings.cancelCleanup)

    const progressEvents = ['queued', 'started', 'progress', 'completed', 'failed', 'cancelled'] as const
    for (const event of progressEvents) {
      transferManager.on(event, (data: TransferProgress) => {
        sendToRenderer('transfer-update', data)
      })
    }

    transferManager.on('session-info', (info: { active: number; max: number }) => {
      sendToRenderer('transfer-session-info', info)
    })

    const cwd = await current.pwd()
    return { connected: true, cwd }
  })

  ipcMain.handle('respond-host-key', (_e, accept: unknown) => {
    if (typeof accept !== 'boolean') throw new Error('Invalid accept value')
    session?.respondToHostKey(accept)
  })

  ipcMain.handle('disconnect', async () => {
    await endConnection()
  })

  // --- Remote FS ---

  ipcMain.handle('remote-ls', async (_e, path: unknown) => {
    if (!session?.isConnected) return null
    try {
      return await session.listDirectory(parseOrThrow(safePathSchema,path))
    } catch {
      // Transient errors during abort/reconnect — return null so polling ignores
      return null
    }
  })

  ipcMain.handle('remote-pwd', async () => {
    if (!session?.isConnected) throw new Error('Not connected')
    return session.pwd()
  })

  ipcMain.handle('remote-mkdir', async (_e, path: unknown) => {
    if (!session?.isConnected) throw new Error('Not connected')
    await session.mkdir(parseOrThrow(safePathSchema,path))
  })

  ipcMain.handle('remote-rm', async (_e, path: unknown) => {
    if (!session?.isConnected) throw new Error('Not connected')
    await session.rm(parseOrThrow(safePathSchema,path))
  })

  ipcMain.handle('remote-rmdir', async (_e, path: unknown) => {
    if (!session?.isConnected) throw new Error('Not connected')
    await session.rmdir(parseOrThrow(safePathSchema,path))
  })

  ipcMain.handle('remote-rename', async (_e, oldPath: unknown, newPath: unknown) => {
    if (!session?.isConnected) throw new Error('Not connected')
    await session.rename(parseOrThrow(safePathSchema,oldPath), parseOrThrow(safePathSchema,newPath))
  })

  // --- Local FS ---

  ipcMain.handle('local-ls', async (_e, path: unknown) => {
    return listLocalDirectory(parseOrThrow(safePathSchema,path))
  })

  ipcMain.handle('local-drives', () => {
    return listDrives()
  })

  ipcMain.handle('local-home', () => {
    return homedir()
  })

  ipcMain.handle('local-delete', async (_e, path: unknown) => {
    await deleteLocalEntry(parseOrThrow(safePathSchema,path))
  })

  // --- Transfer Conflict Check ---

  async function checkConflictsForItem(
    dir: string,
    src: string,
    dest: string,
    name: string
  ): Promise<string[]> {
    if (dir === 'download') {
      // Downloading remote → local: check what exists locally at dest/filename
      const destPath = join(dest, name)
      if (!await localExists(destPath)) return []
      // It exists — check if it's a directory (deep scan) or a file
      const { stat } = await import('fs/promises')
      const stats = await stat(destPath)
      if (stats.isDirectory()) {
        // Deep scan: find all files inside remote source that also exist locally
        if (!session?.isConnected) return [name]
        const remoteFiles = await session.listDirectoryRecursive(src, name)
        const conflicts: string[] = []
        for (const relPath of remoteFiles) {
          const localTarget = join(dest, relPath.replace(/\//g, process.platform === 'win32' ? '\\' : '/'))
          if (await localExists(localTarget)) {
            conflicts.push(relPath)
          }
        }
        return conflicts.length > 0 ? conflicts : [name + '/']
      }
      return [name]
    } else {
      // Uploading local → remote: check what exists remotely at dest/filename
      if (!session?.isConnected) return []
      try {
        const entries = await session.listDirectory(dest)
        const existing = entries.find(e => e.name === name)
        if (!existing) return []
        if (existing.isDirectory) {
          // Deep scan: find all files inside local source that also exist remotely
          const localFiles = await findLocalFiles(src, name)
          const conflicts: string[] = []
          for (const relPath of localFiles) {
            try {
              // Check if file exists by listing parent and finding the name
              const parts = relPath.replace(/\\/g, '/').split('/')
              const fname = parts.pop()!
              const parentPath = dest.endsWith('/')
                ? dest + parts.join('/')
                : dest + '/' + parts.join('/')
              const parentEntries = await session.listDirectory(parentPath)
              if (parentEntries.some(e => e.name === fname)) {
                conflicts.push(relPath.replace(/\\/g, '/'))
              }
            } catch {
              // Remote path doesn't exist — no conflict
            }
          }
          return conflicts.length > 0 ? conflicts : [name + '/']
        }
        return [name]
      } catch {
        return []
      }
    }
  }

  ipcMain.handle('check-transfer-conflicts', async (_e, direction: unknown, sourcePath: unknown, destDir: unknown, filename: unknown) => {
    const dir = parseOrThrow(directionSchema, direction)
    const src = parseOrThrow(safePathSchema,sourcePath)
    const dest = parseOrThrow(safePathSchema,destDir)
    const name = parseOrThrow(safePathSchema,filename)
    return checkConflictsForItem(dir, src, dest, name)
  })

  ipcMain.handle('check-transfer-conflicts-batch', async (_e, direction: unknown, items: unknown) => {
    const dir = parseOrThrow(directionSchema, direction)
    const validated = parseOrThrow(conflictBatchInputSchema, items)
    const results: Array<{ filename: string; conflicts: string[] }> = []
    for (const item of validated) {
      const conflicts = await checkConflictsForItem(dir, item.sourcePath, item.destDir, item.filename)
      results.push({ filename: item.filename, conflicts })
    }
    return results
  })

  // --- Transfers ---

  ipcMain.handle('transfer-download', (_e, remotePath: unknown, localPath: unknown, filename: unknown, rawSkipFiles: unknown) => {
    if (!transferManager) throw new Error('Not connected')
    const validatedSkip = parseOrThrow(skipFilesSchema, rawSkipFiles)
    return transferManager.enqueueDownload(
      parseOrThrow(safePathSchema,remotePath),
      parseOrThrow(safePathSchema,localPath),
      parseOrThrow(safePathSchema,filename),
      validatedSkip
    )
  })

  ipcMain.handle('transfer-upload', (_e, localPath: unknown, remotePath: unknown, filename: unknown, rawSkipFiles: unknown) => {
    if (!transferManager) throw new Error('Not connected')
    const validatedSkip = parseOrThrow(skipFilesSchema, rawSkipFiles)
    return transferManager.enqueueUpload(
      parseOrThrow(safePathSchema,localPath),
      parseOrThrow(safePathSchema,remotePath),
      parseOrThrow(safePathSchema,filename),
      validatedSkip
    )
  })

  ipcMain.handle('transfer-cancel', async (_e, id: unknown) => {
    await transferManager?.cancel(parseOrThrow(safePathSchema,id))
  })

  ipcMain.handle('transfer-retry-failed', (_e, id: unknown) => {
    if (!transferManager) throw new Error('Not connected')
    return transferManager.retryFailed(parseOrThrow(safePathSchema, id))
  })

  ipcMain.handle('transfer-list', () => {
    return transferManager?.getAll() ?? []
  })

  // --- Settings ---

  ipcMain.handle('get-settings', () => {
    return getSettings()
  })

  ipcMain.handle('set-settings', (_e, rawSettings: unknown) => {
    const settings = parseOrThrow(appSettingsSchema, rawSettings)
    if (settings.opensshDir) {
      const problem = checkOpenSshFolder(settings.opensshDir)
      if (problem) throw new Error(problem)
    }
    setSettings(settings)
    if (transferManager) {
      transferManager.setMaxConcurrent(settings.maxConcurrentTransfers)
      transferManager.setCancelCleanup(settings.cancelCleanup)
    }
    return settings
  })

  // --- Error Log ---

  ipcMain.handle('save-error-log', async (_e, rawContent: unknown) => {
    const content = parseOrThrow(errorLogContentSchema, rawContent)
    const win = getWindow()
    if (!win) return false
    const { filePath, canceled } = await dialog.showSaveDialog(win, {
      defaultPath: 'transfer-errors.txt',
      filters: [{ name: 'Text Files', extensions: ['txt'] }]
    })
    if (canceled || !filePath) return false
    const { writeFile } = await import('fs/promises')
    await writeFile(filePath, content, 'utf-8')
    return true
  })
}
