# @nsym/contract-a2a

Open `Apache-2.0` kit port contract for Agent-to-Agent (`a2a@1`) protocol federation.

## Contract Overview

| Field | Value |
|---|---|
| **Port** | `a2a@1` |
| **Kind** | `kit` |
| **Edition** | Open Source (`Apache-2.0`) |
| **Rules** | — |
| **Owned Events** | `a2a.task_dispatched`, `a2a.task_settled` |
| **Contract Suite** | Yes (`buildA2aContractCases`) |

## Purpose

Defines the typed `A2aPort` interface, A2A v1.0 Agent Card and JSON-RPC 2.0 message/task types, inbound tainted admission and outbound pinned peer delegation shapes, event constants, and reusable contract verification cases so any conforming A2A bridge implementation plugs seamlessly into the kernel, `@nsym/cli`, and `@nsym/server`.
