# @nsym/kit-intake

Authenticated trigger admission and event-rule router (`intake@1`) enforcing permanent `(source, eventId)` deduplication, trusted producer verification, taint stamping, and envelope-only event trigger rules.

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

- **Publishes:** `intake.accepted`, `intake.rejected`
- **Listens:** `*`
- **Delivery Policy:** `startAt: "latest"`, `onFailure: "dead-letter"`

## Owned State & Collections

- **Owns:** `intake_record`

| Collection | Indexes |
|---|---|
| `intake_records` | `by_event_key` (`source`, `eventId`), `by_intent` (`intentKey`) |

## Configuration (`configSchema`)

| Option | Type | Default | Required | Description |
|---|---|---|---|---|
| `requireTrustedProducer` | `boolean` | `true` | No | — |
| `trustedContextProducers` | `string[]` | `[]` | No | — |
| `maxEventClockSkewSeconds` | `integer` | `300` | No | *(min: 0)* |
| `triggers` | `object[]` | `[]` | No | Event triggers: each rule admits a task when a live event of type `on` matching every `where` path is committed. The prompt may name only envelope fields ({{type}}, {{id}}, {{source}}, {{runId}}, {{taskId}}, {{actorId}}); the payload reaches the task as a tainted context item. |

## Workspace Wiring

```yaml
level: review
kits:
  - "@nsym/kit-intake@0.1.0"
```
