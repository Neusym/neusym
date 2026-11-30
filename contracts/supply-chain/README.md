# @neusym/contract-supply-chain

Package provenance & SHA-256 integrity verification (package.install).

## Contract Overview

| Field | Value |
|---|---|
| **Package** | `@neusym/contract-supply-chain@0.1.0` |
| **Port** | `supply-chain@1` |
| **Kind** | `kit` |
| **Edition** | Open Source (`Apache-2.0`) |
| **Composition Rules** | — |
| **Capabilities** | — |
| **Contract Suite** | Yes (`build*ContractCases`) |

## Owned Extension Points

| Point | Phases | Requires Authority | Description |
|---|---|---|---|
| `package.install` | `guard`: `provenance` | No | Guards verifying provenance and integrity digests before installing external packages or packs. |
