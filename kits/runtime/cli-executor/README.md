# `@nsym/kit-cli-executor`

Executor kit providing `executor@1` for running command-line agents inside persistent `runner@1` sessions via a bound `cli-harness@1` driver.

## Crash and Takeover Semantics (v1)

When a run is taken over by a new worker claim (higher `claimEpoch`), `cli-executor` reopens the runner session with `onTakeover: 'reset'` and checks `expectedBaseDigestSha256` against the digest pinned on the run's checkpoint. Any uncommitted in-progress files inside the previous session are discarded and the CLI agent starts again cleanly from the base tree.

Retaining partial in-session work across takeovers requires `onTakeover: 'adopt'` together with a CLI adapter capable of resuming its own conversation state; that is intentionally deferred beyond v1.

## Session Source, Image and Refusals

A task picks its session source with `procedureInput.session` (`workspace` or `baseDir`, plus `excludeDirs`, `excludePatterns`, `exportIgnoreDirs`); without one, the kit's `defaultSession` applies. The container image comes only from the kit's `image` config and is pinned in the run manifest. A task that sets `procedureInput.session.image` fails with `CLI_SESSION_IMAGE_NOT_ALLOWED` before any session opens.

Refusals that a retry would repeat end the task `failed` with the refusal's code instead of throwing, so a worker pool does not rerun the whole agent for each retry: `SESSION_ARCHIVE_TOO_LARGE`, `SESSION_UNREPRESENTABLE_ENTRY`, `SESSION_UNSAFE_SYMLINK`, `SESSION_BASE_CHANGED`, `SESSION_EXPIRED`, `RELAY_SOCKET_NOT_ALLOWED`, `UNKNOWN_RUNNER_WORKSPACE`, `CLI_ADAPTER_NOT_FOUND` and `INSTRUCTIONS_SHA256_MISMATCH`. Other errors (the runner being unavailable, `SESSION_BUSY`, `SESSION_NOT_FOUND`, uncoded I/O errors) still throw and are retried. A lost claim throws `LEASE_LOST`.

## Taint and Evidence

Because a CLI agent reads arbitrary files and produces output from them inside the session sandbox, every run is marked `tainted: true` from the start, its exported tree-delta archive is saved as an untrusted `evidence` artifact (`application/vnd.nsym.tree-delta+json`), and its completion observation is marked `untrusted: true`.
