# @neusym/driver-runner-process

Test-only child-process runner for kit unit tests; never executes untrusted agent code.

## Manifest Overview

| Field | Value |
|---|---|
| **Driver ID** | `runner-process` |
| **Package** | `@neusym/driver-runner-process@0.1.0` |
| **Port** | `runner@1` |
| **Target Profile** | `test-only` |
| **Status** | Built |
| **Edition** | Open Source (`Apache-2.0`) |
| **Network Access** | No (`network: false`) |
| **Capabilities** | `test-only`, `sessions`, `interactive-sessions` |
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
| `snapshotStrategy` | `"copy"` \| `"cow"` \| `"auto"` | `"copy"` | No | How base workspace directories are materialized into session workDirs ('copy', 'cow' kernel reflink, or 'auto' CoW with fallback). |
| `snapshotPoolDir` | `string` | — | No | Directory storing pre-warmed base tree snapshots (defaults to <sessionRootDir>/.snapshot-pool). *(minLength: 1)* |
| `snapshotPoolMaxEntries` | `integer` | `8` | No | Maximum LRU base tree entries retained in the snapshot pool. *(min: 1, max: 64)* |
| `workspaces` | `object` | — | No | — |

## Profile / Override Binding

```json
{
  "runner": {
    "driver": "@neusym/driver-runner-process",
    "config": {},
    "secrets": {}
  }
}
```
