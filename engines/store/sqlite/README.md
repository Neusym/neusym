# @neusym/engine-store-sqlite

Built-in node:sqlite in WAL mode with synchronous=FULL set on connection open.

## Manifest Overview

| Field | Value |
|---|---|
| **Engine ID** | `store-sqlite` |
| **Package** | `@neusym/engine-store-sqlite@0.1.0` |
| **Port** | `store@1` |
| **Target Profile** | `local` |
| **Status** | Built |
| **Edition** | Open Source (`Apache-2.0`) |
| **Network Access** | No (`network: false`) |
| **Capabilities** | `durable`, `fencing`, `dialect:sqlite` |
| **Requires Ports** | — |

## Configuration (`configSchema`)

| Option | Type | Default | Required | Description |
|---|---|---|---|---|
| `path` | `string` | — | Yes | *(minLength: 1)* |

## Profile / Override Binding

```json
{
  "store": {
    "driver": "@neusym/engine-store-sqlite",
    "config": {},
    "secrets": {}
  }
}
```
