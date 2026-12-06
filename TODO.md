# TODO

- Add ESLint and Prettier rules for the project
- Change build to generate a single .exe file on Windows
- Add right-click context menu rename option
- Resumable transfers — The sftp binary supports reget/reput which could be wired up.
- Replace the node-pty patch with the upstream release: once a stable node-pty (not a beta) includes microsoft/node-pty#922, pin it and remove `patches/node-pty@1.1.0.patch` and what came with it (CLAUDE.md, "Patched dependency", lists every piece). Check `pnpm view node-pty dist-tags versions` whenever work starts here.
- Report a disconnect mid-transfer: when the server drops a transfer session while a file is in flight, the failure is never shown (as in 0.2.0).
- node-pty's kill path forks a console-list helper process (`conpty_console_list_agent.js`) for every closed session; consider a lighter way to end sftp.
- `SftpSession.close()`: clear its 5-second fallback timer once the process has exited.
- Parse listings from MSYS2/Cygwin-hosted sftp-servers (Git for Windows' among them), which show `?` as the link count and full paths in `ls -la`.
