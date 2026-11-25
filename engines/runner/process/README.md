# @nsym/engine-runner-process

Test-only child-process runner for kit unit tests; never executes untrusted agent code.

## Manifest Overview

| Field | Value |
|---|---|
| **Engine ID** | `runner-process` |
| **Package** | `@nsym/engine-runner-process@0.1.0` |
| **Port** | `runner@1` |
| **Target Profile** | `test-only` |
| **Status** | Built |
| **Edition** | Open Source (`Apache-2.0`) |
| **Network Access** | No (`network: false`) |
| **Capabilities** | `test-only`, `sessions` |
| **Requires Ports** | — |

## Configuration (`configSchema`)

| Option | Type | Default | Required | Description |
|---|---|---|---|---|
| `testOnly` | `boolean` | `true` | No | — |
| `maxTimeoutMs` | `integer` | `120000` | No | *(min: 1000, max: 3600000)* |
| `maxPatchFileBytes` | `integer` | `1048576` | No | *(min: 1024)* |
| `maxPatchTotalBytes` | `integer` | `4194304` | No | *(min: 1024)* |
| `allowedMountRoots` | `string[]` | — | No | — |
| `defaultExcludeDirs` | `string[]` | — | No | Overrides the built-in default excludeDirs used when snapshotting host trees (set to [] for non-coding workspaces). |
| `defaultPatchIgnoreDirs` | `string[]` | — | No | Overrides the built-in default patch/archive ignore dirs (set to [] so folders like dist/ or target/ are preserved). |
| `extraSecretFilePatterns` | `string[]` | — | No | Additional wildcard patterns treated as confidential/secret files during host tree snapshots. |
| `sessionRootDir` | `string` | — | No | *(minLength: 1)* |
| `sessionTtlMs` | `integer` | `3600000` | No | *(min: 1000)* |
| `maxSessionArchiveBytes` | `integer` | `33554432` | No | *(min: 1024)* |
| `maxSessionFiles` | `integer` | `20000` | No | *(min: 1)* |
| `workspaces` | `object` | — | No | — |

## Profile / Override Binding

```json
{
  "runner": {
    "driver": "@nsym/engine-runner-process",
    "config": {},
    "secrets": {}
  }
}
```
