# @nsym/kit-audit-ledger

Append-only FIPS 180-4 SHA-256 hash-chained audit ledger (`audit@1`) recording policy versions, tool executions, approvals, and guard refusals with optional HMAC keying and pullable external anchors.

## Manifest Overview

| Field | Value |
|---|---|
| **Kit ID** | `audit-ledger` |
| **Package** | `@nsym/kit-audit-ledger@0.1.0` |
| **Section** | `assurance` |
| **Status** | Built |
| **Edition** | Open Source (`Apache-2.0`) |
| **Minimum Level** | `execute` |
| **Provides Ports** | `audit@1` |
| **Requires Ports** | — |
| **Optional Ports** | `secrets@1` |

## Events

- **Publishes:** —
- **Listens:** `*`

## Owned State & Collections

- **Owns:** `audit_entry`

| Collection | Indexes |
|---|---|
| `audit_entries` | `by_seq` (`seq`), `by_task` (`taskId`), `by_tenant` (`tenantId`) |
| `audit_head` | — |

## Configuration (`configSchema`)

| Option | Type | Default | Required | Description |
|---|---|---|---|---|
| `hashAlgorithm` | `"sha256"` | `"sha256"` | No | *(minLength: 1)* |
| `chainKeyTarget` | `string` | — | No | secrets@1 credential target whose leased value keys the chain (HMAC-SHA256). Set, every entry is keyed and verifyChain requires it, so someone who can write the store cannot recompute the chain. Unset, the chain is an unkeyed SHA-256 chain. *(minLength: 1)* |

## Workspace Wiring

```yaml
level: execute
kits:
  - "@nsym/kit-audit-ledger@0.1.0"
```
