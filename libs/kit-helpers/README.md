# @neusym/lib-kit-helpers

Helpers that kits share instead of each carrying its own copy: the compare-and-swap (CAS) retry around a store write, the store error codes kits branch on, and the agent definitions and run manifests an `executor@1` provider keeps.

| Export | What it does |
|---|---|
| `withCasRetry({ attempts, seed }, attempt)` | Runs `attempt` (read a document, then write it expecting the version read) until it settles without a CAS conflict, at most `attempts` times, waiting `casRetryDelay` between tries. Any other error ends it at once; the conflict of the last try is rethrown. |
| `isCasConflict(err)` | True for a store `CAS_CONFLICT`. It reads the error's code, not its class: in a kit running in a worker isolate, a store error arrives as a plain `Error` with the code, and `err instanceof StoreError` misses it. |
| `casRetryDelay(attempt, seed)` | A backoff that grows with `attempt` up to 150 ms. Its jitter is a hash of `seed` and `attempt`, so a replay waits the same while writers with different seeds spread apart. |
| `isFenceStale(err)` | True for a store `FENCE_STALE`: the writer's claim was superseded, so it stops instead of retrying. Read by code, like `isCasConflict`. |
| `storeErrorCodeOf(err)` | The `code` an error carries when it is a string, else `undefined`. |
| `CODE_CAS_CONFLICT`, `CODE_FENCE_STALE`, `CODE_RESTORE_MODE_BLOCKED` | The store's codes for these errors. A kit may not depend on `@neusym/contract-store`, so it compares with these instead of writing the strings. |
| `activeProviderLimit(store, ctx, adapter)` · `recordProviderLimit(store, ctx, input)` · `PROVIDER_LIMITS_COLLECTION` | The model provider limits an `executor@1` provider's runs met, per tenant, one document per route (a CLI adapter, `model:<driver id>`), in a `provider_limits` collection the kit declares. `recordProviderLimit` stores until when runs for the route wait (the reset time, else `waitMs`; at least `MIN_PROVIDER_LIMIT_WAIT_MS`, at most `maxWaitMs`) and, when no limit was known, publishes `model.limit_reached` in the same commit, so a limit is announced once. `activeProviderLimit` returns the limit while it holds. `cli-executor` and `harness` both use it. |

```ts
import { withCasRetry } from '@neusym/lib-kit-helpers';

const saved = await withCasRetry({ attempts: 6, seed: `${ctx.runId ?? ctx.traceId}:${id}` }, async () => {
  const doc = await store.get<Counter>('counters', id);
  const next = { count: (doc?.data.count ?? 0) + 1 };
  await store.commit({ writes: [{ kind: 'put', collection: 'counters', id, data: next, expectedVersion: doc?.version ?? 0 }] });
  return next;
});
```

## Agent definitions and run manifests

`harness` and `cli-executor` keep versioned agent definitions and pin each run to a manifest in the same documents. These functions are that code, once. Each takes the store view the kit passes in (`handles.storeFor(ctx)`); the kit's manifest declares the collections they use: `agent_defs` (`AGENT_DEFS_COLLECTION`) with indexes `by_name` (`name`) and `by_kind` (`kind`), and `run_manifests` (`RUN_MANIFESTS_COLLECTION`) with index `by_run` (`runId`).

| Export | What it does |
|---|---|
| `registerAgentDef(store, ctx, input)` | Checks the input and stores the next version of the name (`<name>@v<n>`), with a hash of its spec. Retries a lost compare-and-swap with `withCasRetry`. |
| `getAgentDef(store, id)`, `listAgentDefs(store, name?)` | Reads one definition, or all of them (of one name), in name and version order. |
| `setActiveAgentDef(store, ctx, input)`, `getActiveAgentDef(store, name?)` | Points a name (and, unless `setAsDefault: false`, the default) at a definition and the release that activated it, and reads that pointer. |
| `pinRunManifest(store, ctx, { runId, taskId, setup, alsoHashed?, releaseId? })` | Records the manifest a run starts under (id `rm_` and the stable hash of `setup` plus `alsoHashed`) and returns its id. A run keeps its first manifest; a resume under another setup is added to `resumedUnder`. |
| `getRunManifest(store, runId)` | Reads a run's manifest. |
| `pinAgentDefForRun(store, ctx, { task, runId, pinned?, releases? })` | The definition a run uses and the release it pins: what the run already pinned (`pinned`, its manifest), else the task's own, else the default active one, or the candidate of an agent canary whose stage takes the live task (`releases`). A definition that cannot be found comes back as `{ ok: false, agentDefId, reason }`; the kit fails the run with `AGENT_DEF_NOT_FOUND`. |

`artifacts` and `delegation` use the CAS helpers. Most other kits still define their own `isCasConflict` and retry loop; many check `err instanceof StoreError`, which misses a conflict under worker isolation. Moving them here is a later change, kit by kit.

Not here yet: helpers for the versioned records that `skills`, `rules`, `constraints` and `model-router` keep (a head document, an active pointer, shadow overrides). Their shapes still differ from kit to kit, and they move here once they agree.

## Rules

This is a `libs/*` package (see [ARCHITECTURE.md](../../ARCHITECTURE.md)), so a kit may declare and import it. It does no I/O of its own (it reads and writes only the store view a kit passes in) and reads no clock or randomness but the context's. It depends on `@neusym/sdk`, and on `@neusym/contract-executor` and `@neusym/contract-tasks` for types only.
