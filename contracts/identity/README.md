# @neusym/contract-identity

Authentication (AuthN): verifies human/service caller identity and webhook signatures.

## Contract Overview

| Field | Value |
|---|---|
| **Package** | `@neusym/contract-identity@0.1.0` |
| **Port** | `identity@1` |
| **Kind** | `driver` |
| **Slot Kind** | `service-port` |
| **Edition** | Open Source (`Apache-2.0`) |
| **Composition Rules** | — |
| **Capabilities** | `bearer`, `hmac-webhook`, `oidc`, `sso` |
| **Contract Suite** | Yes (`build*ContractCases`) |

## Driver Port Members & Tenant Binding

| Member | Allowed in Guard Phase 1 (`readMembers`) | Tenant Binding (`tenantBinding`) |
|---|---|---|
| `verifyBearer` | Yes | `"none"` |
| `verifyWebhook` | No | `"none"` |
