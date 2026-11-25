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
| **Optional Ports** | `secrets@1`, `tools@1` |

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

## Workspace Wiring

```yaml
level: draft
kits:
  - "@nsym/kit-sandbox@0.1.0"
```
