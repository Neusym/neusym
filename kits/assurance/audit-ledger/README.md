# @neusym/kit-audit-ledger

Append-only FIPS 180-4 SHA-256 hash-chained audit ledger (`audit@1`) recording policy versions, tool executions, approvals, and guard refusals with optional HMAC keying and pullable external anchors. `anchorWitness` publishes the verified chain head as an external witness, written to `blobs@1` (with COMPLIANCE object-lock retention when `witnessRetentionDays` > 0) and/or sent through `notifier@1`; with `witnessEveryNEntries` > 0 the ledger does this automatically every N appended entries. An automatic witness that cannot be published is never dropped: the ledger publishes `audit.witness_failed` (`witnessSeq`, `code`, `reason`), with code `AUDIT_CHAIN_INVALID` when the chain does not verify (a tampered head is never anchored) or the failing call's code when `blobs@1` or `notifier@1` failed; that event is itself audited, and its append never triggers another witness.

## Manifest Overview

| Field | Value |
|---|---|
| **Kit ID** | `audit-ledger` |
| **Package** | `@neusym/kit-audit-ledger@0.1.0` |
| **Section** | `assurance` |
| **Status** | Built |
| **Edition** | Open Source (`Apache-2.0`) |
| **Minimum Level** | `execute` |
| **Provides Ports** | `audit@1` |
| **Requires Ports** | — |
| **Optional Ports** | `blobs@1`, `notifier@1`, `secrets@1` |

## Events

- **Publishes:** `audit.witness_failed`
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
| `witnessEveryNEntries` | `integer` | `0` | No | When > 0, automatically publishes an external audit witness every N appended entries. *(min: 0)* |
| `witnessRetentionDays` | `integer` | `0` | No | When > 0, requests COMPLIANCE WORM retention for N days when writing witnesses to blobs@1. *(min: 0)* |

## Workspace Wiring

```yaml
level: execute
kits:
  - "@neusym/kit-audit-ledger@0.1.0"
```
