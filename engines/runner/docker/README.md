# @nsym/engine-runner-docker

The `runner@1` driver that runs each command in a fresh, hardened container (`--network none`,
`--cap-drop=ALL`, read-only root file system, `no-new-privileges`, bounded memory, CPU and PIDs).
Persistent sessions keep a work folder per session under `sessionRootDir` and bind-mount it at
`/workspace` for every command.

## Relay socket

A session's containers have no network. The relay socket is their one way out: a Unix socket on
the host (a proxy, such as one that forwards the agent's model API calls) that
`openSession({ relaySocketPath })` bind-mounts read-only into every container of the session at
`/run/nsym-relay/proxy.sock` (`RUNNER_RELAY_SOCKET_TARGET`). The `cli-executor` kit passes its
`relaySocketPath` config and the active run's identity (`runId`, `taskId`, `budgetScopeId`,
`traceId`) here.

For hosts that run multiple concurrent sessions (`concurrency > 1`) and bind one Unix socket per
session/epoch without passing bearer tokens into containers, the driver also accepts two runtime
callbacks (`env.runtime` or `DockerRunnerOptions`):

- `relaySocketProvider(ctx)`: called during `openSession` (when `request.relaySocketPath` is not
  explicitly set) with `{ sessionId, tenantId, sessionKey, claimEpoch, runId?, taskId?,
  budgetScopeId?, traceId? }` and returns the host socket path for that session. The returned path
  goes through the exact same `allowedRelaySocketDirs` and socket-type validation as
  `relaySocketPath`.
- `onSessionClosed({ sessionId, relaySocketPath })`: best-effort host cleanup hook invoked after
  `closeSession` or `reapExpiredSessions` removes a session folder.

What the driver checks when the session opens:

- `allowedRelaySocketDirs` must list the socket's folder; it is empty by default, which turns the
  relay off (`RELAY_SOCKET_NOT_ALLOWED`).
- The path must be a socket, not a symlink or a file, and its real path must be inside one of
  those folders (`RELAY_SOCKET_NOT_ALLOWED`).
- The socket must already exist. If it does not (the relay is still starting, say), the open fails
  with `RELAY_SOCKET_UNAVAILABLE`, and a later attempt can succeed.

### Deployment requirements

The driver only adds `-v <socket>:/run/nsym-relay/proxy.sock:ro`. Whether a process in the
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
