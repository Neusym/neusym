# @neusym/kit-action-gate

Authority kit for `action.authorize` (`grants@1`). Once the kernel's level ceiling and earlier guards pass, it allows `read`/`draft` and requires a matching versioned, revocable grant for `execute`/`commit` (`GRANT_REQUIRED`, `GRANT_REVOKED`, `GRANT_EXPIRED`, `GRANT_GOAL_INACTIVE`, `GRANT_GOAL_STALE`). It adds standing seals as a fallback under `standingSealMode: "enforce"` (never for `commit`; `delegation.spawn` then needs an active seal, `STANDING_SEAL_REQUIRED`), automatic `goal.revised` invalidation, and `commit` approval deferral (`require_approval` while no usable grant exists).

A grant leaves the `active` set once it can authorize nothing more: the call that uses it `maxUses` times moves it to `spent`, and an `active` grant past `expiresAtMs` is moved to `expired` when the kit next issues a grant (until then the guard refuses it with `GRANT_EXPIRED`). Authorization reads only `active` grants, so its cost follows the grants still in force rather than every approval ever issued; a call whose only grant is spent reads as `GRANT_REQUIRED` (for a `commit`, a new approval).

The host issues, replaces and revokes standing seals (`hostMembers`; kits that read `grants@1` never get them). `replaceStandingSeal` changes what an active seal covers under the same id, as `neusym seeds apply` does for a changed seed; a revoked seal is never replaced, since revoking it was a decision against it.

## Manifest Overview

| Field | Value |
|---|---|
| **Kit ID** | `action-gate` |
| **Package** | `@neusym/kit-action-gate@0.1.0` |
| **Section** | `safety` |
| **Status** | Built |
| **Edition** | Open Source (`Apache-2.0`) |
| **Minimum Level** | `execute` |
| **Provides Ports** | `grants@1` |
| **Requires Ports** | — |
| **Optional Ports** | `goals@1` |
| **Authority For** | `action.authorize` |

## Extension Points

| Point | Kind | Stage | Phase | Optional |
|---|---|---|---|---|
| `action.authorize` | `guard` | `level-and-grant` | `authority` | No |
| `delegation.spawn` | `guard` | `delegation-policy` | `policy` | Yes |

## Events

- **Publishes:** `grant.issued`, `grant.revoked`, `standing_seal.changed`
- **Listens:** `goal.revised`

## Owned State & Collections

- **Owns:** `grant`, `standing_seal`

| Collection | Indexes |
|---|---|
| `grants` | `by_goal_rev` (`goalId`, `goalRevision`), `by_tenant` (`tenantId`), `by_status` (`status`) |
| `standing_seals` | `by_work_kind` (`workKind`), `by_tenant` (`tenantId`) |

## Configuration (`configSchema`)

| Option | Type | Default | Required | Description |
|---|---|---|---|---|
| `standingSealMode` | `"off"` \| `"enforce"` | `"off"` | No | *(minLength: 1)* |

## Workspace Wiring

```yaml
level: execute
kits:
  - "@neusym/kit-action-gate@0.1.0"
```
