# @neusym/kit-memory

Grounded operational memory kit (`memory@1`) storing `fact`, `episode`, and `preference` claims as candidates via `memory.admit`, enforcing anti-echo checks, two-stage (`retrieval_gate` + `slot_gate`) context gating ranked by verification, relevance, confidence and recency, candidate expiry (`expiresAtMs`) and confidence decay swept by `decaySweep` (`decayHalfLifeDays`, `minDecayConfidence`; invalidated with reason `ttl_decayed`). Reads (`queryClaims`, context) leave out a candidate the sweep would drop at once, and a live `admitClaim` or `queryClaims` sweeps its tenant at most once per `sweepIntervalMs` (default one hour; 0 leaves it to a host calling `decaySweep`), so expired claims also leave `search-index@1` with no host sweep; shadow and simulation calls never sweep. `queryClaims` fills `limit` after its `statuses`, `kinds` and visibility filters: with a query it asks `search-index@1` for more hits (up to 2000) until enough match, and without one it pages the narrowest store index in id order, contradiction flagging (`flagContradictions`), Markdown audit export, and `Z14` guard isolation.

## Manifest Overview

| Field | Value |
|---|---|
| **Kit ID** | `memory` |
| **Package** | `@neusym/kit-memory@0.1.0` |
| **Section** | `knowledge` |
| **Status** | Built |
| **Edition** | Open Source (`Apache-2.0`) |
| **Minimum Level** | `review` |
| **Provides Ports** | `memory@1` |
| **Requires Ports** | `scopes@1`, `search-index@1` |
| **Optional Ports** | — |

## Extension Points

- **Runs:** `memory.admit`

| Point | Kind | Stage | Phase | Optional |
|---|---|---|---|---|
| `context.build` | `collect` | `memory-claims` | `knowledge` | Yes |

## Events

- **Publishes:** `memory.changed`
- **Listens:** `scope.revoked`, `derived.invalidated`

## Owned State & Collections

- **Owns:** `memory_claim`

| Collection | Indexes |
|---|---|
| `memory_claims` | `by_tenant` (`tenantId`), `by_status` (`status`), `by_source` (`sourceId`), `by_kind` (`kind`) |

## Configuration (`configSchema`)

| Option | Type | Default | Required | Description |
|---|---|---|---|---|
| `defaultClaimStatus` | `"candidate"` \| `"verified"` | `"candidate"` | No | *(minLength: 1)* |
| `maxContextClaims` | `integer` | `8` | No | *(min: 0)* |
| `minRelevanceScore` | `number` | `0` | No | *(min: 0)* |
| `includeCandidateClaimsInContext` | `boolean` | `true` | No | — |
| `decayHalfLifeDays` | `number` | `0` | No | *(min: 0)* |
| `minDecayConfidence` | `number` | `0.25` | No | *(min: 0, max: 1)* |
| `sweepIntervalMs` | `integer` | `3600000` | No | How often a live admitClaim or queryClaims also sweeps its tenant's expired and decayed candidates (as decaySweep does), so they leave search-index@1 without a host sweep. 0 leaves sweeping to the host. *(min: 0)* |

## Workspace Wiring

```yaml
level: review
kits:
  - "@neusym/kit-memory@0.1.0"
```
