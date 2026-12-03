# @neusym/lib-kit-helpers

Helpers that kits share instead of each carrying its own copy: the compare-and-swap (CAS) retry around a store write, and the store error codes kits branch on.

| Export | What it does |
|---|---|
| `withCasRetry({ attempts, seed }, attempt)` | Runs `attempt` (read a document, then write it expecting the version read) until it settles without a CAS conflict, at most `attempts` times, waiting `casRetryDelay` between tries. Any other error ends it at once; the conflict of the last try is rethrown. |
| `isCasConflict(err)` | True for a store `CAS_CONFLICT`. It reads the error's code, not its class: in a kit running in a worker isolate, a store error arrives as a plain `Error` with the code, and `err instanceof StoreError` misses it. |
| `casRetryDelay(attempt, seed)` | A backoff that grows with `attempt` up to 150 ms. Its jitter is a hash of `seed` and `attempt`, so a replay waits the same while writers with different seeds spread apart. |
| `isFenceStale(err)` | True for a store `FENCE_STALE`: the writer's claim was superseded, so it stops instead of retrying. Read by code, like `isCasConflict`. |
| `storeErrorCodeOf(err)` | The `code` an error carries when it is a string, else `undefined`. |
| `CODE_CAS_CONFLICT`, `CODE_FENCE_STALE`, `CODE_RESTORE_MODE_BLOCKED` | The store's codes for these errors. A kit may not depend on `@neusym/contract-store`, so it compares with these instead of writing the strings. |

```ts
import { withCasRetry } from '@neusym/lib-kit-helpers';

const saved = await withCasRetry({ attempts: 6, seed: `${ctx.runId ?? ctx.traceId}:${id}` }, async () => {
  const doc = await store.get<Counter>('counters', id);
  const next = { count: (doc?.data.count ?? 0) + 1 };
  await store.commit({ writes: [{ kind: 'put', collection: 'counters', id, data: next, expectedVersion: doc?.version ?? 0 }] });
  return next;
});
```

`artifacts` and `delegation` use these helpers. Most other kits still define their own `isCasConflict` and retry loop; many check `err instanceof StoreError`, which misses a conflict under worker isolation. Moving them here is a later change, kit by kit.

Not here yet: helpers for the versioned records that `skills`, `rules`, `constraints` and `model-router` keep (a head document, an active pointer, shadow overrides). Their shapes still differ from kit to kit, and they move here once they agree.

## Rules

This is a `libs/*` package (see [ARCHITECTURE.md](../../ARCHITECTURE.md)), so a kit may declare and import it. It does no I/O and reads no clock or randomness. It depends only on `@neusym/sdk`.
