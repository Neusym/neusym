# @nsym/kit-worker-pool

Durable queued-task runner (`workers@1`, requiring `contextIssuer` grant) serving default and per-role queues (`tasks:<role>`), maintaining heartbeats, re-routing role mismatches, and preserving causal event origin across processes.

## Manifest Overview

| Field | Value |
|---|---|
| **Kit ID** | `worker-pool` |
| **Package** | `@nsym/kit-worker-pool@0.1.0` |
| **Section** | `runtime` |
| **Status** | Built |
| **Edition** | Open Source (`Apache-2.0`) |
| **Minimum Level** | `review` |
| **Provides Ports** | `workers@1` |
| **Requires Ports** | `tasks@1`, `queue@1` |
| **Optional Ports** | `secrets@1` |
| **Required Capabilities** | `queue@1`: `lease`, `fencing` |
| **Special Grants Requested** | `contextIssuer` |

## Events

- **Publishes:** —
- **Listens:** `task.changed`
- **Delivery Policy:** `startAt: "latest"`, `onFailure: "dead-letter"`

## Owned State & Collections

- **Owns:** `worker_lease`

## Configuration (`configSchema`)

| Option | Type | Default | Required | Description |
|---|---|---|---|---|
| `concurrency` | `integer` | `2` | No | Jobs one runPending call takes and runs at once. *(min: 1)* |
| `leaseMs` | `integer` | `60000` | No | How long a worker holds a job before another may take it over; renewed while the run goes on. *(min: 1)* |
| `maxAttempts` | `integer` | `3` | No | Runs that throw before the task is marked failed (RETRIES_EXHAUSTED). *(min: 1)* |
| `retryAfterMs` | `integer` | `5000` | No | Wait before a run that threw is tried again (it resumes from its checkpoint). *(min: 0)* |
| `maxRetryAfterMs` | `integer` | `300000` | No | Ceiling on the wait before a task requeued on a transient refusal (TOKENS_RESERVED) is leased again; the wait starts at retryAfterMs and doubles with each requeue in a row, with jitter. *(min: 0)* |
| `allowedRoles` | `string[]` | `[]` | No | Worker roles whose per-role queues this pool leases. When empty, serves the default tasks queue only. |
| `serveDefaultQueue` | `boolean` | — | No | Whether this pool leases unroled tasks from the default queue (defaults to true only when allowedRoles is empty). |

## Workspace Wiring

```yaml
level: review
kits:
  - "@nsym/kit-worker-pool@0.1.0"
grants:
  contextIssuer: ["worker-pool"]
```
