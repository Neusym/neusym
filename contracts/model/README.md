# @neusym/contract-model

LLM proposal interface (structured output + tool-call proposals; applies nothing).

## Contract Overview

| Field | Value |
|---|---|
| **Package** | `@neusym/contract-model@0.1.0` |
| **Port** | `model@1` |
| **Kind** | `engine` |
| **Slot Kind** | `service-port` |
| **Edition** | Open Source (`Apache-2.0`) |
| **Composition Rules** | — |
| **Capabilities** | `tool-calling`, `deterministic`, `multi-provider`, `structured-output`, `streaming`, `multimodal` |
| **Contract Suite** | Yes (`build*ContractCases`) |

## Engine Port Members & Tenant Binding

| Member | Allowed in Guard Phase 1 (`readMembers`) | Tenant Binding (`tenantBinding`) |
|---|---|---|
| `id` | Yes | — |
| `propose` | No | `{"ctx":1}` |
| `pricing` | Yes | `{"ctx":0}` |
| `describeModel` | Yes | `{"ctx":0}` |
| `countTokens` | Yes | `{"ctx":1}` |
