# @nsym/kit-intake

Authenticated trigger admission and event-rule router (`intake@1`) enforcing permanent `(source, eventId)` deduplication, trusted producer verification, optional durable per-producer rate limiting and debounce (`producerRateLimit`, rejecting with `RATE_LIMITED` or `DEBOUNCED`), taint stamping, and envelope-only event trigger rules (with per-rule `cooldownMs`, `debounceMs` and `rateLimit` throttles).

## Manifest Overview

| Field | Value |
|---|---|
| **Kit ID** | `intake` |
| **Package** | `@nsym/kit-intake@0.1.0` |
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

- **Owns:** `intake_record`, `trigger_state`, `intake_rate_bucket`

| Collection | Indexes |
|---|---|
| `intake_records` | `by_event_key` (`source`, `eventId`), `by_intent` (`intentKey`) |
| `trigger_state` | `by_rule` (`ruleId`) |
| `intake_rate_buckets` | `by_scope` (`scope`) |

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
  - "@nsym/kit-intake@0.1.0"
```
