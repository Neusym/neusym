# @neusym/contract-redactor

Read-only secret redaction: scrubs and detects a tenant's secret values in text and values, without leasing or registering credentials.

## Contract Overview

| Field | Value |
|---|---|
| **Package** | `@neusym/contract-redactor@0.1.0` |
| **Port** | `redactor@1` |
| **Kind** | `kit` |
| **Edition** | Open Source (`Apache-2.0`) |
| **Composition Rules** | — |
| **Capabilities** | — |
| **Contract Suite** | Yes (`build*ContractCases`) |

## Why a Port of Its Own

`secrets@1` leases, releases and registers credentials, and also scrubs their values from text. Most kits only need the second half: they redact what they store or export, or check output for a leaked value. They ask for `redactor@1`, so they never hold the members that hand out a credential. The `secrets` kit provides both ports over the same values, and the `review` level requires both.

## Kit Port Members

| Member | Allowed in Guard Phase 1 (`readMembers`) |
|---|---|
| `warmTenant` | No: it leases the tenant's static secrets from the vault. Run it before the redaction that needs it, outside a guard's Phase 1. |
| `redactText` | Yes |
| `redactValue` | Yes |
| `containsSecret` | Yes |

## Not Warmed

`CODE_SECRETS_NOT_WARMED` (`SECRETS_NOT_WARMED`) is the `output.release` refusal of a provider whose cache of the tenant's secret values is out of date on this process: never warmed, expired, or another process changed the tenant's refs since. It says nothing about the output itself, so `tasks@1` warms up again and runs the release guards again (twice at most) before it blocks the output.
