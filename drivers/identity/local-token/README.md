# @neusym/driver-identity-local-token

Local Bearer token verifier and HMAC webhook signature + replay guard.

## Manifest Overview

| Field | Value |
|---|---|
| **Driver ID** | `identity-local-token` |
| **Package** | `@neusym/driver-identity-local-token@0.1.0` |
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
| `secretGraceSeconds` | `integer` | `300` | No | After the token or webhookSecret secret is rotated, the value it replaced is still accepted for this long. 0 refuses it at once, as after a leak. *(min: 0, max: 86400)* |

## Profile / Override Binding

```json
{
  "identity": {
    "driver": "@neusym/driver-identity-local-token",
    "config": {},
    "secrets": {}
  }
}
```
