# @neusym/kit-worker-pool

Durable queued-task runner (`workers@1`, requiring `contextIssuer` grant) serving default and per-role queues (`tasks:<role>`), enqueuing at the task's `priority` or its urgency-mapped priority (`priorityByUrgency`), leasing with optional cross-tenant fairness and per-tenant concurrency caps, maintaining heartbeats, re-routing role mismatches, preserving causal event origin across processes (wake origins are stored in `worker_wake_origins`), and supporting graceful `drain`.

## Manifest Overview

| Field | Value |
|---|---|
| **Kit ID** | `worker-pool` |
| **Package** | `@neusym/kit-worker-pool@0.1.0` |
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

- **Owns:** `worker_lease`, `worker_wake_origin`

| Collection | Indexes |
|---|---|
| `worker_wake_origins` | `by_task` (`taskId`) |

## Configuration (`configSchema`)

| Option | Type | Default | Required | Description |
|---|---|---|---|---|
| `concurrency` | `integer` | `2` | No | Jobs one runPending call takes and runs at once. *(min: 1)* |
| `perTenantMaxConcurrency` | `integer` | — | No | Optional ceiling on active leases held concurrently for a single tenant. *(min: 1)* |
| `fairness` | `"fifo"` \| `"tenant_round_robin"` | `"fifo"` | No | Cross-tenant leasing fairness mode. |
| `priorityByUrgency` | `object` | — | No | Maps TaskRecord.urgency tiers to numeric queue priorities (0..100). |
| `leaseMs` | `integer` | `60000` | No | How long a worker holds a job before another may take it over; renewed while the run goes on. *(min: 1)* |
| `maxAttempts` | `integer` | `3` | No | Runs that throw before the task is marked failed (RETRIES_EXHAUSTED). *(min: 1)* |
| `retryAfterMs` | `integer` | `5000` | No | Wait before a run that threw is tried again (it resumes from its checkpoint). *(min: 0)* |
| `maxRetryAfterMs` | `integer` | `300000` | No | Ceiling on the wait before a task requeued on a transient refusal (TOKENS_RESERVED) is leased again; the wait starts at retryAfterMs and doubles with each requeue in a row, with jitter. *(min: 0)* |
| `allowedRoles` | `string[]` | `[]` | No | Worker roles whose per-role queues this pool leases. When empty, serves the default tasks queue only. |
| `serveDefaultQueue` | `boolean` | — | No | Whether this pool leases unroled tasks from the default queue (defaults to true only when allowedRoles is empty). |

## Abandoned Jobs

A worker that crashes or stalls past its lease on a job's last attempt leaves the job `dead` and its task `running` or `queued` with nothing left to run it. At the end of every `runPending` the pool sweeps each served queue's dead jobs (every tenant's): a task whose dead job was given back for a requeue gets a fresh job, any other unsettled task that nobody picked up since is failed with `RETRIES_EXHAUSTED`. Each dead job is looked into (one task read) once per process: the pool remembers, per queue, the dead jobs it settled, trimmed on each sweep to the jobs the queue still lists. One sweep looks into at most 200 dead jobs per queue, newest death first, so a backlog (all of them after a restart) is worked through over several calls without stalling one, and a fresh abandonment is handled first. The dead listing itself is read in full on every call, because `queue@1` has no filter to bound it.

## Workspace Wiring

```yaml
level: review
kits:
  - "@neusym/kit-worker-pool@0.1.0"
grants:
  contextIssuer: ["worker-pool"]
```
