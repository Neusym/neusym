# @neusym/contract-cli-harness

Runs an external command-line agent inside a runner@1 session and reports its events.

## Contract Overview

| Field | Value |
|---|---|
| **Package** | `@neusym/contract-cli-harness@0.1.0` |
| **Port** | `cli-harness@1` |
| **Kind** | `driver` |
| **Slot Kind** | `service-port` |
| **Edition** | Open Source (`Apache-2.0`) |
| **Composition Rules** | — |
| **Capabilities** | `streaming`, `multi-adapter`, `run-tools`, `steering`, `reply-follow-ups`, `test-only` |
| **Contract Suite** | Yes (`build*ContractCases`) |

## Driver Port Members & Tenant Binding

| Member | Allowed in Guard Phase 1 (`readMembers`) | Tenant Binding (`tenantBinding`) |
|---|---|---|
| `run` | No | `{"arg":0,"field":"tenantId"}` |
| `describeAdapter` | Yes | `"none"` |

## Final-reply check (`reply-follow-ups`)

A run request may carry `finalReplyCheck`: a function that judges the reply of a turn that ended normally and either accepts it or returns a follow-up prompt, and `maxFollowUps`. A driver with the `reply-follow-ups` capability sends that prompt into the same agent session and takes the new turn's reply as the run's `output`, at most `maxFollowUps` times; `onFollowUp` is called for each follow-up sent and `followUps` on the result counts them. All turns are one run: their usage and events go on in one stream, and `timeoutMs` and `signal` cover them together. No check is made after a turn that ended in an error, a provider limit, an abort, a timeout, or a stop other than the end of the turn. A driver without the capability ignores the check.
