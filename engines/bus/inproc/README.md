# @neusym/engine-bus-inproc

In-process delivery over the store event log: per-subscriber cursors, boot replay, delivery until quiet, one delivery per tenant at a time, block or dead-letter on handler failure.

## Manifest Overview

| Field | Value |
|---|---|
| **Engine ID** | `bus-inproc` |
| **Package** | `@neusym/engine-bus-inproc@0.1.0` |
| **Port** | `bus@1` |
| **Target Profile** | `local` |
| **Status** | Built |
| **Edition** | Open Source (`Apache-2.0`) |
| **Network Access** | No (`network: false`) |
| **Capabilities** | `replay` |
| **Requires Ports** | `store@1` |

## Configuration (`configSchema`)

| Option | Type | Default | Required | Description |
|---|---|---|---|---|
| `pageSize` | `integer` | `256` | No | Events read from the log per page; one cursor write covers a page. *(min: 1)* |
| `maxRounds` | `integer` | `32` | No | Delivery rounds one drain makes while handlers keep committing events, before it stops and reports roundLimitReached. *(min: 1)* |

## Profile / Override Binding

```json
{
  "bus": {
    "driver": "@neusym/engine-bus-inproc",
    "config": {},
    "secrets": {}
  }
}
```
