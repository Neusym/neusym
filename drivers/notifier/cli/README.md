# @neusym/driver-notifier-cli

CLI approval inbox prompt.

## Manifest Overview

| Field | Value |
|---|---|
| **Driver ID** | `notifier-cli` |
| **Package** | `@neusym/driver-notifier-cli@0.1.0` |
| **Port** | `notifier@1` |
| **Target Profile** | `local` |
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

The inbox lives in the process that runs the driver, and nothing outside that process reads it. Each notice is also written as one line (`[kind/urgency] (tenant) ref: title — summary`) through the host's `writeLine`: `neusym-server` writes it to its log (`notice …`), and the `neusym` command line (`neusym work` included) to stderr. A host that embeds the loader passes `onNoticeLine` to `openWorkspaceSession`, or a `writeLine` in `runtimeOverrides.notifier`. For notices someone must get even when no one watches the log, bind `@neusym/driver-notifier-webhook` instead.
