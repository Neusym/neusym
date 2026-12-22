# @neusym/driver-notifier-cli

CLI approval inbox prompt.

## Manifest Overview

| Field | Value |
|---|---|
| **Driver ID** | `notifier-cli` |
| **Package** | `@neusym/driver-notifier-cli@0.1.0` |
| **Port** | `notifier@1` |
| **Target Profile** | `test` |
| **Status** | Built |
| **Edition** | Open Source (`Apache-2.0`) |
| **Network Access** | No (`network: false`) |
| **Capabilities** | `inbox` |
| **Requires Ports** | — |

## Configuration (`configSchema`)

No configuration options (`{}`).

## Profile / Override Binding

```json
{
  "notifier": {
    "driver": "@neusym/driver-notifier-cli",
    "config": {},
    "secrets": {}
  }
}
```

## Where Notices Go

The inbox lives in the process that runs the driver, and nothing outside that process reads it. Each notice is also written as one line (`[kind/urgency] (tenant) ref: title — summary`) through the host's `writeLine`: `neusym-server` writes it to its log (`notice …`), and the `neusym` command line (`neusym work` included) to stderr. A host that embeds the loader passes `onNoticeLine` to `openWorkspaceSession`, or a `writeLine` in `runtimeOverrides.notifier`. So `neusym notices` and `GET /notices` refuse to list them (`NOTICES_NOT_KEPT`): they would show only the answering process's notices, and lose them at its restart. For notices someone can read and acknowledge later, bind `@neusym/driver-notifier-file` (the `local` profile does), or `@neusym/driver-notifier-webhook` (Enterprise) to post each one to a receiver.
