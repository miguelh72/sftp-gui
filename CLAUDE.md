# SFTP GUI

Lightweight Electron + React app that wraps the system's `sftp.exe` binary directly, inheriting OpenSSH 10.0's post-quantum KEX, keys, and config automatically. No bundled SSH library.

## Tech Stack

- Electron 40 + electron-vite 4 (vite 6)
- React 19 + TypeScript
- Tailwind CSS v4 (dark mode only)
- node-pty (pseudo-terminal for sftp interaction)
- framer-motion (animations, toast/list transitions)
- ssh-config (parse ~/.ssh/config — pure JS, no SSH impl)
- zod (IPC input validation schemas)
- strip-ansi, uuid, lucide-react

## Architecture

**SFTP binary communication** via sentinel-based protocol:
1. Spawn `sftp` interactively via `node-pty`
2. Send command to stdin (e.g., `ls -la /path`)
3. Follow with sentinel: `!echo __DONE_<uuid>__`
4. Buffer output until sentinel appears, then parse

**Auth:** Key-based only. The app never types a password or passphrase: a prompt reaching the pty is detected and rejected with an error. A key without a passphrase is read by sftp directly. A key with one is unlocked by `src/main/sftp/agent.ts`, only when the sftp in use is an MSYS2/Cygwin build (Git for Windows' among them: `msys-2.0.dll` or `cygwin1.dll` beside it): the app runs that build's `ssh-agent -D -a <userData>/ssh-agent.sock` for its own lifetime, and on the first connect opens `ssh-add` in a console window of its own (`cmd /d /c start "<title>" /wait`), where the user types the passphrase; every session then gets `SSH_AUTH_SOCK`. `will-quit` kills the agent and removes the socket. With Win32-OpenSSH the Windows ssh-agent service is the user's, and the app adds nothing.
- ⚠️ Never spawn `ssh-add` straight from Node to prompt: its stdin is then Node's (`NUL`), it sees no terminal, never prompts and fails at once. `start /wait` gives it the new console as its keyboard and screen.
- ⚠️ Which default keys have a passphrase is found with `ssh-keygen -y -P "" -f <key>` (succeeds only without one, never prompts); a key needing none never starts the agent, so that setup behaves exactly as before.

**Environment:** `LC_ALL=C` and pty columns=500 for clean, unwrapped English output.

**Binary discovery:** The first `sftp.exe` in PATH (`where sftp.exe`), so the OpenSSH the user put first wins; then `C:\Program Files\OpenSSH`, `C:\Program Files (x86)\OpenSSH` and Git for Windows' `usr\bin`. Windows' built-in `C:\Windows\System32\OpenSSH` (8.1, no post-quantum key exchange) is used only when nothing else is found, even when it comes first in PATH.

**Auto-refresh:** Both panes poll every 1 second via silent background fetches. Polling returns `null` during transient states (abort/reconnect) so the UI keeps showing previous entries instead of flashing empty.

**Concurrent transfers:** Uses a session pool model — up to `maxConcurrentTransfers` (default 6, configurable 1–10 in settings) sftp sessions created lazily and reused across transfers. The main browsing session is never used for transfers. Folder transfers are decomposed into individual file-level work items distributed across pool sessions. Directory structure is created upfront (local via `fs.mkdir`, remote via a pool session) before distributing file work.

**Transfer cancellation:** For the main browsing session: kills the PTY and reconnects transparently. Uses a generation counter on the PTY to prevent stale `onExit`/`onData` handlers from corrupting the new connection. Disposes the old data listener before killing to prevent `detectDisconnection` from firing on the dying process's output. A 500ms delay between kill and reconnect avoids server-side connection rejection. For transfer sessions: removes pending work items from the queue, kills active pool sessions working on that transfer (discards from pool). Cleanup behavior is configurable via `cancelCleanup` setting: `remove-partial` (default) keeps completed files and only deletes in-flight partial files, `remove-all` deletes the entire destination. Single-file transfers always delete the partial file regardless of setting.

**Transfer failure tracking:** When a single file fails during a folder transfer, remaining files continue transferring. Failed files are tracked per-file with `{ name, error, sourcePath, destPath }` in `TransferItem.failedFiles`. When all files are attempted: all succeeded → `completed`, some failed → `completed` with `failedFiles` populated (amber warning icon), all failed → `failed`. Session creation failures still cascade (fail the whole transfer). Failed sessions are discarded from the pool. A persistent toast shows the failure count, and clicking the warning icon opens a `FailedFilesModal` with per-file errors, retry, and save-log options. Retry re-enqueues each failed file individually using its stored source/dest paths. Save log uses a `save-error-log` IPC handler that opens a native save dialog.

**Folder transfer progress:** Pre-scans all files recursively to get total bytes before starting the transfer. Tracks cumulative `completedBytes` as each file completes, showing `completedBytes/totalBytes` percent.

**Multi-file selection:** Ctrl+Click toggles files in a per-pane `Set<string>`. Ctrl+Drag draws a rubber-band box that selects all intersecting files (additive to existing Ctrl+Click selections). Ctrl+Drag always means rubber-band selection, never file transfer — `onDragStart` suppresses native drag when Ctrl is held. Selection clears on directory navigation, plain click, or double-click. Dragging a selected file includes all selected files. Dragging an unselected file clears selection and drags only that file. Each selected file becomes an independent transfer. Batch conflict checking via `check-transfer-conflicts-batch` IPC. Duplicate transfers (same sourcePath + direction already active/queued) are filtered with a toast.

**Skip existing files:** The OverwriteDialog offers a "Skip Existing" option that transfers only non-conflicting files. The conflict paths from `check-transfer-conflicts` are prefixed with the folder name (e.g., `mydir/sub/file.txt`), while `TransferManager` file decomposition produces `relativePath` without it (e.g., `sub/file.txt`). The skip logic strips the folder prefix before comparing. For single-file conflicts, skip is equivalent to cancel.

**IPC validation:** All IPC handlers use Zod schemas (`src/main/schemas.ts`) to parse unknown inputs — "parse, don't validate". Types like `ConnectionConfig`, `AppSettings`, and `TransferDirection` are inferred from schemas via `z.infer<>`, making schemas the single source of truth. No `as` type casts in validation code.

**Settings:** Stored in `%APPDATA%/sftp-gui/config.json` alongside remembered users and window state. Currently supports `maxConcurrentTransfers` and `cancelCleanup`. Settings panel accessible via gear icon in the toolbar.

## Project Structure

```
sftp-gui/
├── package.json
├── electron.vite.config.ts
├── electron-builder.yml          # Portable .exe target
├── tsconfig.json / .node.json / .web.json
├── src/
│   ├── main/                     # Electron main process
│   │   ├── index.ts              # Window creation, IPC, CSP, window state persistence
│   │   ├── schemas.ts            # Zod schemas for IPC input validation (source of truth for types)
│   │   ├── ipc-handlers.ts       # All IPC handlers using Zod schema parsing
│   │   ├── sftp/
│   │   │   ├── session.ts        # SftpSession: pty spawn, sentinel protocol, command queue
│   │   │   ├── output-parser.ts  # Parse ls output, progress, prompt detection
│   │   │   ├── ssh-config-reader.ts  # Parse ~/.ssh/config + known_hosts
│   │   │   ├── binary-finder.ts  # Find sftp.exe on system (execFileSync, no shell)
│   │   │   ├── agent.ts          # The app's own ssh-agent for a key with a passphrase (MSYS2/Cygwin OpenSSH)
│   │   │   └── types.ts
│   │   ├── transfers/
│   │   │   ├── transfer-manager.ts   # Session pool, file-level work queue, concurrent transfers
│   │   │   └── transfer-item.ts
│   │   ├── local-fs.ts           # Local readdir/stat, PowerShell drive listing
│   │   └── config-store.ts       # %APPDATA%/sftp-gui/config.json (users, window state, settings)
│   ├── preload/
│   │   └── index.ts              # contextBridge API (scoped, typed)
│   └── renderer/
│       ├── index.html
│       ├── main.tsx
│       ├── App.tsx               # Routes between ConnectionScreen and FileBrowser, wires toasts
│       ├── globals.css           # Tailwind v4 theme, custom scrollbar
│       ├── hooks/
│       │   ├── use-sftp.ts       # Remote connection, auto-refresh, reconnect state
│       │   ├── use-local-fs.ts   # Local browsing, auto-refresh
│       │   ├── use-transfers.ts  # Transfer progress tracking
│       │   ├── use-selection.ts   # Ctrl+Click multi-file selection per pane
│       │   ├── use-rubber-band.ts # Ctrl+Drag rubber-band box selection
│       │   ├── use-drag-drop.ts  # Cross-pane drag-and-drop (supports DropData[] arrays)
│       │   └── use-toasts.ts     # Transient error/info/success toasts
│       ├── components/
│       │   ├── ui/
│       │   │   ├── ToastContainer.tsx    # Animated toast stack (bottom-right)
│       │   │   ├── ReconnectBanner.tsx   # Connection-lost banner with reconnect button
│       │   │   ├── Modal.tsx            # Reusable modal backdrop with escape/click-outside
│       │   │   ├── ConfirmDialog.tsx    # Styled delete confirmation dialog
│       │   │   ├── OverwriteDialog.tsx  # Transfer overwrite warning with file list (overwrite/skip/cancel)
│       │   │   └── SettingsModal.tsx   # Settings panel (max concurrent transfers, cancel cleanup)
│       │   ├── connection/
│       │   │   ├── ConnectionScreen.tsx
│       │   │   ├── HostList.tsx
│       │   │   ├── HostEntry.tsx
│       │   │   ├── ConnectionForm.tsx
│       │   │   └── HostKeyDialog.tsx
│       │   ├── browser/
│       │   │   ├── FileBrowser.tsx     # Dual-pane layout, splitter, keyboard shortcuts
│       │   │   ├── FilePane.tsx        # Reusable pane (local or remote)
│       │   │   ├── PathBreadcrumb.tsx  # Click-to-navigate breadcrumbs, Ctrl+L editable input
│       │   │   ├── FileRow.tsx         # File entry with type-colored icons
│       │   │   └── ColumnHeader.tsx    # Sortable column header
│       │   └── transfers/
│       │       ├── TransferPanel.tsx
│       │       ├── TransferRow.tsx
│       │       ├── TransferControls.tsx
│       │       └── FailedFilesModal.tsx
│       ├── lib/
│       │   ├── api.ts            # Typed wrapper around window.electronAPI
│       │   ├── format.ts         # File size, date formatting
│       │   └── sort.ts           # Sortable file entries (dirs first)
│       └── types/
│           └── index.ts
```

## Commands

```bash
pnpm dev        # Start in development mode with hot-reload
pnpm build      # Build for production
pnpm package    # Build portable .exe (outputs to dist/)
pnpm typecheck  # Type-check without emitting
```

## Keyboard Shortcuts (in file browser)

| Key | Action |
|-----|--------|
| F5 | Refresh active pane |
| Backspace | Navigate up one directory |
| Ctrl+L | Focus path bar as editable text input |
| Tab | Switch active pane (local/remote) |
| Ctrl+Click | Toggle multi-select on files |
| Ctrl+Drag | Rubber-band box selection (additive to existing selection) |

## Security Hardening

The following security measures are in place (from a formal audit):

- **sandbox: true** — renderer process is sandboxed
- **contextIsolation: true, nodeIntegration: false** — no Node.js in renderer
- **Content Security Policy** — `default-src 'self'` set via `onHeadersReceived`
- **Scoped preload API** — only named IPC methods exposed via `contextBridge`
- **IPC input validation** — all handlers validate `unknown` inputs (type, control chars, allowlists)
- **Path escaping** — `escapePath()` rejects control characters, escapes quotes/backslashes, always double-quotes
- **Host/username validation** — regex allowlists prevent SSH argument injection
- **URL validation** — `shell.openExternal()` restricted to `https:`/`http:` protocols
- **No shell interpretation** — `execFileSync` used instead of `execSync` everywhere
- **Password auth rejected** — detects password/passphrase prompts and refuses with a clear error
- **Passphrase never in the app** — typed into `ssh-add`'s own console window; the app's agent holds the key in memory only and ends with the app; its socket file sits in `userData`

## Supply Chain Security

- **Exact versions only**: All dependencies in `package.json` must use exact versions (no `^` or `~` prefixes). This prevents silent upgrades via transitive lockfile changes and reduces supply chain attack surface.
- **Review before upgrading**: When upgrading a dependency, verify the new version against the npm registry and changelog before changing the pinned version.

## Releases

Asset naming: `sftp-gui-portable-<platform>-<arch>.zip` (e.g., `win-x64`, `linux-arm64`). Title format: `vX.Y.Z (<Platform>)`. Determine the platform and architecture from the build output in `dist/`.

The build currently produces a portable directory (not a single exe). The zip contains a folder — users extract and run from it.

```bash
pnpm package                          # Build portable output to dist/
# Zip the output, then:
gh release create vX.Y.Z --title "vX.Y.Z (<Platform>)" --notes "Release notes here" sftp-gui-portable-<platform>-<arch>.zip
```

## Key Design Decisions

- **node-pty over child_process**: sftp requires a TTY for interactive prompts
- **strip-ansi excluded from externalization**: ESM-only package, must be bundled in main process
- **No `path` module in renderer**: Renderer is browser context, uses `winJoin`/`winDirname` string helpers
- **PowerShell for drive listing**: `wmic` is deprecated on Win11
- **vite 6 pinned**: vite 7 has compatibility issues with electron-vite's externalization plugin
- **1s polling for auto-refresh**: Silent background fetches with guard against overlapping requests
- **Window state persistence**: Bounds saved to config on close, validated against active displays on restore

## Features

- Dual-pane file browser (local left, remote right) with draggable splitter
- Ctrl+Click multi-file selection with batch drag-and-drop transfers
- Ctrl+Drag rubber-band box selection (additive, works with scroll)
- Drag-and-drop transfers between panes with progress bars, speed, ETA
- Folder transfer progress tracking (total bytes across all nested files)
- Transfer cancellation with configurable cleanup (keep completed files or remove all)
- Concurrent transfers via session pool (configurable 1–10 parallel sftp sessions)
- Overwrite conflict detection with deep file scanning and confirmation modal (overwrite, skip existing, or cancel)
- Transfer failure tracking: per-file errors, persistent toast, details modal with retry and save log
- Transfer panel shows full source path (local path for uploads, remote path for downloads)
- Right-click context menu with delete for both local and remote panes
- Recursive remote folder delete (sftp has no `rm -r`)
- SSH config + known_hosts parsing with searchable host list
- Host key verification dialog on first connect
- Remembered usernames per host
- Styled modal dialogs (delete confirmation, overwrite warning)
- Animated toast notifications for errors
- Auto-reconnect banner on unexpected disconnection
- Window size/position remembered across sessions
- File type icons (code, images, archives, media, etc.)
- Sortable columns (name, size, modified) with directories-first ordering
