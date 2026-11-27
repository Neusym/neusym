# @nsym/contract-saga

Open `Apache-2.0` kit port contract for durable compensating transaction coordinators (`saga@1`).

## Contract Overview

| Field | Value |
|---|---|
| **Port** | `saga@1` |
| **Kind** | `kit` |
| **Edition** | Open Source (`Apache-2.0`) |
| **Rules** | — |
| **Owned Events** | `saga.changed`, `saga.compensation_failed` |
| **Contract Suite** | Yes (`buildSagaContractCases`) |

## Purpose

Defines `SagaPort`, saga and step lifecycle records, reverse-order compensation request/result shapes, event constants (`saga.changed`, `saga.compensation_failed`), and reusable contract test cases consumed by `@nsym/cli`, `@nsym/server`, and `saga@1` providers.
