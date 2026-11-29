# @nsym/kit-observability

Event-to-telemetry forwarding kit exporting every event as a telemetry event (carrying its run, task and span ids so it joins the run's span tree), redacted event payloads (respecting capture ceilings), and one cost record per `model.called` event to `telemetry@1`.

## Manifest Overview

| Field | Value |
|---|---|
| **Kit ID** | `observability` |
| **Package** | `@nsym/kit-observability@0.1.0` |
| **Section** | `assurance` |
| **Status** | Built |
| **Edition** | Open Source (`Apache-2.0`) |
| **Minimum Level** | `review` |
| **Provides Ports** | — |
| **Requires Ports** | `telemetry@1` |
| **Optional Ports** | `secrets@1` |

## Events

- **Publishes:** —
- **Listens:** `*`, `model.called`
- **Delivery Policy:** `onFailure: "dead-letter"`

## Configuration (`configSchema`)

| Option | Type | Default | Required | Description |
|---|---|---|---|---|
| `forwardEvents` | `boolean` | `true` | No | Export every event to telemetry@1 (never for work whose capture is none). |
| `eventPayloads` | `boolean` | `true` | No | Include event payloads, redacted through secrets@1 when bound (only for work whose capture is content). |
| `recordCost` | `boolean` | `true` | No | Export one cost record per model call (never for work whose capture is none). |

## Workspace Wiring

```yaml
level: review
kits:
  - "@nsym/kit-observability@0.1.0"
```
