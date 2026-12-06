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
- An encrypted key without a `.pub` (no readable fingerprint) counts as held once the agent holds any other key (`agent.ts` `notInAgent`): no window opens and sftp then asks in the pty, so the connect fails. Record the keys of each `ssh-add` run that exited 0, and treat a fingerprint-less key as held only if it is in that record.
- `:` in a target is sftp's `host:path` separator, while `ssh -G` keeps it in the host: allow `:` only inside `[...]`, and let an alias containing `:` fall back to its HostName like other unusable aliases.
- `Host a=b~c` is listed as two rows (`a`, `b~c`): the `ssh-config` library splits Host values at `=`; rejoin values whose separator is `=`.
- ConnectionForm: `.then(() => refresh(t))` after a key pick is not guarded by `sameTarget(committedRef.current, t)`, so a quick switch can show the previous host's key info (display only).
- Git's (MSYS) tools rewrite their arguments: an apostrophe in a path breaks `ssh-keygen -f` and `ssh -G -i`, `[...]` and `{a,b}` are globbed, a bare `~` host becomes the home path. Set `MSYS=noglob` for the tools and sftp, and refuse key paths or data folders containing `'` with a clear message.
- With "Default", an encrypted key without a `.pub` listed before an open key makes ssh ask for its passphrase in the pty: unlock such a key when it precedes the first open key, or word the passphrase line accordingly.
- README and CLAUDE.md: add that `:` splits off a remote path, and drop `a=b~c` as a host-list example until the `=` split is fixed.
