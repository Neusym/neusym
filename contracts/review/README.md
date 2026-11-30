# @neusym/contract-review

Contract for `review@1`: context-isolated independent reviewer quorum (`unanimous` by default, or `majority` / `threshold` with `minApproveCount`) bound to immutable target artifact digests and action arguments, auto-passing when the quorum approves, feeding findings back when it rejects, escalating to human arbiters only on disagreement or review timeout (`timed_out`), and optionally requiring distinct reviewer agent definitions (`REVIEW_DIVERSITY_UNSATISFIED`).

## Contract Overview

| Field | Value |
|---|---|
| **Package** | `@neusym/contract-review@0.1.0` |
| **Port** | `review@1` |
| **Kind** | `kit` |
| **Edition** | Open Source (`Apache-2.0`) |
| **Composition Rules** | — |
| **Capabilities** | `independent-quorum-review` |
| **Contract Suite** | Yes (`build*ContractCases`) |

## Owned Events

| Event Type | Publisher | Description |
|---|---|---|
| `review.completed` | Kit provider | Emitted when an independent review settles to approved or rejected. Payload carries ids (with the requesting parentTaskId when known), status, bindingHash, and counts only. |
| `review.disagreed` | Kit provider | Emitted when independent reviewers disagree or request escalation, requiring human arbitration. |
