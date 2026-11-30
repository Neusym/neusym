# @neusym/engine-vault-env

Environment/local secret store with in-memory automatic secret redactor.

## Manifest Overview

| Field | Value |
|---|---|
| **Engine ID** | `vault-env` |
| **Package** | `@neusym/engine-vault-env@0.1.0` |
| **Port** | `vault@1` |
| **Target Profile** | `local` |
| **Status** | Built |
| **Edition** | Open Source (`Apache-2.0`) |
| **Network Access** | No (`network: false`) |
| **Capabilities** | `redact` |
| **Requires Ports** | — |

## Configuration (`configSchema`)

| Option | Type | Default | Required | Description |
|---|---|---|---|---|
| `prefix` | `string` | `""` | No | — |

## Profile / Override Binding

```json
{
  "vault": {
    "driver": "@neusym/engine-vault-env",
    "config": {},
    "secrets": {}
  }
}
```
