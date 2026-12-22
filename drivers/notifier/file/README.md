# @neusym/driver-notifier-file

Notices kept as files in a folder, one file each and a folder per tenant, so they outlive the process.

## Manifest Overview

| Field | Value |
|---|---|
| **Driver ID** | `notifier-file` |
| **Package** | `@neusym/driver-notifier-file@0.1.0` |
| **Port** | `notifier@1` |
| **Target Profile** | `local` |
| **Status** | Built |
| **Edition** | Open Source (`Apache-2.0`) |
| **Network Access** | No (`network: false`) |
| **Capabilities** | `inbox`, `durable` |
| **Requires Ports** | — |

## Configuration (`configSchema`)

| Option | Type | Default | Required | Description |
|---|---|---|---|---|
| `dir` | `string` | — | Yes | Folder the notices are kept in: one file per notice, a folder per tenant. Created readable by its owner only (0700); an existing one that other users can open is refused. A relative path is resolved against the environment folder. *(minLength: 1)* |
| `maxAgeDays` | `integer` | `30` | No | A notice older than this many days is dropped, acknowledged or not. *(min: 1)* |
| `maxNoticesPerTenant` | `integer` | `1000` | No | Notices kept per tenant; past it the oldest acknowledged ones are dropped first, then the oldest. *(min: 1)* |

## Profile / Override Binding

The `local` profile binds it with `dir: ".neusym/notices"`. To bind it in another profile, in `workspace.json`:

```json
{
  "bindingOverrides": {
    "notifier": {
      "driver": "@neusym/driver-notifier-file",
      "config": { "dir": ".neusym/notices", "maxAgeDays": 30 }
    }
  }
}
```

## Where Notices Are Kept

```text
<dir>/tenants/<sha256 of tenant id>/<sha256 of notice id>.json       the notice, as JSON
<dir>/tenants/<sha256 of tenant id>/<sha256 of notice id>.ack.json   its acknowledgement: {"acknowledgedAt": "…"}
```

Each tenant has its own folder, named by the hash of its id, so no tenant id can reach outside it or another tenant's folder, and a file is read only as the notice its name and folder say. The folder, `tenants/` and every tenant folder are `0700`, and every file is `0600`. At start the driver refuses (`NOTIFIER_DIR_INSECURE`) a folder that another user owns or that others can open; it never changes the mode of a folder it did not make. `NOTIFIER_DIR_INVALID` means the path is not a folder, or its filesystem cannot make hard links.

Because the notices outlive the process, the driver advertises the `durable` capability of `notifier@1`, and the hosts list and acknowledge them for an operator: `neusym notices list|ack <dir>`, and `GET /notices` and `POST /notices/:id/ack` on `neusym-server` (see [Deployment and API](../../../docs/operations/deployment-and-api.md#notices)). Like `notifier-cli`, it also writes one line per new notice through the host's `writeLine`: `neusym-server` to its log, the `neusym` command line to stderr.

## Several Processes

A server, `neusym work` and `neusym notices` can use one folder at once, and so can several environments that name the same folder: each tenant has one inbox.

- A notice and its acknowledgement are each written once: to a temporary file of their own, flushed, then hard-linked into place. A reader never sees a part-written file, and a link fails when the name is taken, so the first process to notify under an id keeps the notice (the others get that notice back) and the first to acknowledge it gets `true`. Neither file is changed afterwards, and no lock is held.
- A writer that stops halfway leaves only a temporary file (`.<random>.tmp`), which is never listed and is removed by a sweep an hour later.
- A notice without an id gets `ntc_<random UUID>`: an id names a notice for every process on the folder, so the host's per-process id generator is not used.

The folder must be on one machine, or on a shared filesystem with hard links and atomic `link`.

## What Is Dropped

Each new notice sweeps its tenant's folder when the tenant has more than `maxNoticesPerTenant` notices, and otherwise at most once a minute per process. The sweep drops notices older than `maxAgeDays`, then the oldest past the count: acknowledged ones first, then pending ones. A listing does not show a notice past its age, and drops it. A notice that was dropped is forgotten: notifying under its id again makes a new, pending notice.
