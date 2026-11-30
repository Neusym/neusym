# @neusym/contract-policy

Policy-as-code / ReBAC authorization; forbids candidate memory/graph reads (Z13/Z14).

## Contract Overview

| Field | Value |
|---|---|
| **Package** | `@neusym/contract-policy@0.1.0` |
| **Port** | `policy@1` |
| **Kind** | `kit` |
| **Edition** | Open Source (`Apache-2.0`) |
| **Composition Rules** | `Z13`, `Z14` |
| **Capabilities** | — |
| **Contract Suite** | Yes (`build*ContractCases`) |

## Owned Events

| Event Type | Publisher | Description |
|---|---|---|
| `policy.changed` | Kit provider | Emitted when a policy rule is added, updated, activated, or revoked, or (under dual control) when its revocation is requested. Payload: { ruleId, action, resourceType, relation, actorId, effect }. |
| `policy.shadow_evaluated` | Kit provider | Emitted when a shadow-mode policy rule matches during evaluation without enforcing a block. Payload: { ruleId, effect, resourceType, resource, relation, actorId }. |
