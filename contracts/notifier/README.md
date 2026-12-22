# @neusym/contract-notifier

Delivers pending approval and escalation notices to human operators.

## Contract Overview

| Field | Value |
|---|---|
| **Package** | `@neusym/contract-notifier@0.1.0` |
| **Port** | `notifier@1` |
| **Kind** | `driver` |
| **Slot Kind** | `service-port` |
| **Edition** | Open Source (`Apache-2.0`) |
| **Composition Rules** | — |
| **Capabilities** | `inbox`, `webhook`, `durable` |
| **Contract Suite** | Yes (`build*ContractCases`) |

## Driver Port Members & Tenant Binding

| Member | Allowed in Guard Phase 1 (`readMembers`) | Tenant Binding (`tenantBinding`) |
|---|---|---|
| `notify` | No | `{"arg":0,"field":"tenantId"}` |
| `listNotices` | Yes | `{"arg":0,"field":"tenantId"}` |
| `acknowledge` | No | `{"arg":0}` |

## Capabilities

| Capability | A driver that advertises it |
|---|---|
| `inbox` | lists and acknowledges the notices it took (`listNotices`, `acknowledge`) |
| `webhook` | also posts each notice to a receiver |
| `durable` | keeps its inbox beyond the process that took the notice: after a restart, and for every other process on the same inbox (`notifier-file`). Hosts list and acknowledge notices for an operator (`neusym notices`, `GET /notices`) only through such a driver; an inbox in one process's memory (`notifier-cli`) would show that process's notices only, and lose them at restart. |

`buildNotifierContractCases` holds the cases every driver passes; a `durable` driver also passes `buildDurableNotifierContractCases`, which opens a second instance on the same inbox.
