# @neusym/driver-queue-sqlite

Durable leased work queue kept in the local store database: jobs are store documents changed by compare-and-set, so workers and processes sharing the file never both hold one job.

- **Per-tenant caps:** leases that pass `maxPerTenant` on one queue take turns on the queue's document in `__queue_turns`: each writes it with the job it takes, at the version it read before counting the queue's active leases, so a lease that counted before another capped lease wrote fails its write and counts again. Two processes leasing at once cannot both see room and exceed the cap.
- **Pruning:** `pruneCompleted(olderThanMs)` deletes `done` and `dead` jobs of every queue last updated longer ago than that (on the injected clock, which stamps `updatedAt`), 500 to a commit, along with their keys' tombstones in `__queue_open`, and returns how many jobs went; open jobs and the slots naming them are never touched. It finds closed jobs through the `by_status` index, which the store builds for existing jobs once, when a queue first opens the database after an upgrade.

## Manifest Overview

| Field | Value |
|---|---|
| **Driver ID** | `queue-sqlite` |
| **Package** | `@neusym/driver-queue-sqlite@0.1.0` |
| **Port** | `queue@1` |
| **Target Profile** | `local` |
| **Status** | Built |
| **Edition** | Open Source (`Apache-2.0`) |
| **Network Access** | No (`network: false`) |
| **Capabilities** | `durable`, `lease`, `fencing`, `priority`, `fair-lease`, `push-notify` |
| **Requires Ports** | `store@1` |
| **Requires Capabilities** | `store@1`: `dialect:sqlite` |

## Configuration (`configSchema`)

| Option | Type | Default | Required | Description |
|---|---|---|---|---|
| `leaseMs` | `integer` | `60000` | No | *(min: 1)* |

## Profile / Override Binding

```json
{
  "queue": {
    "driver": "@neusym/driver-queue-sqlite",
    "config": {},
    "secrets": {}
  }
}
```
