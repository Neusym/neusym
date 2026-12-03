# @neusym/kit-observability

Event-to-telemetry forwarding kit exporting every event as a telemetry event (carrying its run, task and span ids so it joins the run's span tree), redacted event payloads (respecting capture ceilings; the tenant's redactor@1 cache is warmed before each redaction, so a freshly started process or a delivery-only worker never exports a payload it could not yet redact, and a failed warm-up fails the delivery instead), and one cost record per `model.called` event to `telemetry@1`. A model call's event is exported first and its cost last, in the `model.called` listener (the wildcard listener skips model calls), so a delivery retried after a failed export never records the cost twice (and one whose cost export failed does not export its event again in the same process).

## Manifest Overview

| Field | Value |
|---|---|
| **Kit ID** | `observability` |
| **Package** | `@neusym/kit-observability@0.1.0` |
| **Section** | `assurance` |
| **Status** | Built |
| **Edition** | Open Source (`Apache-2.0`) |
| **Minimum Level** | `review` |
| **Provides Ports** | — |
| **Requires Ports** | `telemetry@1` |
| **Optional Ports** | `redactor@1` |

## Events

- **Publishes:** —
- **Listens:** `*`, `model.called`
- **Delivery Policy:** `onFailure: "dead-letter"`

## Configuration (`configSchema`)

| Option | Type | Default | Required | Description |
|---|---|---|---|---|
| `forwardEvents` | `boolean` | `true` | No | Export every event to telemetry@1 (never for work whose capture is none). |
| `eventPayloads` | `boolean` | `true` | No | Include event payloads, redacted through redactor@1 when bound (only for work whose capture is content). |
| `recordCost` | `boolean` | `true` | No | Export one cost record per model call (never for work whose capture is none). |

## Workspace Wiring

```yaml
level: review
kits:
  - "@neusym/kit-observability@0.1.0"
```
