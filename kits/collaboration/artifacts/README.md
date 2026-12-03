# @neusym/kit-artifacts

Immutable, versioned deliverable storage (`artifacts@1`) backed by SHA-256 content-addressed `blobs@1` with trust declarations (`trusted: true`) and optional `artifacts.save` / `artifacts.read` agent tools.

What evaluation work saves (a run in a non-live mode, such as an `evals` replay, or a task of a sandbox trial, read through optional `tasks@1`) is marked `evalInternal`. A live task's run never reads or lists it, so held-out cases and their outputs cannot leak into the work they judge; evaluation work and callers outside any task (the host, operators) still see it. The same content saved by live work is its own artifact.

## Manifest Overview

| Field | Value |
|---|---|
| **Kit ID** | `artifacts` |
| **Package** | `@neusym/kit-artifacts@0.1.0` |
| **Section** | `collaboration` |
| **Status** | Built |
| **Edition** | Open Source (`Apache-2.0`) |
| **Minimum Level** | `draft` |
| **Provides Ports** | `artifacts@1` |
| **Requires Ports** | `blobs@1` |
| **Optional Ports** | `redactor@1`, `tools@1` |

## Events

- **Publishes:** `artifact.created`
- **Listens:** —

## Owned State & Collections

- **Owns:** `artifact`

| Collection | Indexes |
|---|---|
| `artifacts` | `by_hash` (`sha256`), `by_key` (`key`), `by_task` (`taskId`), `by_goal` (`goalId`), `by_tenant` (`tenantId`) |
| `artifact_heads` | — |

## Configuration (`configSchema`)

No configuration options (`{}`).

## Workspace Wiring

```yaml
level: draft
kits:
  - "@neusym/kit-artifacts@0.1.0"
```
