# @nsym/kit-sandbox

Isolated offline code/command execution tool kit (`sandbox.exec` at `draft` effect) with zero-secret environment hygiene, output secret redaction, `blobs@1` overflow spill, and untrusted taint tagging.

## Manifest Overview

| Field | Value |
|---|---|
| **Kit ID** | `sandbox` |
| **Package** | `@nsym/kit-sandbox@0.1.0` |
| **Section** | `runtime` |
| **Status** | Built |
| **Edition** | Open Source (`Apache-2.0`) |
| **Minimum Level** | `draft` |
| **Provides Ports** | — |
| **Requires Ports** | `runner@1`, `blobs@1` |
| **Optional Ports** | `artifacts@1`, `secrets@1`, `tools@1` |

## Configuration (`configSchema`)

| Option | Type | Default | Required | Description |
|---|---|---|---|---|
| `maxExecInlineBytes` | `integer` | `16384` | No | *(min: 0)* |
| `defaultTimeoutMs` | `integer` | `10000` | No | *(min: 1)* |
| `maxTimeoutMs` | `integer` | `120000` | No | *(min: 1000, max: 3600000)* |
| `allowedCommands` | `string[]` | — | No | — |
| `allowedImages` | `string[]` | — | No | — |
| `allowedWorkspaces` | `string[]` | — | No | — |
| `defaultWorkspace` | `string` | — | No | *(minLength: 1)* |
| `enableArchiveVerify` | `boolean` | `false` | No | Registers `sandbox.verify_archive`; when true, boot fails unless `tools@1`, `artifacts@1` and runner sessions are bound. |
| `allowedVerifyCommands` | `object[]` | — | When `enableArchiveVerify` | Exact invocations `{ command, args?, cwd? }` the verifier may run; the call must match an entry's command, argv and cwd exactly. |

### `sandbox.verify_archive`

Applies a `cli-executor` tree-delta archive (`application/vnd.nsym.tree-delta+json`) to a fresh offline session (`runner.openSession` with `applyArchive`), runs one operator-allowlisted invocation, spills redacted stdout/stderr to `blobs@1`, and returns `untrusted: false` scalar metadata only: `passed`, `exitCode`, `timedOut`, `durationMs`, `archiveArtifactId`, `archiveTaskId`/`archiveRunId` (the producer), base/result digests, the `command`/`args`/`cwd` that ran, and the stdout/stderr blob hashes. Run through `procedure-executor`, that result is saved as a `trusted: true` evidence artifact that `completion-gate` `requiredEvidenceFields` (for example `{ path: 'passed', equals: true }`) can gate on. The archive is applied to the workspace's default session source, so a producer that used custom `baseDir`/exclude settings must use the same workspace defaults. Pair it with `cli-executor` lease enforcement so the producing agent cannot edit the files the verification runs.

## Workspace Wiring

```yaml
level: draft
kits:
  - "@nsym/kit-sandbox@0.1.0"
```
