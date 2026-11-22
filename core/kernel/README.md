# @nsym/kernel

Domain-agnostic composition and execution runtime for Neusym. It plans and runs a workspace from objects it is handed; reading packages from disk is `@nsym/loader`'s job.

## Modules

- **`planner.ts`**: `planWorkspace` and `CompositionError`.
  - Enforces `Z1–Z4`: ports, host-only ports, ownership, point/event/phase/authority contracts, engine dependencies and capabilities, `minLevel`, `configSchema`, `systemStore` grants.
  - Refuses kits at level `empty` (`Z5`) and runs the level policy rules it is given (`levelRules`, required; normally `PLATFORM_LEVEL_RULES` from `@nsym/contract-levels`).
  - Runs auto-attached port rules (`Z9–Z13`).
- **`contracts.ts`**: `mergeContractBundles`, the one way contracts are merged, at boot and by `nsym plan`. The same definition from several sources is fine; two different definitions of a port, point or event fail composition.
- **`engine-order.ts`**: `orderEnginesByDependencies` (vault first, providers before dependents).
- **`executor.ts` & `guard-phase.ts`**: `ExtensionExecutor`.
  - Kernel-owned level ceiling on `action.authorize`.
  - Read-only Guard Phase 1 enforced with `AsyncLocalStorage` (`PHASE1_WRITE_FORBIDDEN`), and stages in deterministic `(phaseIndex, kitId, stage)` order.
  - Atomic Phase 2 commit on `allow`, with CAS retry, and `decidedBy` on every refusal.
  - Every `deny` or `require_approval` is published as the kernel's own `guard.refused` event (point, decision, code, `decidedBy`; never the reason), except inside another guard's read-only Phase 1. A kit publishing it is refused with `EVENT_RESERVED`.
  - Intercept chains and collect/filter context pipelines; every point run and every stage runs in its own span.
- **`tracer.ts`**: `Tracer`. Opens child spans of a context and sends finished spans to the `SpanSink`; a failing sink never fails the work. Span detail (`observe.spans`): at `points` a stage or delivery span is not opened (the work runs in its parent's span); at `off`, and for work whose capture is `none`, nothing is recorded. Span records carry the work's `sessionId` unless sessions are off.
- **`tenant-store.ts`**: kit-scoped `TenantStoreView`, `ReadOnlyTenantStoreView` and granted `SystemStoreView`. Reads and writes are confined to each kit's own `collections`, and each declared event gets its `source` and the committing context's run, task, span, mode, actor, cause and depth stamped on it.
- **`kernel.ts`**: `Kernel` and `bootKernel`.
  - Binds `store@1` and `bus@1`.
  - Issues symbol-bound contexts and refuses forged ones and copies whose tenant or actor was changed (`CONTEXT_TENANT_MISMATCH`, `CONTEXT_ACTOR_MISMATCH`). The binding also holds the context's cause and event depth, so events are stamped from the kernel's record, never from a context's fields.
  - Merges the contracts kits and engines carry, then instantiates kits in required-port order with least-privilege `RuntimeHandles`, each handed the same frozen `deployment` (level, kits and engines by version; also `kernel.deployment`).
  - Subscribes each listening kit with the delivery options in its `kit.json` (`events.delivery`: `startAt`, `onFailure`, `maxAttempts`), then has the bus register them (`bus.start()`) before any kit starts.
  - Issues each event delivery's context itself: tenant, actor, run, span, session, capture, the kernel's own level, the event as cause (`causationId`) and depth + 1, and runs the listener in its own span (`event <type>`, stage-level).
  - Applies `observe` (`KernelBootOptions.observe`, from `workspace.json`): every context is issued at the lowest of the workspace's, the tenant's and the requested capture, bound like the actor (a copy that raises it is refused, `CONTEXT_CAPTURE_WIDENED`); session ids are checked (`SESSION_ID_PATTERN`) and dropped when sessions are off or the capture is `none`; events are stamped with `sessionId` and with `capture` when below `content`. `kernel.observe` exposes the settings with defaults applied.
  - Refuses any commit with an event deeper than `maxEventDepth` (default 8) with `EVENT_DEPTH_EXCEEDED`, which ends chains of events that keep causing each other.
  - `eventDelivery: 'auto'` wakes the bus for the tenant after every commit with events; `settleEvents()` waits for those deliveries, `onDeliveryIssue` hears about failures. The default, `manual`, delivers only on `drainEvents` / `replayEvents`.
  - `readEvents(tenantId, query)` and `listDeliveryFailures(tenantId)` give hosts the event timeline and the failed deliveries; `redeliverDeadLetters(tenantId, { consumerId?, seqs? })` hands dead-lettered events to their consumer again once the cause is fixed.
  - Hands `handles.issueContext` (the host's `createContext`) only to a kit that requests `contextIssuer` and is listed in `grants.contextIssuer`: the worker that runs queued tasks under their stored origin.
  - Finishes automatic deliveries, then flushes and closes engines in reverse dependency order on `stop()`.

## Boundaries

- Depends **only** on `@nsym/sdk` and `node:async_hooks`: no file, module or network I/O.
- Deterministic; multi-level isolation is achieved by running a separate `Kernel` instance per authority unit.
