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

This means you get your OpenSSH's post-quantum KEX (10.0 and newer), your `~/.ssh/config` settings, your keys, and your `known_hosts` trust — all automatically, with no extra supply chain dependencies.

## Features

- Dual-pane file browser (local left, remote right) with draggable splitter
- Drag-and-drop transfers with progress bars, speed, and ETA
- SSH config and known_hosts parsing with searchable host list
- Host key verification dialog on first connect
- Key-based auth only — never types a server password
- A key with a passphrase is unlocked once per launch, typed into `ssh-add`'s own window so it never passes through the app (see [Keys and passphrases](#keys-and-passphrases))
- Auto-reconnect on unexpected disconnection
- Window size and position remembered across sessions

## Prerequisites

- [Node.js](https://nodejs.org/) (LTS)
- [pnpm](https://pnpm.io/)
- [Visual Studio Build Tools](https://visualstudio.microsoft.com/downloads/#build-tools-for-visual-studio-2022) with the C++ workload and Spectre-mitigated libs (required by `node-pty`). Install Build Tools first via winget, then add the workload from an **admin PowerShell**:
  ```powershell
  winget install -e --id Microsoft.VisualStudio.BuildTools
  Start-Process -Wait -Verb RunAs -FilePath "C:\Program Files (x86)\Microsoft Visual Studio\Installer\vs_installer.exe" -ArgumentList 'install --add Microsoft.VisualStudio.Workload.VCTools --add Microsoft.VisualStudio.Component.VC.Runtimes.x86.x64.Spectre --includeRecommended --passive'
  ```
- OpenSSH with `sftp.exe` on PATH: [Win32-OpenSSH](https://github.com/PowerShell/Win32-OpenSSH), or the OpenSSH that [Git for Windows](https://gitforwindows.org/), MSYS2 or Cygwin ships. The one first in PATH is used. Windows' built-in OpenSSH (8.1, no post-quantum key exchange) is used only when there is no other.

## Build

```bash
pnpm install
pnpm build       # Compile to out/
pnpm package     # Package portable .exe to dist/
```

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

### Keys and passphrases

- **A key without a passphrase** needs nothing: `sftp` reads it directly.
- **A key with a passphrase, with Git for Windows', MSYS2's or Cygwin's OpenSSH:** on the first connect, SFTP GUI starts its own `ssh-agent` and opens a window titled "SFTP GUI: type your SSH key's passphrase". Type it there, into `ssh-add` itself: the passphrase never passes through SFTP GUI. Every session after that (browsing and each parallel transfer) signs in through the agent without asking. The agent keeps the key in memory only, and quitting SFTP GUI ends it, so the next launch asks again. Its socket file is in the app's data folder (`%APPDATA%\sftp-gui`), readable only by your Windows user.
- **A key with a passphrase, with Win32-OpenSSH:** load it into the Windows `ssh-agent` service yourself (`ssh-add`). SFTP GUI uses that agent and does not start one.

The keys checked are OpenSSH's defaults in `~/.ssh` (`id_ed25519`, `id_ecdsa`, `id_ed25519_sk`, `id_ecdsa_sk`, `id_rsa`).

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
