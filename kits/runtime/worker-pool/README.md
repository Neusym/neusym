# @neusym/kit-worker-pool

Durable queued-task runner (`workers@1`, requiring `contextIssuer` grant) serving default and per-role queues (`tasks:<role>`), enqueuing at the task's `priority` or its urgency-mapped priority (`priorityByUrgency`), leasing with optional cross-tenant fairness and per-tenant concurrency caps, maintaining heartbeats, re-routing role mismatches, preserving causal event origin across processes (wake origins are stored in `worker_wake_origins`), and supporting graceful `drain`. It also runs the jobs kits defer out of their event handlers (`jobs@1`).

## Manifest Overview

| Field | Value |
|---|---|
| **Kit ID** | `worker-pool` |
| **Package** | `@neusym/kit-worker-pool@0.1.0` |
| **Section** | `runtime` |
| **Status** | Built |
| **Edition** | Open Source (`Apache-2.0`) |
| **Minimum Level** | `review` |
| **Provides Ports** | `workers@1`, `jobs@1` |
| **Requires Ports** | `tasks@1`, `queue@1` |
| **Optional Ports** | `redactor@1` |
| **Required Capabilities** | `queue@1`: `lease`, `fencing` |
| **Special Grants Requested** | `contextIssuer` |

## Events

- **Publishes:** —
- **Listens:** `task.changed`
- **Delivery Policy:** `startAt: "latest"`, `onFailure: "dead-letter"`

## Owned State & Collections

- **Owns:** `worker_lease`, `worker_wake_origin`, `worker_kit_job`

| Collection | Indexes |
|---|---|
| `worker_wake_origins` | `by_task` (`taskId`) |
| `worker_kit_jobs` | `by_kind` (`kind`) |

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
| `maxRetryAfterMs` | `integer` | `300000` | No | Ceiling on the wait before a task requeued on a transient refusal (TOKENS_RESERVED) is leased again; the wait starts at retryAfterMs and doubles with each requeue in a row, with jitter. A task requeued with a notBefore time (a model provider's limit that resets later) is never leased before it, however far past this ceiling. *(min: 0)* |
| `allowedRoles` | `string[]` | `[]` | No | Worker roles whose per-role queues this pool leases. When empty, serves the default tasks queue only. |
| `serveDefaultQueue` | `boolean` | — | No | Whether this pool leases unroled tasks from the default queue (defaults to true only when allowedRoles is empty). |
| `roleConcurrencyCaps` | `object[]` | — | No | Ceilings on how many of this pool's running jobs may come from groups of roles together: each { roles, max } lets at most max jobs from those roles' queues run at once, counted together, so long background roles cannot fill every slot (for example { roles: [indexer, digest], max: 1 } keeps the other slots for interactive work). Each role must be in allowedRoles. Like concurrency, a cap holds per pool. |
| `jobMaxAttempts` | `integer` | `8` | No | Runs of a deferred kit job (jobs@1) that throw before the job is dead. *(min: 1, max: 50)* |
| `jobRetryAfterMs` | `integer` | `5000` | No | Wait before a deferred kit job whose runner threw is run again; it doubles with each failed attempt, with jitter, up to jobMaxRetryAfterMs. *(min: 0)* |
| `jobMaxRetryAfterMs` | `integer` | `600000` | No | Ceiling on the wait before a failed deferred kit job is run again. *(min: 0)* |

## Abandoned Jobs

A worker that crashes or stalls past its lease on a job's last attempt leaves the job `dead` and its task `running` or `queued` with nothing left to run it. At the end of every `runPending` the pool sweeps each served queue's dead jobs (every tenant's): a task whose dead job was given back for a requeue gets a fresh job, any other unsettled task that nobody picked up since is failed with `RETRIES_EXHAUSTED`. Each dead job is looked into (one task read) once per process: the pool remembers, per queue, the dead jobs it settled, trimmed on each sweep to the jobs the queue still lists. One sweep looks into at most 200 dead jobs per queue, newest death first, so a backlog (all of them after a restart) is worked through over several calls without stalling one, and a fresh abandonment is handled first. The dead listing itself is read in full on every call, because `queue@1` has no filter to bound it.

## Deferred Kit Jobs (`jobs@1`)

An event handler takes milliseconds (ARCHITECTURE.md §1 invariant 6), so a kit whose reaction calls something slow registers a runner for a kind of job when it starts (`registerRunner('<kit id>/<name>', runner)`, which returns a token) and its handlers defer jobs through the port with that token (`defer(ctx, token, { key, payload })`). Every `runPending` leases the registered kinds' queues (`jobs:<kind>`) in turn with the task queues; `only: "tasks"` or `only: "jobs"` runs one of the two (the CLI's final event flush after every command asks for `only: "jobs"`).

- **Ownership:** a kind belongs to the kit that registered it, as the kernel names the kit calling (`handles.callerKitId()`). A kit registers kinds under its own id only, and only the owner defers into a kind or releases it (`JOB_KIND_NOT_OWNED`); the host owns the kinds it registers. The token names the kind and is no capability, so a kit in a worker isolate, which holds a copy, defers with it too; a token naming no kind registered here is refused (`JOB_TOKEN_INVALID`). A kind is registered once (`JOB_KIND_TAKEN`). Registration closes when the pool first runs pending work or stops (`JOB_REGISTRATION_CLOSED`); a released kind, or any kind once the pool stopped, defers nothing (`JOB_HANDLE_RELEASED`).
- **Origin:** a job's payload and origin are kept in `worker_kit_jobs` under its job id, where no other kit can write; the queue holds only its kind and key. `defer` takes the caller's context first, so the kernel's facade checks it (a hand-made, re-tenanted, re-actored or widened context is refused) and pins the cause and event depth from its own record before the origin is read; a copy that lowered its depth or named another cause changes nothing. The runner's context is issued from it: same tenant, actor, trace, session and cause, the deferring context's event depth, and its capture and mode, so a chain of events and jobs still stops at `maxEventDepth`. A job put on a kind's queue some other way has no record and is never run.
- **Keys:** a key has at most two open jobs: a defer joins the one that waits, or queues one behind the one running, and a job never runs beside the other job of its key (it is given back, `requeued`, for a second). A change made while a job runs is picked up by the job behind it. Which job a defer joins is decided from the pool's own records in `worker_kit_jobs` (a job's record is written before the job is queued, then bound to the id the queue gives it), never from the queue's per-key deduplication: every job is queued under a fresh key, so a job another kit puts on a kind's queue, under the kit's key or any key it saw, neither absorbs a defer nor holds its key. Such a job has no record and is completed without running (`skipped`).
- **Failures:** a runner that throws is retried after `jobRetryAfterMs`, doubling per attempt with jitter up to `jobMaxRetryAfterMs`; after `jobMaxAttempts` the job is dead, kept by the queue, and reported as `gave_up` in the call's `jobOutcomes`. A job that died with its worker on its last attempt is reported once by the next call that runs jobs.
- **Bounds:** keys of 1 to 200 characters, payloads of at most 16 KiB of JSON. The port lists no read members, so a guard's Phase 1 can call none of them (`PHASE1_WRITE_FORBIDDEN`).

Processes that share one store must load the same kit set: a kind is trusted store-wide (see the `jobs@1` contract README).

## Workspace Wiring

```yaml
level: review
kits:
  - "@neusym/kit-worker-pool@0.1.0"
grants:
  contextIssuer: ["worker-pool"]
```
