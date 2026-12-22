# @neusym/kit-intake

Authenticated trigger admission (`intake@1`): the front door that turns a webhook, operator call or platform event into a task, enforcing permanent `(source, eventId)` deduplication, trusted producer verification, optional durable per-producer rate limiting and debounce (`producerRateLimit`, rejecting with `RATE_LIMITED` or `DEBOUNCED`), taint stamping, and envelope-only event trigger rules (with per-rule `cooldownMs`, `debounceMs` and `rateLimit` throttles).

Intake admits work; it does not decide among destinations. A trigger rule matches an event's envelope and admits one task for it. Choosing where an event should go (symbolic rules plus a taint-isolated LLM check, with audited route decisions) is the Enterprise `event-router` kit, which creates the task for the route it picks through `tasks@1`.

## Manifest Overview

| Field | Value |
|---|---|
| **Kit ID** | `intake` |
| **Package** | `@neusym/kit-intake@0.1.0` |
| **Section** | `tasks` |
| **Status** | Built |
| **Edition** | Open Source (`Apache-2.0`) |
| **Minimum Level** | `review` |
| **Provides Ports** | `intake@1` |
| **Requires Ports** | `tasks@1` |
| **Optional Ports** | — |

## Extension Points

- **Runs:** `trigger.admit`

## Events

- **Publishes:** `intake.accepted`, `intake.rejected`, `external.event.received`
- **Listens:** `*`
- **Delivery Policy:** `startAt: "latest"`, `onFailure: "dead-letter"`

## Owned State & Collections

- **Owns:** `intake_record`, `trigger_state`, `intake_rate_bucket`, `intake_intent_head`, `intake_producer`

| Collection | Indexes |
|---|---|
| `intake_records` | `by_event_key` (`source`, `eventId`), `by_intent` (`intentKey`) |
| `trigger_state` | `by_rule` (`ruleId`) |
| `intake_rate_buckets` | `by_scope` (`scope`) |
| `intake_intent_heads` | — |
| `intake_producers` | — |

## Admission Checks

- **Declared tenant.** `admit` and `ingestEvent` refuse an envelope whose `declaredTenantId` is not `ctx.tenantId` (or is missing) with `TENANT_MISMATCH` (`intake.rejected`), whether or not a `trigger.admit` tenancy guard is loaded. A refused envelope claims nothing.
- **Producer tokens.** `registerTrustedProducer(ctx, producerId, token, { replace? })` (host only) registers a token in `ctx`'s tenant; in any other tenant the producer counts as not registered (`UNKNOWN_PRODUCER`, or unauthenticated when `requireTrustedProducer` is off), so a producer that sends to several tenants is registered in each. A producer's live tokens are kept in `intake_producers`, only as hashes keyed by tenant and producer, so every process sharing the store authenticates them, also after a restart. They are the `MAX_LIVE_PRODUCER_TOKENS` (16) registered last, a token registered again counting as new: processes that each register their own token for one producer (each CLI session, each server replica's ingest callers) all keep authenticating. `replace: true` ends the producer's other tokens, for a rotated secret (the server registers its configured webhook tokens so). A process also authenticates the token it registered last for a producer itself (for up to 10,000 producers, least recently used dropped first), even once the stored set dropped it.
- **Task fields.** A trigger's `goalId`, `workerRole`, `priority`, `urgency`, `agentDefId` or `agentDefName` (the agent by name, resolved when the task's run starts), `procedureInput`, `outputSchema`, `scopeId` and `acceptanceCriteria` are forwarded to `tasks@1.createTask`, which checks them before the event is claimed (an invalid list of criteria is refused with its code). `scopeId` chooses the budget the task is charged to, so it is taken only from a producer that authenticated with its registered token: from any other (an unregistered producer while `requireTrustedProducer` is off, or a trigger rule) the trigger is refused with `UNTRUSTED_SCOPE_ID`, and a blank one is `MALFORMED_TRIGGER`. Acceptance criteria only add checks a completion must pass, so they are forwarded from any producer, as `outputSchema` and `procedureInput` are.
- **Intent ordering.** The stale-event check for an `intentKey` reads one `intake_intent_heads` document per (kind, producer, intent) holding the newest accepted timestamp, and the claim of each accepted event moves that head in the same commit (a concurrent admission of the same intent retries against the new head). An intent with no head yet (new, or last accepted before heads existed) is ordered against its stored `intake_records` once.
- **Trigger throttles.** A trigger rule's `debounceMs`, `cooldownMs` and `rateLimit` are decided after every other admission check and taken in the same commit as the event's claim, so only an admitted firing uses a slot: a refused admission (a guard, a stale event, a task `tasks@1` would refuse) or a crash before the claim leaves the slot free, and a redelivery of an already claimed match skips the throttle and creates its missing task. A throttled match is refused visibly: `intake.rejected` with `source: "event:<ruleId>"`, the event's id, and code `TRIGGER_COOLDOWN`, `RATE_LIMITED` or `DEBOUNCED`.

## Configuration (`configSchema`)

| Option | Type | Default | Required | Description |
|---|---|---|---|---|
| `requireTrustedProducer` | `boolean` | `true` | No | — |
| `trustedContextProducers` | `string[]` | `[]` | No | — |
| `maxEventClockSkewSeconds` | `integer` | `300` | No | *(min: 0)* |
| `producerRateLimit` | `object` | — | No | — |
| `triggers` | `object[]` | `[]` | No | Event triggers: each rule admits a task when a live event matching `on` / `onAny` (exact, `<prefix>.*`, or `*`) and symbolic `where` predicates is committed. The prompt may name only envelope fields ({{type}}, {{id}}, {{source}}, {{runId}}, {{taskId}}, {{actorId}}). |

## Workspace Wiring

```yaml
level: review
kits:
  - "@neusym/kit-intake@0.1.0"
```
