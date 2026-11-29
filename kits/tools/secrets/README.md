# @nsym/kit-secrets

Scoped secret leasing and redaction kit (`secrets@1`) warming tenant refs from `vault@1`, revoking dynamic leases on call settlement (`releaseLease`), enforcing `allowedVaultKeys`, scrubbing leased values (plus built-in and `redactPatterns` secret formats) across strings and nested structures, and blocking `output.release` of any output carrying one (`SECRET_LEAK_BLOCKED`, or `SECRETS_NOT_WARMED` while the tenant's static secrets are not warmed on this process).

## Manifest Overview

| Field | Value |
|---|---|
| **Kit ID** | `secrets` |
| **Package** | `@nsym/kit-secrets@0.1.0` |
| **Section** | `tools` |
| **Status** | Built |
| **Edition** | Open Source (`Apache-2.0`) |
| **Minimum Level** | `review` |
| **Provides Ports** | `secrets@1` |
| **Requires Ports** | `vault@1` |
| **Optional Ports** | — |

## Extension Points

| Point | Kind | Stage | Phase | Optional |
|---|---|---|---|---|
| `context.build` | `filter` | `secret-redact` | `redact` | Yes |
| `output.release` | `guard` | `secret-leak-guard` | `secret-leak` | Yes |

## Owned State & Collections

- **Owns:** `credential_ref`

| Collection | Indexes |
|---|---|
| `credential_refs` | `by_target` (`target`), `by_tenant` (`tenantId`) |

## Configuration (`configSchema`)

| Option | Type | Default | Required | Description |
|---|---|---|---|---|
| `defaultLeaseTtlSeconds` | `integer` | `60` | No | *(min: 1)* |
| `warmCacheTtlMs` | `integer` | `30000` | No | How long a process caches a tenant's static secret warm-up before re-reading credential_refs and vault values (0 refreshes on every check). *(min: 0)* |
| `allowedVaultKeys` | `string[]` | — | No | Vault keys a credential ref may name: exact keys, or prefixes ending in '*'. When set, registering or leasing any other key is refused (VAULT_KEY_NOT_ALLOWED). Unset, any key is allowed. |
| `redactBuiltInPatterns` | `boolean` | `true` | No | When true (default), redacts and blocks high-confidence secret formats (PEM private keys, cloud access key IDs, structured provider tokens) in addition to vault-leased values. |
| `redactPatterns` | `string[]` | — | No | Additional ECMAScript regular expression patterns whose matches are redacted and blocked as secrets across context, logs, and outputs. |

## Workspace Wiring

```yaml
level: review
kits:
  - "@nsym/kit-secrets@0.1.0"
```
