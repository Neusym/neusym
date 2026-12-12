# @neusym/kit-sandbox

Isolated offline code/command execution tool kit (`sandbox.exec` at `draft` effect) with zero-secret environment hygiene, output secret redaction, `blobs@1` overflow spill, and untrusted taint tagging.

## Manifest Overview

| Field | Value |
|---|---|
| **Kit ID** | `sandbox` |
| **Package** | `@neusym/kit-sandbox@0.1.0` |
| **Section** | `runtime` |
| **Status** | Built |
| **Edition** | Open Source (`Apache-2.0`) |
| **Minimum Level** | `draft` |
| **Provides Ports** | — |
| **Requires Ports** | `runner@1`, `blobs@1` |
| **Optional Ports** | `artifacts@1`, `redactor@1`, `tools@1` |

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
| `enableArchiveVerify` | `boolean` | `false` | No | Registers sandbox.verify_archive and sandbox.integrate_archives; when true, boot fails unless tools@1, artifacts@1 and runner sessions are bound. |
| `allowBaseDir` | `boolean` | `false` | No | Allows sandbox.verify_archive to accept a dynamic baseDir (validated against the runner driver's allowedMountRoots) instead of a named workspace. |
| `maxVerifyLogBytes` | `integer` | `65536` | No | Maximum UTF-8 bytes of redacted verification output saved as an untrusted data artifact by sandbox.verify_archive (0 disables saving the log artifact). *(min: 0)* |
| `verifyMounts` | `object[]` | — | No | Operator-configured read-only host directories mounted into sandbox.verify_archive sessions (e.g. an external verification harness mounted under /opt/verifier when verifying dynamic baseDir targets). |
| `allowedVerifyCommands` | `object[]` | — | No | Exact verification invocations sandbox.verify_archive may run (required non-empty when enableArchiveVerify is true): each { command, args, cwd } allows exactly that argv (no args when omitted) in that working directory. The model picks an entry; it never supplies free arguments. |

### `sandbox.verify_archive`

Applies a `cli-executor` tree-delta archive (`application/vnd.neusym.tree-delta+json`), or several via `archiveArtifactIds` merged with `conflictStrategy` (`fail`, `text-merge-3way`, `ast-merge-3way`), to a fresh offline session (`runner.openSession` with `applyArchive`/`applyArchives`), runs one operator-allowlisted invocation, spills redacted stdout/stderr to `blobs@1` (plus a bounded redacted log `data` artifact, `logArtifactId`), and returns `untrusted: false` scalar metadata only: `passed`, `exitCode`, `timedOut`, `durationMs`, `retryVisible`, `archiveArtifactId`, `archiveTaskId`/`archiveRunId` (the producer, single archive only), base/result digests, the `command`/`args`/`cwd` that ran, and the stdout/stderr blob hashes. With `expectBaseFail: true` it first runs the invocation on the unmodified base and returns `passed: false, baseFailed: false` if the base does not fail. Run through `procedure-executor`, that result is saved as a `trusted: true` evidence artifact that `completion-gate` `requiredEvidenceFields` (for example `{ path: 'passed', equals: true }`) can gate on. The archive is applied to the session source named by `workspace` (default `defaultWorkspace`) or, with `allowBaseDir: true`, `baseDir`, using that source's default exclude settings, so a producer that used custom exclude settings must use the same defaults. Pair it with `cli-executor` lease enforcement so the producing agent cannot edit the files the verification runs.

`sandbox.integrate_archives` (registered with it) merges several archives (default `ast-merge-3way`), checks cross-archive exported symbol drift (unless `checkSymbolDrift: false`; an archive that makes the same change to a module as the one that changed its exports was written against the change and is no drift), runs one allowlisted invocation on the merged tree, and saves the merged tree-delta archive (`mergedArchiveArtifactId`) or, on a merge conflict, a conflict bundle artifact (`status: 'conflict'`, `conflictArtifactId`). It merges any number of archives and reports every conflicting path, not only the first: `conflictPath` (the first), `conflictPaths` (up to 50) and `conflictPathCount`; the bundle keeps every path and, for a 3-way merge, each file's reason and hunks (`conflictFiles`), so a fixer can be told all of them at once. Whether drift was looked for is evidence of its own: `symbolDriftCheck` is `checked`, `not_needed` (one archive), `off` (the caller passed `checkSymbolDrift: false`) or `unsupported` (the runner has no `readSessionFiles`), and a passing merge that was not checked reports `status: 'integrated_unchecked'`, never `integrated`. With `failOnSymbolDrift: true` (also echoed as evidence), an unchecked merge does not pass. A completion gate can require `{ path: 'status', equals: 'integrated' }` or `{ path: 'symbolDriftCheck', equals: 'checked' }`. Its result is trusted only while it holds kit-computed values: once it carries drift findings or a conflict path (text from the agents' own code), it is marked untrusted and taints the run.

## Workspace Wiring

```yaml
level: draft
kits:
  - "@neusym/kit-sandbox@0.1.0"
```
