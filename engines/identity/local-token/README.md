# @neusym/engine-identity-local-token

Local Bearer token verifier and HMAC webhook signature + replay guard.

## Manifest Overview

| Field | Value |
|---|---|
| **Engine ID** | `identity-local-token` |
| **Package** | `@neusym/engine-identity-local-token@0.1.0` |
| **Port** | `identity@1` |
| **Target Profile** | `local` |
| **Status** | Built |
| **Edition** | Open Source (`Apache-2.0`) |
| **Network Access** | No (`network: false`) |
| **Capabilities** | `bearer`, `hmac-webhook` |
| **Requires Ports** | — |

## Configuration (`configSchema`)

| Option | Type | Default | Required | Description |
|---|---|---|---|---|
| `defaultTenantId` | `string` | `"default"` | No | *(minLength: 1)* |
| `defaultActorId` | `string` | `"operator"` | No | *(minLength: 1)* |
| `defaultRoles` | `string[]` | `["operator","approver","client"]` | No | — |
| `defaultWebhookSource` | `string` | `"default"` | No | *(minLength: 1)* |
| `webhookReplayWindowMs` | `integer` | `300000` | No | *(min: 1000)* |

## Profile / Override Binding

```json
{
  "identity": {
    "driver": "@neusym/engine-identity-local-token",
    "config": {},
    "secrets": {}
  }
}
```
