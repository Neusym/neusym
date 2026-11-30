# @neusym/contract-model-router

Deterministic model routing policy, fallback chains, cost caps, and per-model cooldown health, with a policy hash pinned on run manifests.

## Contract Overview

| Field | Value |
|---|---|
| **Package** | `@neusym/contract-model-router@0.1.0` |
| **Port** | `model-router@1` |
| **Kind** | `kit` |
| **Edition** | Open Source (`Apache-2.0`) |
| **Composition Rules** | — |
| **Capabilities** | `fallback`, `cooldown`, `cost-cap`, `versioned-routes`, `bandit-routing` |
| **Contract Suite** | Yes (`build*ContractCases`) |

## Owned Events

| Event Type | Publisher | Description |
|---|---|---|
| `model.route_fallback` | Kit provider | Emitted when a routed model call fails over from one candidate model to a fallback candidate. Carries ids, model names, error code, and route policy hash; never prompt content. |
