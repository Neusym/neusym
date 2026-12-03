# @neusym/kit-operation-journal

Write-ahead idempotent execution journal (`operations@1`) tracking `PREPARED → CONFIRMED / REJECTED / UNKNOWN` external writes, preventing duplicate mutations on retries/timeouts, locking restore mode, re-probing `UNKNOWN` outcomes with `sweepUnknown` (for tools with `supportsProbe`, via `tools@1` `probeOperation`, with exponential backoff up to `maxProbeAttempts`), and routing the rest to human reconciliation. A write left `PREPARED` for `preparedStaleMs` (its process stopped mid-call, or its outcome could not be saved) is marked `UNKNOWN` by the next `sweepUnknown`, then probed, or escalated through `notifier@1` when its tool cannot be probed. Each probe that leaves a write pending schedules an `op-probe:<opKey>:<attempt>` timer with `scheduler@1`; the journal listens for those timers firing (`signal.resolved`, kind `timer`) and probes that one operation then, so outcomes settle on their own schedule between sweeps; a call that was only slow saves its own outcome over that mark when it returns. Through `tools@1` every write arrives keyed: the gateway gives it the caller's `opKey`, a business key from its tool's `opKeyFields`, or an `auto:` key from its task, run (or trace), model call id, tool and arguments, so a repeat of the same call replays the first outcome while a separate call making the same write runs it again. A write that reaches the journal with no key at all (not through the gateway) gets one the same way, without the call id. `requireBusinessOpKeyOnWrite` refuses `auto:`-keyed writes (`BUSINESS_OP_KEY_REQUIRED`), so every write is keyed by the business operation it performs. Records are stored under `op_<first 128 bits of SHA-256 of the key>`; a record an older journal wrote under its 53-bit `stableHash` id is still found (and updated in place).

Only live work is journaled. An `execute` or `commit` call in `shadow` or `simulation` mode that reaches the journal (no gate stage before it, such as an eval replay's recording or a simulation dry run, answered it) is refused with `SHADOW_SIDE_EFFECT_BLOCKED` and marked not started: it writes no record and no `operation.changed`, and its tool never runs. Reads pass through in every mode.

## Manifest Overview

| Field | Value |
|---|---|
| **Kit ID** | `operation-journal` |
| **Package** | `@neusym/kit-operation-journal@0.1.0` |
| **Section** | `runtime` |
| **Status** | Built |
| **Edition** | Open Source (`Apache-2.0`) |
| **Minimum Level** | `execute` |
| **Provides Ports** | `operations@1` |
| **Requires Ports** | — |
| **Optional Ports** | `redactor@1`, `tools@1`, `notifier@1`, `scheduler@1` |

## Extension Points

| Point | Kind | Stage | Phase | Optional |
|---|---|---|---|---|
| `action.authorize` | `guard` | `restore-and-param-guard` | `precheck` | No |
| `action.execute` | `intercept` | `journal-intent` | `journal` | No |
| `task.complete` | `guard` | `no-open-operations` | `precheck` | No |

## Events

- **Publishes:** `operation.changed`, `signal.resolved`
- **Listens:** `signal.resolved`

## Owned State & Collections

- **Owns:** `operation`

| Collection | Indexes |
|---|---|
| `operations` | `by_op_key` (`opKey`), `by_status` (`status`), `by_task` (`taskId`), `by_tenant` (`tenantId`) |

## Configuration (`configSchema`)

| Option | Type | Default | Required | Description |
|---|---|---|---|---|
| `probeBaseDelayMs` | `integer` | `1000` | No | *(min: 1)* |
| `probeMaxDelayMs` | `integer` | `60000` | No | *(min: 1)* |
| `maxProbeAttempts` | `integer` | `5` | No | *(min: 1)* |
| `preparedStaleMs` | `integer` | `900000` | No | How long a write may stay PREPARED before sweepUnknown takes it for lost (its process stopped, or its outcome could not be saved) and marks it UNKNOWN, to be probed or reconciled. *(min: 1000)* |
| `requireBusinessOpKeyOnWrite` | `boolean` | `false` | No | Refuse an execute or commit call whose operation key is a made-up auto: key (BUSINESS_OP_KEY_REQUIRED): every write must carry a caller opKey or a business key from its tool's opKeyFields, so the same business operation is one journal record wherever it is made. |
| `requireDurableStore` | `boolean` | `false` | No | Refuse to start unless the bound store@1 driver advertises the durable capability (DURABLE_STORE_REQUIRED): a journal kept in memory forgets PREPARED and UNKNOWN writes on restart, so a retry could run them twice. Turn it on in production. |

## Workspace Wiring

```yaml
level: execute
kits:
  - "@neusym/kit-operation-journal@0.1.0"
```
