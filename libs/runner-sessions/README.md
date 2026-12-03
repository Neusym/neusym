# @neusym/lib-runner-sessions

The host side that the `runner@1` drivers share. `@neusym/driver-runner-docker`, `@neusym/driver-runner-process` and `@neusym/driver-runner-firecracker` differ in how they start a command (a container, a child process, a microVM); everything around the command is the same code, kept here once.

| Export | What it does |
|---|---|
| `createSessionManager(config, hooks)` | Persistent sessions: `openSession`, `execInSession`, `spawnInSession`, `readSessionFiles`, `exportSessionArchive`, `closeSession`, `reapExpiredSessions`. A session folder under `sessionRootDir` holds the work tree, its base entries and a meta file with the tenant, the claim epoch and the expiry. A higher claim epoch takes the session over (reset or adopt); a lower one is refused with `FENCE_STALE`. The driver supplies `hooks`: how to run a command (`execCommand`, `spawnCommand`), how to stop the commands of an epoch and older ones (`stopSession`), and optionally how to lay out relative mounts (`prepareRelativeMounts`). |
| `snapshotTree`, `scanTree`, `diffTrees`, `readSessionFileNoFollow` | Session trees: copy a base folder (permission bits, symlinks that stay inside the tree, no secret files), list a tree without following links, and diff two listings into archive entries. |
| `applySessionArchiveToDir`, `applySessionArchivesToDir` | Apply one archive, or several parallel ones with a conflict strategy (`fail`, `text-merge-3way`, `ast-merge-3way` through `@neusym/lib-workspace-merge`, or an `ExternalStructuredMerger`), to a folder on disk. A link that would lead outside the folder is refused. |
| `materializeFromSnapshotPool` | The copy-on-write snapshot pool (`snapshotStrategy: "cow"` or `"auto"`): one pre-copied tree per base folder and filter, cloned into each new session with reflinks where the file system has them. |
| `acquireFileLock`, `tryAcquireFileLock`, ... | Lock files shared by every process using the same folder. A lock left by a crashed holder is taken over (dead pid on this host, or older than its stale age). |
| `planOneShotRun`, `prepareOneShotWorkDir`, `readMountSpecs` | One-shot runs (`exec`): read the request once and check what was read (command, paths, workspace or `baseDir` under `allowedMountRoots`, mounts with the driver's own rules), so a getter or proxy cannot show the checks one path and the host another; build a fresh work tree (the base folder without excluded folders and secret files, the request's files, each relative mount as an empty mount point or a private copy), and, once the command has ended, return its result with the patches asked for (none from a run that timed out). |
| `captureOutput`, `killProcessTree`, `commandTimeoutMs`, `commandMaxOutputBytes`, `notStartedResult`, `notStartedProcess` | What every driver does around a command: keep at most `maxOutputBytes` of each stream while passing the text on, kill a command's whole process group, apply runner@1's default and maximum limits, and answer for a command whose caller stopped it before it started. |
| `copyRelativeMounts` | A session hook (`prepareRelativeMounts`) for drivers whose command runs on the host or may: each relative mount becomes a private copy, never a symlink a command could write through. |

## Concurrency

Several worker processes may share one `sessionRootDir` and one snapshot pool. A session's claim lock (`<root>/.locks/<sessionId>.claim`) is held while its meta is read and written back, so a lower epoch never overwrites a higher one; its busy lock (`.busy`) is held while a command runs or an open, close, reap or export uses its files. A closed session's folder and an evicted pool entry are renamed away first and deleted after, so nothing copies a tree with files missing. `jj` runs as an async child process, never blocking the event loop.

## Rules

This lib does I/O, so it has its own entry in `scripts/boundaries/rules.json` (`libs/runner-sessions`) rather than the pure `libs/*` rule: `node:fs`, `node:path`, `node:crypto`, `node:child_process` (for `jj`) and `node:os`, the clock, and no network or code loading. Only drivers and apps may depend on it; `npm run check` refuses a kit, a pure lib or `core/operator` that does. Unlike a pure lib, it imports values from `@neusym/contract-runner` (error codes, archive and path checks), as the drivers do.
