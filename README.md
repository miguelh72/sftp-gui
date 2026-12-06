# SFTP GUI

Lightweight dual-pane file manager for SFTP, built with Electron and React.

<p align="center">
  <img src="docs/images/connect-view.png" width="45%" alt="Connection screen" />
  &nbsp;&nbsp;
  <img src="docs/images/transfering-view.png" width="45%" alt="File browser with active transfer" />
</p>

## Why?

Most graphical SFTP clients — [WinSCP](https://winscp.net/), [FileZilla](https://filezilla-project.org/), [Cyberduck](https://cyberduck.io/), [MobaXterm](https://mobaxterm.mobatek.net/) — bundle their own SSH implementation. This means:

- **You can't enforce your own SSH security policies.** If you configure `~/.ssh/config` to require post-quantum key exchange algorithms (e.g., `mlkem768x25519-sha256`), a bundled SSH library won't respect that. Your GUI client silently falls back to weaker defaults.
- **You inherit their supply chain.** A bundled libssh, libssh2, or PuTTY backend is another dependency you don't control. If a vulnerability is found, you wait for the GUI vendor to patch and release — instead of just updating OpenSSH on your system.
- **Your SSH config is ignored.** Host aliases, identity files, proxy jumps, and other `~/.ssh/config` directives often don't carry over to bundled implementations, forcing you to duplicate configuration.

SFTP GUI takes a different approach: it wraps your system's `sftp` binary directly via a pseudo-terminal. Your OpenSSH installation handles all cryptography, key exchange, and authentication. The GUI is just a file browser on top.

This means you get your OpenSSH's key exchange (including the hybrid post-quantum algorithms recent versions use by default), your `~/.ssh/config` settings, your keys, and your `known_hosts` trust — all automatically, with no extra supply chain dependencies.

## Features

- Dual-pane file browser (local left, remote right) with draggable splitter
- Drag-and-drop transfers with progress bars, speed, and ETA
- SSH config and known_hosts parsing with searchable host list: one row per machine, config hosts connect by their alias so the whole `~/.ssh/config` block applies, rows can be hidden (see [The host list](#the-host-list))
- The key that will sign in is shown, and can be picked per host (see [Which key signs in](#which-key-signs-in))
- Host key verification dialog on first connect
- Key-based auth only — never types a server password
- A key with a passphrase is unlocked once per launch, typed into Git for Windows' password dialog (or `ssh-add`'s own console window) so it never passes through the app (see [Keys and passphrases](#keys-and-passphrases))
- Auto-reconnect on unexpected disconnection
- Window size and position remembered across sessions

## Prerequisites

- [Node.js](https://nodejs.org/) (LTS)
- [pnpm](https://pnpm.io/)
- [Python](https://www.python.org/) 3 (node-gyp, which builds `node-pty`, runs it), e.g. `winget install -e --id Python.Python.3.13`
- [Visual Studio Build Tools](https://visualstudio.microsoft.com/downloads/#build-tools-for-visual-studio-2022) with the C++ workload and Spectre-mitigated libs (required by `node-pty`). Install Build Tools first via winget, then add the workload from an **admin PowerShell**:
  ```powershell
  winget install -e --id Microsoft.VisualStudio.BuildTools
  Start-Process -Wait -Verb RunAs -FilePath "C:\Program Files (x86)\Microsoft Visual Studio\Installer\vs_installer.exe" -ArgumentList 'install --add Microsoft.VisualStudio.Workload.VCTools --add Microsoft.VisualStudio.Component.VC.Runtimes.x86.x64.Spectre --includeRecommended --passive'
  ```
- OpenSSH with `sftp.exe`: [Win32-OpenSSH](https://github.com/PowerShell/Win32-OpenSSH), or the OpenSSH that [Git for Windows](https://gitforwindows.org/), MSYS2 or Cygwin ships. By default the first `sftp.exe` in PATH is used, except Windows' built-in OpenSSH (`C:\Windows\System32\OpenSSH`, often older than the one you install yourself and possibly without post-quantum key exchange): an installed `C:\Program Files\OpenSSH` is preferred to it, and it is used only when there is no other. To use a specific OpenSSH, such as Git for Windows' (`C:\Program Files\Git\usr\bin`, which is not in PATH for apps started from the Start menu), set **Settings → OpenSSH folder**. The connection screen shows which `sftp.exe` is in use.

## Build

```bash
pnpm install     # Also builds node-pty from source for Electron (needs the Build Tools above)
pnpm build       # Compile to out/
pnpm package     # Compile, then package the portable app to dist/
```

`node-pty` carries a patch (`patches/node-pty@1.1.0.patch`, the upstream fix for a crash when several terminals close at once, microsoft/node-pty#921) and is always compiled from that patched source, never taken from its prebuilt binaries.

The build keeps its downloads and scratch files (Electron, Electron's headers, electron-builder's tools, temporary files) in the repo's git-ignored `.cache/` folder, so nothing lands in your profile except pnpm's own store. Keep the clone's path under about 60 characters (e.g. `C:\Users\<you>\code\sftp-gui`): deeper, the native build passes Windows' 260-character path limit.

The portable zip is written to `dist/sftp-gui-portable.zip`. Extract anywhere and run `sftp-gui.exe`.

## Development

```bash
pnpm dev         # Start with hot-reload
pnpm typecheck   # Type-check without emitting
```

## Usage

1. Launch the app and select a host from your SSH config, or enter a hostname and username manually.
2. The app connects using your system's `sftp.exe` and your SSH key.
3. Browse files in the dual-pane view — local files on the left, remote on the right.
4. Drag and drop files between panes to transfer.

### The host list

- **One row per machine.** Hosts from `~/.ssh/config` are listed by their `Host` name, with the `HostName` beside it. A `known_hosts` entry for the same machine (the same `HostName` or name, and port) is not listed again; other `known_hosts` entries are.
- **A `~/.ssh/config` host connects by its name** (`sftp user@tower`), so its whole block applies: `HostName`, `Port`, `IdentityFile`, `IdentitiesOnly`, `KexAlgorithms` and the rest, exactly as `ssh tower` would. A name is passed to `sftp` only if it holds letters, digits and `. _ - : [ ] + / = ~` and does not start with `-`, so it is always one argument that cannot be read as an option (OpenSSH itself refuses names with shell characters such as `$` or `,`). A row whose `Host` name has any other character connects by its `HostName` instead, and the form says so: then only the blocks matching that `HostName` apply. The Port field is passed to `sftp` only if you type a port; left empty (or showing the row's own port) the config's `Port`, or 22, applies. A `RemoteCommand` or `RequestTTY` in the block does not get in the way: SFTP GUI runs `sftp` with `-o RemoteCommand=none -o RequestTTY=no`.
- **Hide a row** with the trash icon that appears when you point at it. This only hides it in SFTP GUI (the list is kept in its `config.json`): `~/.ssh/config` and `~/.ssh/known_hosts` are never changed, so no trusted host key is lost. Hidden hosts are listed in **Settings**, where you can unhide them; a hidden host also comes back when you connect to it by typing its name (picking another row of the same machine does not bring it back).

### Which key signs in

Under Username the connection screen shows the key that will be used: by default the first key file `ssh -G <host>` lists that exists (the first key file `ssh` itself would try), with its fingerprint and what will happen about its passphrase. The key information is read when you pick a row or leave a field (or press Enter), never while you type, because `ssh -G` reads your `~/.ssh/config` (a `Match exec` runs its command). It is read again when the window comes back to the front and when you open the **Key** list. The **Key** list offers the usable keys in `~/.ssh` (files with a `.pub` beside them, OpenSSH's default names such as `id_ed25519`, plus any `IdentityFile` from `~/.ssh/config`) and "Default (ssh decides)"; a file counts as a key only if `ssh-keygen` reads the file itself as a private key. An encrypted PEM or PKCS#8 key without a `.pub` is listed, with its fingerprint unknown until it is unlocked. A key you pick is remembered for that host (in SFTP GUI's `config.json`, never in `~/.ssh/config`), and every session to it then runs `sftp -i <key> -o IdentitiesOnly=yes`, so that key is offered first. ⚠️ It is not always the only one: when the host's `~/.ssh/config` block has an `IdentityFile`, ssh still offers that key after yours, and no option removes it short of editing the config (which SFTP GUI never does). The screen therefore lists the key files ssh will try, in order, for example "Key files ssh will try: id_x (chosen), then id_cfg (from ~/.ssh/config)". With a picked key, or an `IdentitiesOnly yes` in the host's block, that list is exact. Otherwise ssh also tries every key an `ssh-agent` holds (your own agent, the Windows `ssh-agent` service with Win32-OpenSSH, or SFTP GUI's once it has unlocked a key for this host), before the listed files the agent does not hold, and the screen adds "keys held by an ssh-agent are tried too" when such an agent is reachable. If a picked key can no longer be used (deleted, moved, no longer a key), every connect to that host fails with the reason: the screen shows the saved key as "cannot be used", with the reason and a **Use default** button. SFTP GUI never reads or shows a private key's contents: names, fingerprints and comments come from the public part.

### Keys and passphrases

- **A key without a passphrase** needs nothing: `sftp` reads it directly.
- **A key with a passphrase, with Git for Windows', MSYS2's or Cygwin's OpenSSH** (set **Settings → OpenSSH folder**, e.g. `C:\Program Files\Git\usr\bin`, unless that OpenSSH comes first in your PATH): on the first connect, SFTP GUI starts its own `ssh-agent` and runs `ssh-add`, which asks for the passphrase in Git for Windows' own small password dialog (`git-askpass.exe`, titled "Git for Windows"). With an MSYS2 or Cygwin OpenSSH, where that dialog does not exist, a console window titled "SFTP GUI: type your SSH key's passphrase" asks instead. The connection screen says which key the window is for while it is open. Type the passphrase there: it goes to `ssh-add` itself and never passes through SFTP GUI. A wrong passphrase is asked again; Cancel or closing the window stops asking. Every session after that (browsing and each parallel transfer) signs in through the agent without asking. The agent keeps the key in memory only, and quitting SFTP GUI ends it, so the next launch asks again. Its socket file is in the app's data folder (`%APPDATA%\sftp-gui`); it is readable by your Windows user, SYSTEM and Administrators, and while SFTP GUI is open any program running as you can use the unlocked key through it: the agent signs with the key but never hands it out over the socket (a program able to read the agent's memory, such as a debugger running as you, could still find it there). If the window is closed without unlocking, SFTP GUI still lets `sftp` try, and the error says what happened; that key is not asked for again (the transfer sessions never reopen the window) until you click Connect or Reconnect yourself. If you already run an `ssh-agent` of your own (`SSH_AUTH_SOCK` set and holding keys), SFTP GUI uses it and starts none.
- **A key with a passphrase, with Win32-OpenSSH:** load it into the Windows `ssh-agent` service yourself. The service is not running by default; an administrator enables it once (`Get-Service ssh-agent | Set-Service -StartupType Automatic; Start-Service ssh-agent` in an admin PowerShell), then `ssh-add` adds the key. The service keeps the key across reboots, so it is not asked for again at each launch. SFTP GUI uses that agent and does not start one.

The keys checked are the key files OpenSSH will try for that host, in its order, as `ssh -G user@host` reports them with the same options `sftp` gets: the key you picked for the host first (if any), then those named by `IdentityFile` in the host's `~/.ssh/config` block, or OpenSSH's defaults in `~/.ssh` (`id_rsa`, `id_ecdsa`, `id_ecdsa_sk`, `id_ed25519`, `id_ed25519_sk`). SFTP GUI expands `~`, `${VAR}` and the tokens `%%`, `%d`, `%h`, `%n`, `%p`, `%r`, `%u`, `%l` and `%L` in them; an `IdentityFile` with any other token (such as `%C` or `%i`) is not checked, and the error says so. `~` is your `HOME`, or your Windows profile folder when `HOME` is not set, as in Git for Windows; an MSYS2 or Cygwin setup whose home is elsewhere (`/home/<you>`) is not matched. Which passphrases are asked for: with "Default (ssh decides)", none if any of those key files has no passphrase (`sftp` uses that one directly); with a picked key, every key with a passphrase tried before the first one without (so a picked key with a passphrase is always asked for). The screen shows the outcome beside the key: "asked once per launch", or why not.

### Keyboard Shortcuts

| Key | Action |
|-----|--------|
| F5 | Refresh active pane |
| Backspace | Navigate up one directory |
| Ctrl+L | Focus path bar as editable input |
| Tab | Switch active pane |

## Contributing

This was built as a personal tool to solve a specific need. If you run into any problems or have improvements, feel free to submit a PR and I'll try to review it quickly.

Note: I've only tested on Windows 10 and 11 so far, so there are no guarantees on other operating systems.
