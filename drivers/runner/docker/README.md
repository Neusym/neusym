# @neusym/driver-runner-docker

Hardened offline Docker container (--network=none, --cap-drop=ALL, read-only rootfs, bounded resources).

## Manifest Overview

| Field | Value |
|---|---|
| **Driver ID** | `runner-docker` |
| **Package** | `@neusym/driver-runner-docker@0.1.0` |
| **Port** | `runner@1` |
| **Target Profile** | `local` |
| **Status** | Built |
| **Edition** | Open Source (`Apache-2.0`) |
| **Network Access** | No (`network: false`) |
| **Capabilities** | `offline-container`, `sessions`, `interactive-sessions` |
| **Requires Ports** | — |

## Configuration (`configSchema`)

| Option | Type | Default | Required | Description |
|---|---|---|---|---|
| `network` | `string` | `"none"` | No | "none" (no network), "bridge" (Docker's default network, open egress), or the name of a user-defined network the operator created, such as an --internal network whose only way out is an allowlisting proxy. "host" and "container:..." are refused. *(pattern: `^(none|bridge|[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62})$`)* |
| `runtime` | `string` | — | No | *(minLength: 1)* |
| `defaultImage` | `string` | `"node:22-alpine"` | No | *(minLength: 1)* |
| `allowedImages` | `string[]` | — | No | — |
| `memory` | `string` | `"256m"` | No | *(pattern: `^[1-9][0-9]*[bBkKmMgG]?$`)* |
| `cpus` | `number` | `1` | No | *(min: 0.1, max: 64)* |
| `pidsLimit` | `integer` | `128` | No | *(min: 16, max: 16384)* |
| `tmpfsSize` | `string` | `"64m"` | No | *(pattern: `^[1-9][0-9]*[bBkKmMgG]?$`)* |
| `maxTimeoutMs` | `integer` | `120000` | No | *(min: 1000, max: 3600000)* |
| `maxPatchFileBytes` | `integer` | `1048576` | No | *(min: 1024)* |
| `maxPatchTotalBytes` | `integer` | `4194304` | No | *(min: 1024)* |
| `allowedMountRoots` | `string[]` | — | No | — |
| `defaultExcludeDirs` | `string[]` | — | No | Overrides the built-in default excludeDirs used when snapshotting host trees (set to [] for non-coding workspaces). |
| `defaultPatchIgnoreDirs` | `string[]` | — | No | Overrides the built-in default patch/archive ignore dirs (set to [] so folders like dist/ or target/ are preserved). |
| `extraSecretFilePatterns` | `string[]` | — | No | Additional wildcard patterns treated as confidential/secret files during host tree snapshots. |
| `allowWritableMounts` | `boolean` | `false` | No | — |
| `workspaces` | `object` | — | No | — |
| `user` | `string` | `"auto"` | No | *(minLength: 1)* |
| `sessionRootDir` | `string` | — | No | *(minLength: 1)* |
| `sessionTtlMs` | `integer` | `3600000` | No | *(min: 1000)* |
| `maxSessionArchiveBytes` | `integer` | `33554432` | No | *(min: 1024)* |
| `maxSessionFiles` | `integer` | `20000` | No | *(min: 1)* |
| `allowedRelaySocketDirs` | `string[]` | `[]` | No | — |
| `snapshotStrategy` | `"copy"` \| `"cow"` \| `"auto"` | `"copy"` | No | How base workspace directories are materialized into session workDirs ('copy', 'cow' kernel reflink, or 'auto' CoW with fallback). |
| `snapshotPoolDir` | `string` | — | No | Directory storing pre-warmed base tree snapshots (defaults to <sessionRootDir>/.snapshot-pool). *(minLength: 1)* |
| `snapshotPoolMaxEntries` | `integer` | `8` | No | Maximum LRU base tree entries retained in the snapshot pool. *(min: 1, max: 64)* |

## Profile / Override Binding

```json
{
  "runner": {
    "driver": "@neusym/driver-runner-docker",
    "config": {},
    "secrets": {}
  }
}
```

## Sessions shared by several processes

Workers that run as separate processes (or containers) may share one `sessionRootDir`. They
coordinate through lock files in `<sessionRootDir>/.locks/`, created with `O_EXCL` so they work on
macOS and Linux without native modules:

- `<sessionId>.claim` is held while a session's meta is read and written back. A lower claim epoch
  can never overwrite a higher one, and a new session is claimed before its tree is built, so two
  processes never both build it.
- `<sessionId>.busy` is held while a command runs in the session, or while an open, close, reap or
  export uses its files. A second command or an export gets `SESSION_BUSY` from any process; a
  takeover or a close first stops the old epoch's containers, then waits for the lock.

A lock left by a crashed process is taken over at once when that process ran on the same host
(same pid namespace), and otherwise once its file has not been touched for 60 s (10 s for a claim
lock); a held busy lock is touched every 5 s.

## Workers on several hosts

Each host snapshots its own base folder, so two hosts agree only when their folders hold the same tree. Nothing can go wrong silently when they do not: a session's base digest covers each path, its content, its permission bits and each symlink's target (never file times or the folder's location), an archive records the digest of the base it was made from, and applying it to a session whose base has another digest is refused (`SESSION_BASE_CHANGED`), as is opening a session whose base does not match `expectedBaseDigestSha256`. To share work across hosts, give every host the same tree for each base, for example a checkout of the same revision made under the same `umask` (permission bits count), and pass the digest along.

## When Docker itself fails

`docker run` exits 125 when the docker CLI or daemon failed before the command ran. The driver does
not return that as the command's result, which would read as the command failing (a verify step's
tests "failed"):

- The daemon is not reachable ("Cannot connect to the Docker daemon", "error during connect"): the
  call throws `RUNNER_UNAVAILABLE`, and a later attempt can succeed. `procedure-executor` requeues the
  step with a growing pause.
- The image is not present and could not be pulled ("Unable to find image", "No such image", "pull
  access denied"): the call throws `RUNNER_IMAGE_UNAVAILABLE`. A sandbox without network pulls
  nothing, so pull the image before running; waiting does not fix it.

A command that exits 125 itself, without such a message, is its own result. Closing a session waits
until its containers are gone (a command's container runs with `--rm`, which the daemon finishes after
the command returns), so its folder is never renamed while a container still holds a mount in it.

A command stopped by its timeout, its caller's signal or `close()` returns once its container is
removed. When the stop comes while `docker run` is still creating the container, the daemon finishes
the creation after the CLI is killed; the driver watches for that container for a few seconds and
removes it, so no container is left behind created and never started.

## Relay socket

A session's containers have no network. The relay socket is their one way out: a Unix socket on
the host (a proxy, such as one that forwards the agent's model API calls) that
`openSession({ relaySocketPath })` bind-mounts read-only into every container of the session at
`/run/neusym-relay/proxy.sock` (`RUNNER_RELAY_SOCKET_TARGET`). The `cli-executor` kit passes its
`relaySocketPath` config and the active run's identity (`runId`, `taskId`, `budgetScopeId`,
`traceId`) here.

For hosts that run multiple concurrent sessions (`concurrency > 1`) and bind one Unix socket per
session/epoch without passing bearer tokens into containers, the driver also accepts two runtime
callbacks (`env.runtime` or `DockerRunnerOptions`):

- `relaySocketProvider(ctx)`: called during `openSession` with `{ sessionId, tenantId, sessionKey,
  claimEpoch, runId?, taskId?, budgetScopeId?, traceId? }` and returns the host socket path for
  that session. The returned path goes through the exact same `allowedRelaySocketDirs` and
  socket-type validation as `relaySocketPath`. When a provider is configured, an `openSession` that
  also passes an explicit `relaySocketPath` is refused (`SESSION_SOURCE_INVALID`).
- `onSessionClosed({ sessionId, claimEpoch, reason, relaySocketPath? })`: best-effort host cleanup
  hook. `reason` is `closed` (`closeSession` removed the session folder), `reaped`
  (`reapExpiredSessions` removed it), `takeover` (a newer claim epoch replaced the session's
  relay socket), or `open_failed` (the open failed, or refused the socket, after the provider
  allocated it).

What the driver checks when the session opens:

- `allowedRelaySocketDirs` must list the socket's folder; it is empty by default, which turns the
  relay off (`RELAY_SOCKET_NOT_ALLOWED`).
- The path must be a socket, not a symlink or a file, and its real path must be inside one of
  those folders (`RELAY_SOCKET_NOT_ALLOWED`).
- The socket must already exist. If it does not (the relay is still starting, say), the open fails
  with `RELAY_SOCKET_UNAVAILABLE`, and a later attempt can succeed.

### Deployment requirements

The driver only adds `-v <socket>:/run/neusym-relay/proxy.sock:ro`. Whether a process in the
container can then connect depends on the runtime and the host:

- **Linux with the default runtime (runc):** works. This is the only setup the test suite proves
  end to end (`test/sessions.test.ts`, relay test: a container reaches a host echo server through
  the socket).
- **gVisor (`runtime: "runsc"`):** gVisor refuses connections to host Unix sockets by default; the
  mount appears in the sandbox, but connecting fails. Start `runsc` with host-socket access, in
  `/etc/docker/daemon.json`:

  ```json
  {
    "runtimes": {
      "runsc": { "path": "/usr/local/bin/runsc", "runtimeArgs": ["--host-uds=open"] }
    }
  }
  ```

  `open` lets the sandbox connect to existing host sockets, which is all the relay needs; `all`
  also lets it create them. Older `runsc` releases name the option differently
  (`--fsgofer-host-uds`); check `runsc help` for your version, restart Docker, and confirm the
  relay works before relying on it.
- **Docker Desktop (macOS, Windows):** the daemon runs in a Linux VM, and bind mounts from the host
  file system go through Docker Desktop's file sharing, which carries files but not a live socket
  endpoint: whatever appears at the mount point, a connection does not reach the process listening
  on the host. Run the relay, the runner and the Docker daemon on the same Linux machine
  instead: a Linux host, or a Linux VM in which all three run. On a Mac the relay test checks only
  the mount arguments and that a container without the mount has no network.

#### Running the Linux relay proof from a Mac

A Docker-in-Docker container gives the round trip what Docker Desktop lacks: the test process,
the socket and the daemon share one Linux file system. From the repository root, after
`npm run build` and `docker pull node:22-alpine`:

```sh
docker run -d --privileged --name neusym-linux-relay -v "$PWD":/work:ro docker:28-dind
docker exec neusym-linux-relay sh -c 'until docker info >/dev/null 2>&1; do sleep 1; done'
docker exec neusym-linux-relay apk add --no-cache nodejs
docker save node:22-alpine | docker exec -i neusym-linux-relay docker load
docker exec -w /work -e NEUSYM_FAIL_ON_SKIP=1 neusym-linux-relay node --test \
  drivers/runner/docker/dist/test/runner-docker.test.js drivers/runner/docker/dist/test/sessions.test.js
docker rm -f neusym-linux-relay
```

The relay test then takes its Linux branch: a `--network none` container sends `ping` through the
mounted socket and must read `echo:ping` back. `--privileged` is what Docker-in-Docker needs, so
run this on a development machine only. It proves runc; gVisor needs its own Linux host.
