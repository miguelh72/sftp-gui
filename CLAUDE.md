# SFTP GUI

Lightweight Electron + React app that wraps the system's `sftp.exe` binary directly, inheriting its OpenSSH's key exchange (hybrid post-quantum by default in recent versions), keys, and config automatically. No bundled SSH library.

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

**Listings** (`parseLsOutput`) come in two forms. When the server can name users and groups by id (OpenSSH 9.1 and later), sftp writes each `ls -la` line itself, with `?` for the link count and the listed path, unescaped, before every name; otherwise it prints the server's own lines, with a number and bare names.
- ⚠️ An entry's name must never hold a `/`, nor be `.` or `..`: `rmdir` deletes recursively by joining names to the path, so `/dir/..` taken for a folder would walk out of it. The parser strips the listed path and drops what still holds a slash.
- To see the second form without a host: Git for Windows' `sftp -b <commands> -D /usr/lib/ssh/sftp-server.exe` (local, no ssh).

**Auth:** Key-based only. The app never types a password or passphrase: a prompt reaching the pty is detected and rejected with an error that says what happened. A key without a passphrase is read by sftp directly. A key with one is unlocked by `src/main/sftp/agent.ts`, only when the sftp in use is an MSYS2/Cygwin build (Git for Windows' among them: `msys-2.0.dll` or `cygwin1.dll` beside it), with the `ssh`, `ssh-keygen`, `ssh-agent` and `ssh-add` from the same folder:
0. A key chosen on the connection screen (`identityFile`) is passed as `-i <key> -o IdentitiesOnly=yes` (`ssh-tools.ts` `sshOptions`, with `-o RemoteCommand=none -o RequestTTY=no` for every sftp). ⚠️ That puts the key first but does not make it the only one: ssh still offers the Host block's `IdentityFile`s after it, and no option removes them (`-o IdentityFile=none` only adds an entry named "none"); only editing `~/.ssh/config`, which the app never does, or replacing it with `-F` and a generated config, would. So the offered list is always read back from `ssh -G` with the same options.
1. `ssh -G <sshOptions> user@<target>` (prints the configuration, makes no connection; `<target>` is what sftp gets, a `~/.ssh/config` alias included, and a port only when sftp gets one) lists the identity files that will be offered, in order (a chosen key first), `~/.ssh/config` included, unexpanded. With `IdentityFile` set for the host, no default key is listed (with or without `IdentitiesOnly`), so a default key without a passphrase does not stop the unlock. `~` becomes `HOME`, else the Windows profile (Git for Windows' MSYS home); `${VAR}` and the tokens `%% %d %h %n %p %r %u %l %L` are expanded (`%h`, `%r`, `%p` from `ssh -G`'s own `hostname`, `user`, `port`). A file with any other token is skipped and named in the note.
2. `ssh-keygen -y -P "" -f <key>` sorts them: success = no passphrase, "incorrect passphrase" = locked, anything else (missing, not a key) = ignored. Without a chosen key, if any applicable key has no passphrase, nothing more happens: sftp reads it, exactly as without the agent. With a chosen key, the locked keys offered before the first key without a passphrase are unlocked (the chosen key comes first).
3. If `SSH_AUTH_SOCK` is set and `ssh-add -l` against it exits 0, the user's own agent is used and the environment is left alone.
4. Otherwise the app runs `ssh-agent -D -a <userData>/ssh-agent-<pid>.sock` for its own lifetime (per-process socket, so two instances never collide; sockets of dead pids are removed; `ssh-add -l` exit 2 = unreachable, so it is restarted), and runs `ssh-add <locked keys>`, which asks for the passphrase:
   - **Git for Windows' dialog** only inside a Git for Windows installation (`gitAskpass`): the OpenSSH folder resolves to `<git>\usr\bin`, `<git>\cmd\git.exe` exists, and `<git>\mingw64\bin\git-askpass.exe` (or `mingw32`) resolves to a real path inside `<git>`. ⚠️ Never just "two folders up": for Cygwin at `C:\cygwin64\bin` that is `C:\mingw64\bin`, which another local user may be able to create. Then `ssh-add` is spawned directly with `SSH_ASKPASS=<helper>`, `SSH_ASKPASS_REQUIRE=force` (no `DISPLAY` needed) and `stdio: 'ignore'`, so the helper's answer travels only through the pipe between `ssh-add` and the helper; the app holds no pipe to either. The dialog's window is titled "Git for Windows". `ssh-add` asks again after a wrong passphrase ("Bad passphrase, try again for <key>") and stops for a key when the helper exits without an answer (Cancel or closed).
   - **Otherwise** (MSYS2, Cygwin) a console window of its own (`%SystemRoot%\System32\cmd.exe /d /c start "SFTP GUI: type your SSH key's passphrase" /wait`).
   - Either way, `passphraseEvents` tells the renderer the window is open and for which keys (paths only; `PassphraseNotice` on the connection screen and over the browser), and a fixed PowerShell script (`%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe`, `WScript.Shell.AppActivate`) brings the window to the front: Git's dialog is found as a descendant of the spawned `ssh-add` (ssh-add forks before running it, so it is a grandchild), the console by its title; Windows may only flash it in the taskbar. That PowerShell is ended (`endFront`) when `ssh-add` exits and by `stopAgent()`, which (on `will-quit`) also ends a running `ssh-add` and its window (`taskkill /T`). Keys the agent already holds (matched by `ssh-keygen -l` fingerprint) are not asked for again. A key whose window was closed without unlocking it is remembered (`declined`) and never asked for by the pool's sessions, whatever the agent holds; a connect the user starts (Connect, Reconnect) clears `declined` (`clearDeclined`, called by the `connect` handler). Once the app's agent is involved (locked keys apply, none without a passphrase, no user agent in charge), a session gets `SSH_AUTH_SOCK` whenever that agent holds at least one key; when an applicable key has no passphrase, sessions get no `SSH_AUTH_SOCK` from the app. `will-quit` kills the agent and removes the socket.
5. `authEnv` never fails the connect. It returns a note saying what it did and why (an open key used instead, the user's agent left in charge, a window closed, a tool that could not run, an unresolvable token); `session.ts` puts the note in the error if sftp then asks for a passphrase or password.

With Win32-OpenSSH the Windows ssh-agent service is the user's, and the app adds nothing.

`ssh-tools.ts` holds what both `agent.ts` and `keys.ts` ask OpenSSH (`ssh -G`, token expansion, `ssh-keygen -l`, `ssh-keygen -y -P ""`), so the connection screen and the sign-in resolve keys the same way.
- ⚠️ Testing: an `SSH_ASKPASS_REQUIRE=force` left in the environment also sends ssh's host-key question to askpass, and the connect fails with "Host key verification failed".

**Hosts and keys on the connection screen:**
- `ssh-config-reader.ts`: every non-pattern name of a `Host` line is a row (`Host a b` gives two; `*`, `?`, `!x` none); keywords are matched case-insensitively. `getAllHosts()` hides a known_hosts entry whose host and port equal a config host's HostName or alias (one row per machine).
- A config row connects by its alias (`renderer/lib/connect-target.ts`), so ssh applies the whole Host block; ssh matches `Host` against the name on the command line, so connecting to the HostName would skip it. The HostName is the row's secondary text. ssh stores the host key under the HostName (`[127.0.0.1]:22722`), not the alias.
- Host names sent to sftp match `HOST_RE` (`schemas.ts`, also `session.ts` `SAFE_HOST`, `host-list.ts` `rowTarget` and the renderer's copy in `connect-target.ts`): letters, digits and `. _ - : [ ] + / = ~`, no leading `-`. OpenSSH 10.3 accepts `my+srv`, `work/git`, `a=b~c` as command-line hosts and refuses `x,y` and `q$r` ("hostname contains invalid characters"). A config row whose alias is outside `HOST_RE` connects by its HostName, and the form says so.
- The port is passed only when typed (`portToSend`): an untouched or empty Port field sends null (no `-P`, the config's Port or 22 applies); a row's port is shown but not sent, and the field is blanked when the Host is changed by hand; a typed value that is not 1-65535 is an error that disables Connect.
- `keys.ts`: `hostKeyInfo` = the default key (the first existing identity `ssh -G <target>` lists), `offered` (the key files sftp will try, in order, from `ssh -G` with the chosen key's options: "Key files ssh will try: id_x (chosen), then id_cfg (from ~/.ssh/config)"), `agentKeysTried` (no IdentitiesOnly from a chosen key or the Host block, as `ssh -G` reports it, and an agent reachable for this sign-in: the user's `SSH_AUTH_SOCK` holding keys, the app's agent for a sign-in that unlocks a key, or with Win32-OpenSSH `ssh-add -l` exit 0 against the Windows service). ⚠️ ssh's order then (OpenSSH 10.3, seen with `ssh -v`): listed files the agent holds (even one added to the agent after another key), then the agent's other keys, then the files it does not hold; so the screen says "tried too, before any of these the agent does not hold", never "first", `willAsk`/`passphraseReason` (`agent.ts` `passphrasePreview`, the same `unlockPlan` rule `authEnv` uses, without asking), the dropdown (`listKeys`: files in `~/.ssh` with a `.pub` or a default name like `id_ed25519`, plus `~/.ssh/config` IdentityFiles inside `~/.ssh`), each with fingerprint, comment and passphrase status, the saved choice, and `savedKey`/`savedKeyError` when the saved key no longer validates (the form shows it as a disabled "cannot be used" option with a **Use default** button; `chosen` is then null). Key descriptions are cached until the stamp changes (size, mtime, ctime and file id of the key and its `.pub`, plus a sha256 of the `.pub`; the private key's bytes are never read); a run that could not start or timed out (`KeyState` `error`) is never cached. `ssh -G` answers are cached for 3 s.
- The form asks for key information only for a committed target: a picked row, or a field left (blur) or submitted (Enter); never while typing, since `ssh -G` runs the user's config (`Match exec`, `CanonicalizeHostname` lookups). It asks again when the window regains focus and when the Key list is focused or clicked. Only the newest answer is applied (request counter); a changed answer replaces the shown one, an identical one is ignored; another host's answer is dropped at once, the same host's (other user or port) stays until the new one arrives. A picked key is shown (with "saving...") until the save and the refresh return.
- Choices are `config.json` `hostKeys`, keyed by the connect target. Main is the authority: `connect` takes host/port/user only and applies the saved key itself (`keyForConnect`), so a quick Connect never uses another host's key; the form awaits a pending `set-host-key` before connecting. `validateKeyFile` runs before a choice is saved and on every connect: `validateKeyPath` (inside `~/.ssh` after resolving links, an existing regular file, not a `.pub`, not `config`/`known_hosts`/`authorized_keys`/`allowed_signers`/..., no control characters, no `%` or `$` since `-i` expands tokens and `${VAR}`), then `ssh-keygen -y -P ""` on the file itself must report it a private key, without a passphrase or with one ("incorrect passphrase"). ⚠️ A valid `.pub` beside a file proves nothing about the file: the fingerprint comes from the `.pub` (else from the key; unknown for an encrypted PEM or PKCS#8 key without a `.pub`, which is still accepted), the verdict from the private file.
- Hiding (`host-list.ts`, `config.json` `hiddenHosts`) never edits `~/.ssh/config` or `known_hosts`; any row name without control characters can be hidden. Unhide in Settings, or by connecting to a target typed by hand: `unhideAfterConnect` does nothing when the target is a visible row's own target (picking a row never brings back its hidden siblings), otherwise it matches the way the dedupe does (alias, or HostName plus port) and tells the renderer (`hosts-changed`).
- `sshOptions` adds `-o RemoteCommand=none -o RequestTTY=no` to every sftp: a Host block with `RemoteCommand` otherwise stops sftp with "Cannot execute command-line and remote command".
- Remembered users are keyed by the connect target; for a config host without `User`, the form also tries its HostName (what 0.3.0 stored).
- ⚠️ Never spawn `ssh-add` straight from Node to prompt on a terminal: its stdin is then Node's (`NUL`), it sees no terminal, never prompts and fails at once. Spawned directly it works only with `SSH_ASKPASS` + `SSH_ASKPASS_REQUIRE=force` (Git's dialog); the fallback's `start /wait` gives it the new console as its keyboard and screen.
- ⚠️ Concurrent sign-ins (the browsing session plus up to 10 transfer sessions) share one unlock attempt (`loading`): a window that is cancelled is not reopened for the sessions that were waiting on it.
- ⚠️ `spawn` throws synchronously for some failures (`EFTYPE`: a file that is not a program) instead of emitting `error`: both are handled.

**Environment:** pty columns=500 and an unlocalised locale for clean, unwrapped English output: `LC_ALL`/`LANG` = `C` for Win32-OpenSSH, `C.UTF-8` for an MSYS2/Cygwin sftp (and the agent's tools).
- ⚠️ Never plain `C` for an MSYS2/Cygwin sftp: it drops the UTF-8 bytes 0x80-0x9F of typed commands and escapes them in listings, so names like `Ünïcödé.txt` or `tricky’ñ.txt` cannot be uploaded, downloaded or deleted.

**Binary discovery** (`binary-finder.ts`, `locateSftp`): the "OpenSSH folder" setting (`opensshDir`) when set: that folder's `sftp.exe`, or a clear error, never a silent fallback (an MSYS2/Cygwin folder must also hold `ssh-agent.exe`, `ssh-add.exe`, `ssh-keygen.exe` and `ssh.exe`; checked on save and on connect). Automatic (null): `process.env.PATH` walked in-process in order, skipping empty and relative entries, and the first sftp that is not Windows' built-in `%SystemRoot%\System32\OpenSSH` wins; else `C:\Program Files\OpenSSH`, `C:\Program Files (x86)\OpenSSH` (preferred to the built-in one even when only the built-in one is in PATH); else the built-in one. `locateSftp(dir, env)` takes the environment as a parameter so tests can pass a fake `PATH`/`SystemRoot` without touching the process's. Git for Windows' `usr\bin` is never picked automatically unless it is in PATH: that is what the setting is for. Transfer sessions use their browsing session's sftp.
- ⚠️ Do not use `where sftp.exe`: it looks in the working folder first.
- ⚠️ An app started from Explorer gets the persisted PATH, which Git Bash does not show (Git Bash prepends Git's `usr\bin`). Test discovery with an Explorer-like PATH: Machine + User `Path` from `[Environment]::GetEnvironmentVariable`.

**Local paths sent to sftp** use forward slashes (`C:/Users/...`) in `put`/`get`: Git for Windows' sftp globs a local path and takes a backslash as an escape; every Windows sftp reads forward slashes.

**Auto-refresh:** Both panes poll every 1 second via silent background fetches. Polling returns `null` during transient states (abort/reconnect) so the UI keeps showing previous entries instead of flashing empty.

**Concurrent transfers:** Uses a session pool model — up to `maxConcurrentTransfers` (default 6, configurable 1–10 in settings) sftp sessions created lazily and reused across transfers. The main browsing session is never used for transfers. Folder transfers are decomposed into individual file-level work items distributed across pool sessions. Directory structure is created upfront (local via `fs.mkdir`, remote via a pool session) before distributing file work. `processNext` reserves a slot (`connectingSessions`, released in a `finally` on every path) before awaiting a session's connect, so concurrent calls never start more than the maximum and finished sessions go back to the pool. Sessions are ended one at a time (`closeInTurn` → `SftpSession.close()`, which kills sftp and resolves once the pty has exited), and `ipc-handlers.ts` `endConnection()` ends the transfer sessions before the browsing one. Sessions waiting their turn to close are no longer counted, so for a moment more sftp processes than the maximum can be alive.
- ⚠️ `close()` kills rather than sending `exit`: node-pty reports a process that exits by itself about a second late, so `exit` made a disconnect with 6 idle sessions take ~7 s; a kill is reported in ~100 ms.
- `connect()` always settles: sftp ending before its prompt with output no check recognises rejects in `onExit` ("sftp ended before connecting: <last line>").
- `cancel()` adds the transfer to `cancelling` first; `processNext` drops that transfer's work after a session finishes signing in, and returns the session to the pool.
- ⚠️ node-pty 1.1.0 on Windows crashes the app (segfault) when ptys start and exit at once: `conpty.cc` mutates a global vector from each pty's exit thread without a lock (microsoft/node-pty#921). `patches/node-pty@1.1.0.patch` applies the upstream fix (PR #922: a mutex); ending sessions one at a time and the pool limit make the race rarer but cannot prevent sessions dying together on their own (a server reboot). Keep the patch until node-pty ships a release with #922, and check that the native module loaded is the one built from the patched source (see Native module).

**Transfer cancellation:** For the main browsing session: kills the PTY and reconnects transparently. Uses a generation counter on the PTY to prevent stale `onExit`/`onData` handlers from corrupting the new connection. Disposes the old data listener before killing to prevent `detectDisconnection` from firing on the dying process's output. A 500ms delay between kill and reconnect avoids server-side connection rejection. For transfer sessions: removes pending work items from the queue, kills active pool sessions working on that transfer (discards from pool). Cleanup behavior is configurable via `cancelCleanup` setting: `remove-partial` (default) keeps completed files and only deletes in-flight partial files, `remove-all` deletes the entire destination. Single-file transfers always delete the partial file regardless of setting.

**Transfer failure tracking:** When a single file fails during a folder transfer, remaining files continue transferring. Failed files are tracked per-file with `{ name, error, sourcePath, destPath }` in `TransferItem.failedFiles`. When all files are attempted: all succeeded → `completed`, some failed → `completed` with `failedFiles` populated (amber warning icon), all failed → `failed`. Session creation failures still cascade (fail the whole transfer). Failed sessions are discarded from the pool. A persistent toast shows the failure count, and clicking the warning icon opens a `FailedFilesModal` with per-file errors, retry, and save-log options. Retry re-enqueues each failed file individually using its stored source/dest paths. Save log uses a `save-error-log` IPC handler that opens a native save dialog.

**Folder transfer progress:** Pre-scans all files recursively to get total bytes before starting the transfer. Tracks cumulative `completedBytes` as each file completes, showing `completedBytes/totalBytes` percent.

**Multi-file selection:** Ctrl+Click toggles files in a per-pane `Set<string>`. Ctrl+Drag draws a rubber-band box that selects all intersecting files (additive to existing Ctrl+Click selections). Ctrl+Drag always means rubber-band selection, never file transfer — `onDragStart` suppresses native drag when Ctrl is held. Selection clears on directory navigation, plain click, or double-click. Dragging a selected file includes all selected files. Dragging an unselected file clears selection and drags only that file. Each selected file becomes an independent transfer. Batch conflict checking via `check-transfer-conflicts-batch` IPC. Duplicate transfers (same sourcePath + direction already active/queued) are filtered with a toast.

**Skip existing files:** The OverwriteDialog offers a "Skip Existing" option that transfers only non-conflicting files. The conflict paths from `check-transfer-conflicts` are prefixed with the folder name (e.g., `mydir/sub/file.txt`), while `TransferManager` file decomposition produces `relativePath` without it (e.g., `sub/file.txt`). The skip logic strips the folder prefix before comparing. For single-file conflicts, skip is equivalent to cancel.

**IPC validation:** All IPC handlers use Zod schemas (`src/main/schemas.ts`) to parse unknown inputs — "parse, don't validate". Types like `ConnectionConfig`, `AppSettings`, and `TransferDirection` are inferred from schemas via `z.infer<>`, making schemas the single source of truth. No `as` type casts in validation code.

**Data folder:** Electron's `userData`, which `index.ts` sets to `%APPDATA%\sftp-gui` (unless `--user-data-dir` is given); `config-store.ts` `dataDir()` returns it, and both `config.json` and the agent's socket live there.
- ⚠️ No test may touch the owner's real profile. A harness calls `app.setPath('appData', <.tmp dir>)` and `app.setPath('userData', <.tmp dir>)` before anything reads them, and never launches the packaged exe against the real profile.
- ⚠️ Setting the `APPDATA` or `LOCALAPPDATA` environment variables does not move `app.getPath('appData')` (Electron asks Windows for the known folder). Use `--user-data-dir=<dir>` or `app.setPath`.
- ⚠️ A test with a fake `~/.ssh` sets `HOME` and `USERPROFILE` to a scratch folder in the test process, and before any real connection proves the exact sftp binary resolves the host from that folder: `sftp -v -o "ProxyCommand=echo probe-%h-%p" -o BatchMode=yes user@<alias>` connects nowhere and logs "Executing proxy command: exec echo probe-<host>-<port>". A copied MSYS layout run from Git Bash read the real `~/.ssh/config` despite `HOME`, and reached the real host.
- ⚠️ PowerShell started with a scratch `USERPROFILE` writes `Microsoft\Windows\PowerShell\ModuleAnalysisCache` into its working folder: run tests from `.tmp\`, or delete it.
- ⚠️ Never sign in with Win32-OpenSSH in a test: it ignores `HOME`/`USERPROFILE` and reads the real `~/.ssh/config`.
- ⚠️ No `sshd -d` (or a listening sshd) for tests: Win32-OpenSSH's sshd starts each sftp subsystem as `cmd.exe /c sftp-server.exe` in a new console, which leaves Windows Terminal windows on the desktop (even with `ForceCommand internal-sftp`). For sftp sessions use `sftp -D <sftp-server>` (no ssh at all); for authentication use `sshd -i -f <scratch config>` as the host's `ProxyCommand` (no socket) with `ssh -v -N` (no session, so no subsystem), and end its process tree after "Authenticated to". Spawn everything with `windowsHide: true`, and compare windows and processes before and after.
- ⚠️ Never `pnpm dev` against the real profile: `ELECTRON_CLI_ARGS` does not reach Electron through electron-vite, so a dev run writes Chromium's files to `%APPDATA%\sftp-gui`.

**Settings:** Stored in `config.json` in the data folder alongside remembered users, window state, `hostKeys` and `hiddenHosts`. Supports `maxConcurrentTransfers`, `cancelCleanup` and `opensshDir` (the OpenSSH folder; null = automatic); the panel also lists hidden hosts with Unhide (applied at once, not on Save). Settings panel accessible via the gear icon in the toolbar and on the connection screen, which shows `Using <sftp path>` or why no sftp can be used.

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
│   │   │   ├── binary-finder.ts  # Find sftp.exe: the OpenSSH folder setting, or PATH walked in-process
│   │   │   ├── agent.ts          # The app's own ssh-agent for a key with a passphrase (MSYS2/Cygwin OpenSSH)
│   │   │   ├── keys.ts           # Keys for the connection screen: default key, dropdown, validateKeyPath
│   │   │   ├── ssh-tools.ts      # ssh -G, token expansion, ssh-keygen -l / -y (shared by agent.ts and keys.ts)
│   │   │   └── types.ts
│   │   ├── transfers/
│   │   │   ├── transfer-manager.ts   # Session pool, file-level work queue, concurrent transfers
│   │   │   └── transfer-item.ts
│   │   ├── host-list.ts          # The host list minus hidden rows; unhide after a connect
│   │   ├── local-fs.ts           # Local readdir/stat, PowerShell drive listing
│   │   └── config-store.ts       # <userData>/config.json (users, window state, settings); dataDir()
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
│       │   │   ├── PassphraseNotice.tsx # "A window has opened to unlock your SSH key ..." (key path only)
│       │   │   └── SettingsModal.tsx   # Settings panel (max concurrent transfers, cancel cleanup, OpenSSH folder, hidden hosts)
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
│       │   ├── connect-target.ts # A row's connect target (config alias) and the port to send
│       │   ├── format.ts         # File size, date formatting
│       │   └── sort.ts           # Sortable file entries (dirs first)
│       └── types/
│           └── index.ts
```

## Commands

```bash
pnpm dev        # Start in development mode with hot-reload
pnpm build      # Build for production
pnpm package    # Build, then package the portable app (outputs to dist/)
pnpm typecheck  # Type-check without emitting
pnpm test       # Parser tests: Node's own test runner, no dependency, no network (Node 22.18 or later reads the .ts files)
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
- **Path escaping** — `escapePath()` rejects control characters, escapes quotes/backslashes, always double-quotes; local paths are sent with forward slashes
- **Host/username validation** — regex allowlists prevent SSH argument injection
- **URL validation** — `shell.openExternal()` restricted to `https:`/`http:` protocols
- **No shell interpretation** — `execFile`/`execFileSync`/`spawn` with argument arrays, never `exec`/`execSync` (`local-fs.ts` and `agent.ts`'s bring-to-front run `powershell.exe` with an argument array and a fixed script; the only value in the latter is a process id). One exception: `agent.ts` runs `%SystemRoot%\System32\cmd.exe` with a hand-built command line (`start "<title>" /wait "<ssh-add>" "<key>"...`, `windowsVerbatimArguments`) and refuses any path holding `" % ^ & | < > !`
- **Password auth rejected** — detects password/passphrase prompts and refuses with a clear error
- **Passphrase never in the app** — typed into Git for Windows' askpass dialog (its answer goes through a pipe between it and `ssh-add`; the app spawns `ssh-add` with `stdio: 'ignore'`) or `ssh-add`'s own console window; the renderer only learns that a window is open and for which key path; the app's agent holds the key in memory only and ends with the app; its socket file sits in `userData`. That file is readable by the user, SYSTEM and Administrators, and while the app is open any process running as the user can use the unlocked key through it; the agent protocol never hands the key out (a process able to read the agent's memory still could)

## Supply Chain Security

- **Exact versions only**: All dependencies in `package.json` must use exact versions (no `^` or `~` prefixes). This prevents silent upgrades via transitive lockfile changes and reduces supply chain attack surface.
- **Review before upgrading**: When upgrading a dependency, verify the new version against the npm registry and changelog before changing the pinned version.
- **Patched dependency**: `node-pty@1.1.0` carries `patches/node-pty@1.1.0.patch` (`pnpm.patchedDependencies`): the upstream fix for microsoft/node-pty#921 (PR #922, merged 2026-05-13, not in any stable release: only 1.2.0 betas) applied to `src/win/conpty.cc`, with `std::erase_if` written as erase/remove_if. The same patch also makes `lib/utils.js` load only `build/Release` or `build/Debug` on Windows, never the unpatched `prebuilds/win32-*`, and changes the build: `binding.gyp` adds `/PDBALTPATH:%_PDB%` and `/d1trimfile:"<(module_root_dir)"`, and `deps/winpty/src/winpty.gyp` adds `/PDBALTPATH:%_PDB%` and `/d1trimfile:"<winpty src>"` and calls its `.bat` scripts as `.\GetCommitHash.bat` / `.\UpdateGenVersion.bat` (see Native module). ⚠️ **Check at the start of any work here, and before every release:** `pnpm view node-pty dist-tags versions` and node-pty's release notes. Once a stable release (no `-beta`) includes #922, review it as any dependency upgrade (Supply Chain Security), pin it, and remove the patch with everything that came with it: `patches/node-pty@1.1.0.patch`, the `pnpm.patchedDependencies` entry, the `*.patch` line in `.gitattributes`, and this bullet. Keep or drop the build from source (`postinstall`, `scripts/build-native.mjs`, `npmRebuild: false`, the node-pty file list in `electron-builder.yml`, the "Native module" section) depending on whether that release's prebuilds include the fix and keep build paths out. Then rerun the churn test of parallel transfers.

## Native module

node-pty is built from its (patched) source for Electron, never taken from its prebuilds: `pnpm install` runs `postinstall`, which runs `scripts/build-native.mjs` and then downloads Electron (`node_modules/electron/install.js`). `build-native.mjs` runs node-gyp (the one `@electron/rebuild` depends on, pinned by `pnpm.overrides`) `rebuild --runtime=electron --target=<electron version> --dist-url=https://electronjs.org/headers --devdir=.cache/electron-gyp` in node-pty's folder. `electron-builder.yml` sets `npmRebuild: false`, so `pnpm package` copies that build and never rebuilds. pnpm runs neither package's own install script (`pnpm.ignoredBuiltDependencies`: `electron`, `node-pty`). It needs Visual Studio Build Tools and Python (README). pnpm puts the patched package in its own store folder, so changing the patch forces a fresh build.
- **Build caches stay in the repo.** Every build script runs through `scripts/repo-env.mjs`, which points `electron_config_cache` (Electron's download), `ELECTRON_BUILDER_CACHE`, `npm_config_devdir` and `TEMP`/`TMP` at `.cache/` (git-ignored); `build-native.mjs` passes `--devdir=.cache/electron-gyp` for Electron's headers. A clean `pnpm install` + `pnpm build` + `pnpm package` writes nothing to `~/.electron-gyp`, `%LOCALAPPDATA%\electron\Cache`, `%LOCALAPPDATA%\electron-builder\Cache`, `%LOCALAPPDATA%\node-gyp` or the top level of `%TEMP%`; pnpm's own store and state (`%LOCALAPPDATA%\pnpm*`) are the exception. `pnpm dev` and `pnpm typecheck` are not wrapped.
- ⚠️ Do not move `~/.electron-gyp` by overriding `USERPROFILE`/`HOME` (the only way to move `@electron/rebuild`'s, which uses `os.homedir()`): Windows tools then place AppData under the fake home, and with a longer fake home (41 characters worked, 63 did not) MSBuild's file tracker fails every project with `MSB4018 ... IndexOutOfRangeException ... FileTracker.FileIsUnderNormalizedPath`. That is why the build calls node-gyp itself.
- **Short store paths.** `.npmrc` sets `virtual-store-dir-max-length=36`: the patched package's folder is then `node_modules/.pnpm/nod_<hash>`, and the build's deepest path (`…\node-addon-api\Release\obj\node_addon_api_except\node_add.<hash>.tlog\ParallelCustomBuild.command.1.tlog`, 197 characters below the repo) stays under Windows' 260-character limit for a repo path of at most 62 characters (62 builds, 64 fails with MSB4018). `scripts/build-native.mjs` refuses a longer repo path with a clear message before building (and `postinstall` runs it before Electron's download). Without the setting the build fails from ~41 characters with `MSB4018 GetOutOfDateItems ... exceeds the OS max path limit`.
- The repo path may contain spaces: the `/d1trimfile:"<path>"` options in the patch are quoted (unquoted, a path with a space split the option and cl failed with C1083).
- **No build paths in the binaries.** `/PDBALTPATH:%_PDB%` records only the `.pdb` file name, and `/d1trimfile:` (MSVC, undocumented but long-standing) cuts the source folder from `__FILE__` (asserts in `src/win/winpty.cc` and winpty). The packaged `conpty.node`, `conpty_console_list.node`, `pty.node`, `winpty.dll` and `winpty-agent.exe` hold no `C:\Users\...` path.
- **What ships.** `electron-builder.yml` lists node-pty's run-time files only: `package.json`, `LICENSE`, `lib/**/*.js` (not tests), `build/Release/*.node`, `winpty.dll`, `winpty-agent.exe` (winpty is node-pty's backend on Windows builds below 18309, e.g. Windows 10 1809 / LTSC 2019). Not its sources, `deps/`, `third_party/`, build intermediates or prebuilds.
- ⚠️ If the build is missing, `require('node-pty')` fails on Windows with "Failed to load native module: conpty.node" (by design: the patched `lib/utils.js` refuses the prebuilds). Run `pnpm install` again, or `node scripts/build-native.mjs`.
- To check which module loaded: `build/Release/conpty.node` in node-pty's store folder (`node -e "console.log(require.resolve('node-pty'))"`).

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
- One host row per machine; config hosts connect by alias; rows hidden on hover (trash icon), unhidden in Settings or by connecting
- The signing-in key shown on the connection screen, with a per-host key choice (`-i` + `IdentitiesOnly`)
- Passphrase asked in Git for Windows' askpass dialog (console window fallback), with an in-app notice naming the key
- Styled modal dialogs (delete confirmation, overwrite warning)
- Animated toast notifications for errors
- Auto-reconnect banner on unexpected disconnection
- Window size/position remembered across sessions
- File type icons (code, images, archives, media, etc.)
- Sortable columns (name, size, modified) with directories-first ordering
