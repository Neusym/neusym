# @neusym/kit-secrets

Scoped secret leasing and redaction kit (`secrets@1`) warming tenant refs from `vault@1`, revoking dynamic leases on call settlement (`releaseLease`, on any process sharing the store: only the lease id, ref id and expiry are stored, never the value), enforcing `allowedVaultKeys` (per tenant with `{tenantId}`, for example `tenants/{tenantId}/*`), scrubbing leased values (plus built-in and `redactPatterns` secret formats) across strings and nested structures, and blocking `output.release` of any output carrying one (`SECRET_LEAK_BLOCKED`, or `SECRETS_NOT_WARMED` while the tenant's static secrets are not warmed on this process, or another process registered a ref since this one warmed up). It also provides `redactor@1`: the warm-up, scrubbing and detection members alone, over the same values, for kits that only redact and so never get the members that lease or register credentials.

## Manifest Overview

| Field | Value |
|---|---|
| **Kit ID** | `secrets` |
| **Package** | `@neusym/kit-secrets@0.1.0` |
| **Section** | `safety` |
| **Status** | Built |
| **Edition** | Open Source (`Apache-2.0`) |
| **Minimum Level** | `review` |
| **Provides Ports** | `secrets@1`, `redactor@1` |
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
| `credential_refs_meta` | — |
| `credential_leases` | `by_ref` (`refId`) |

## Configuration (`configSchema`)

| Option | Type | Default | Required | Description |
|---|---|---|---|---|
| `defaultLeaseTtlSeconds` | `integer` | `60` | No | *(min: 1)* |
| `warmCacheTtlMs` | `integer` | `30000` | No | How long a process caches a tenant's static secret warm-up before re-reading credential_refs and vault values (0 refreshes on every check). A ref registered or changed on any process sharing the store ends the cache at once (registering an unchanged ref again does not). *(min: 0)* |
| `allowedVaultKeys` | `string[]` | — | No | Vault keys a credential ref may name: exact keys, or prefixes ending in '*'. '{tenantId}' in an entry stands for the tenant registering or leasing the ref (for example 'tenants/{tenantId}/*'), so each tenant names only its own keys; a tenant id holding '*' or the character after '{tenantId}' matches no such entry, and a prefix entry needs a separator before its '*' (INVALID_VAULT_KEY_PATTERN). When set, registering or leasing any other key is refused (VAULT_KEY_NOT_ALLOWED). Unset, any key is allowed: a workspace serving several tenants should set it, since the vault itself is not tenant-aware. |
| `redactBuiltInPatterns` | `boolean` | `true` | No | When true (default), redacts and blocks high-confidence secret formats (PEM private keys, cloud access key IDs, structured provider tokens) in addition to vault-leased values. |
| `redactPatterns` | `string[]` | — | No | Additional ECMAScript regular expression patterns whose matches are redacted and blocked as secrets across context, logs, and outputs. |

## Workspace Wiring

```yaml
level: review
kits:
  - "@neusym/kit-secrets@0.1.0"
```

Credential refs (which vault key a target leases) are registered by the host, never by a kit. A pack or workspace declares them as seeds, applied at boot for each tenant:

```yaml
domain:
  seeds:
    credentialRefs:
      - id: ticketing-token
        target: ticketing
        vaultKey: TICKETING_TOKEN
        ttlSeconds: 900
```

A seed names the vault key, never the value, and is checked against `allowedVaultKeys` like any other ref.
