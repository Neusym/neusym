# @neusym/contract-retrieval

Hybrid search, reranking, and scope-aware retrieval cache (Z11/Z12).

## Contract Overview

| Field | Value |
|---|---|
| **Package** | `@neusym/contract-retrieval@0.1.0` |
| **Port** | `retrieval@1` |
| **Kind** | `kit` |
| **Edition** | Open Source (`Apache-2.0`) |
| **Composition Rules** | `Z11`, `Z12` |
| **Capabilities** | — |
| **Contract Suite** | Yes (`build*ContractCases`) |

## Owned Extension Points

| Point | Phases | Requires Authority | Description |
|---|---|---|---|
| `retrieval.search` | `collect`: `retrieve` | No | Collectors contributing candidate facts to retrieval search. Input: { query, limit, kinds?, sourceIds? }; the caller's scope comes from the context, and retrieval drops any hit it does not admit. |
