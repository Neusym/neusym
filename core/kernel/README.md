# @nsym/kernel

Domain-agnostic composition and execution runtime for Neusym. It plans and runs a workspace from objects it is handed; reading packages from disk is `@nsym/loader`'s job.

## Modules

- **`planner.ts`**: `planWorkspace` and `CompositionError`.
  - Enforces `Z1–Z4`: ports, host-only ports (`audience: 'host'`), ownership, point/event/phase/authority contracts, engine dependencies and capabilities, `minLevel`, `configSchema`, `systemStore` and `contextIssuer` grants.
  - Refuses kits at level `empty` (`Z5`) and runs the level policy rules passed in (`levelRules`, required; normally `PLATFORM_LEVEL_RULES` from `@nsym/contract-levels` for `Z5–Z8`).
  - Runs auto-attached port rules (`Z9–Z14`).
- **`contracts.ts`**: `mergeContractBundles`, the single contract merge path used at boot and by `nsym plan`. Identical definitions from multiple sources merge cleanly; conflicting port, point, or event definitions fail composition.
- **`engine-order.ts`**: `orderEnginesByDependencies` (vault first, providers before dependents).
- **`executor.ts` & `guard-phase.ts`**: `ExtensionExecutor`.
  - Kernel-owned level ceiling on `action.authorize`.
  - Read-only Guard Phase 1 enforced with `AsyncLocalStorage` (`PHASE1_WRITE_FORBIDDEN`) across both store handles and engine port facades (`readMembers` allow-list), running stages in deterministic `(phaseIndex, kitId, stage)` order.
  - Atomic Phase 2 commit on `allow`, with CAS retry, and `decidedBy` on every refusal.
  - Every `deny` or `require_approval` publishes the kernel's own `guard.refused` event (point, decision, code, `decidedBy`; never reason text), skipped inside another guard's Phase 1. Any kit attempting to publish it is refused with `EVENT_RESERVED`.
  - Intercept chains and collect/filter context pipelines; every point run and stage runs in its own span.
- **`delivery-depth.ts`**: tracks event delivery depth across commits so recursive event chains stop cleanly at `maxEventDepth` (`EVENT_DEPTH_EXCEEDED`).
- **`tracer.ts`**: `Tracer`. Opens child spans of a context and sends finished spans to the `SpanSink`; a failing sink never fails the work. Honors `observe.spans` (`stages` · `points` · `off`), `observe.capture`, and `sessionId`.
- **`tenant-store.ts`**: kit-scoped `TenantStoreView`, `ReadOnlyTenantStoreView`, and granted `SystemStoreView`. Confines reads and writes to each kit's own `collections`, isolates fence scopes and dedupe keys per kit, and stamps `source`, run, task, span, mode, actor, session, capture, cause, and depth on every event.
- **`kernel.ts`**: `Kernel` and `bootKernel`.
  - Binds `store@1` and `bus@1` (including multi-process `bus-postgres` watch/draining under `eventDelivery: 'auto'`).
  - Issues symbol-bound contexts (`sleep(ms)` on kernel clock) and refuses forged contexts or copies that alter tenant, actor, mode, or capture (`CONTEXT_NOT_ISSUED`, `CONTEXT_TENANT_MISMATCH`, `CONTEXT_ACTOR_MISMATCH`, `CONTEXT_MODE_WIDENED`, `CONTEXT_CAPTURE_WIDENED`).
  - Wraps every kit port in a frozen context-latched facade (stripping `hostMembers`), and wraps every engine port in a frozen context-first, tenant-bound facade governed by `members`, `readMembers`, and `tenantBinding` (refusing undeclared bindings with `PORT_MEMBERS_UNDECLARED` / `PORT_TENANT_BINDING_UNDECLARED`; see [docs/design/engine-tenant-facades.md](../../docs/design/engine-tenant-facades.md)).
  - Subscribes listening kits using `events.delivery` (`startAt`, `onFailure`, `maxAttempts`), delivers `StoredEvent`-only payloads while the kernel issues each listener's `RuntimeContext`, and supports `readEvents` (`asc` / `desc`), `listDeliveryFailures`, `redeliverDeadLetters`, and `pruneEvents`.
  - Grants `handles.issueContext` only to kits declaring `requests.contextIssuer: true` and listed in `grants.contextIssuer`.
  - Stops cleanly once (stopped kernels refuse re-boot with `KERNEL_STOPPED`), flushing and closing engines in reverse dependency order.

## Boundaries

- License: `Apache-2.0`
- Depends **only** on `@nsym/sdk` and `node:async_hooks`: no file, module, or network I/O.
- Deterministic; multi-level isolation uses one `Kernel` instance per authority unit.
