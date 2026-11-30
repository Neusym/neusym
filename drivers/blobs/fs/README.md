# @neusym/driver-blobs-fs

Local filesystem SHA-256 content-addressed blob directory, one subdirectory per tenant.

## Manifest Overview

| Field | Value |
|---|---|
| **Driver ID** | `blobs-fs` |
| **Package** | `@neusym/driver-blobs-fs@0.1.0` |
| **Port** | `blobs@1` |
| **Target Profile** | `local` |
| **Status** | Built |
| **Edition** | Open Source (`Apache-2.0`) |
| **Network Access** | No (`network: false`) |
| **Capabilities** | `content-addressed`, `durable` |
| **Requires Ports** | — |

## Configuration (`configSchema`)

| Option | Type | Default | Required | Description |
|---|---|---|---|---|
| `rootDir` | `string` | — | Yes | *(minLength: 1)* |
| `legacyTenantId` | `string` | — | No | Tenant that owns blobs stored before blobs@1 became tenant-scoped; they move into its directory on start. *(minLength: 1)* |

## Profile / Override Binding

```json
{
  "blobs": {
    "driver": "@neusym/driver-blobs-fs",
    "config": {},
    "secrets": {}
  }
}
```
