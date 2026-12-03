# @neusym/contract-jobs

Work a kit defers out of its event handlers: kept on queue@1 with at most two open jobs per key, and run by the host's workers (workers@1 runPending) under a context issued from the deferring context's origin.

## Contract Overview

| Field | Value |
|---|---|
| **Package** | `@neusym/contract-jobs@0.1.0` |
| **Port** | `jobs@1` |
| **Kind** | `kit` |
| **Edition** | Open Source (`Apache-2.0`) |
| **Composition Rules** | — |
| **Capabilities** | — |
| **Contract Suite** | No |

## How Deferred Work Runs

An event handler takes milliseconds (ARCHITECTURE.md §1 invariant 6). A kit whose reaction calls something slow (a model, an embedding service) registers a runner for a kind of job when it starts, and its handler defers a job instead of doing the work:

```ts
const handle = jobs.registerRunner('my-kit/reindex', async (ctx, job) => { /* the slow part */ });
// in a handler:
await handle.defer(ctx, { key: digestOf(docId), payload: { docId } });
```

- **Who runs it:** the `jobs@1` provider (`worker-pool`) keeps the job on `queue@1` (queue `jobs:<kind>`), and `workers@1` `runPending` runs it with the kind's runner. The CLI (`neusym run`, `neusym work`, and every command's final event flush, which runs jobs and never tasks) and the server's worker loop already call it.
- **As whom:** the runner's context is issued from the deferring context after the kernel checked it: the job's tenant, the same actor, trace, session and cause, the deferring context's event depth, and a capture and mode no wider. Nothing in the payload changes it. The provider keeps each job's payload and origin where only it can write them; the queue holds only the job's kind and key, since any kit bound to `queue@1` can put a job on any queue, and a job the provider holds no record of is never run.
- **Failures:** a runner that throws is retried with exponential backoff (`worker-pool` `jobMaxAttempts`, `jobRetryAfterMs`, `jobMaxRetryAfterMs`). After its attempts the job is dead: the queue keeps it as a dead job of `jobs:<kind>`, and the `runPending` call where it died reports it as `gave_up` in `jobOutcomes`. The event that deferred it was delivered long before, so nothing waits on it.
- **Keys:** a key has at most two open jobs, one that may be running and one waiting behind it, so a change made while a job runs is picked up by the job behind it, and a burst of changes runs once. A payload is a JSON value of at most 16 KiB; a key is an id or digest of at most 200 characters (keys show in work reports).
- **Phases:** `defer` writes, so a guard's Phase 1 cannot call it (`PHASE1_WRITE_FORBIDDEN`).

## Ownership

`registerRunner` returns the only handle that defers into its kind, and only that kind's runner runs its jobs. A kind is `<kit id>/<name>` and is registered once: a second registration throws `JOB_KIND_TAKEN`, so the boot fails rather than one kit taking over another's jobs. Registration closes once the provider first runs pending work, and when it stops (`JOB_REGISTRATION_CLOSED`). A released handle, or one whose provider stopped, throws `JOB_HANDLE_RELEASED`.

The provider cannot see which kit calls it (kit ports reach every consumer through one facade), so the `<kit id>/` prefix is a rule kits keep, not one the provider checks.

## Trust Model

Processes that share one store must load the same kit set: a kind is trusted store-wide. A job is leased by whichever process serves its kind's queue and runs with the runner that process registered for the kind. Server replicas and `neusym work --watch` beside `neusym run` on one workspace satisfy this; two different workspaces on one store, where one loads a kit the other does not, do not.
