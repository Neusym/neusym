# @neusym/kernel

Domain-agnostic composition and execution runtime for Neusym. It plans and runs a workspace from objects it is handed; reading packages from disk is `@neusym/loader`'s job.

## Modules

- **`planner.ts`**: `planWorkspace` and `CompositionError`.
  - Enforces `Z1–Z4`: ports, host-only ports (`audience: 'host'`), ownership, reserved internal collection prefixes (`__queue_`, `__kit_`), point/event/phase/authority contracts, driver dependencies and capabilities, `minLevel`, `configSchema`, a positive-integer `dataSchemaVersion`, `systemStore` and `contextIssuer` grants.
  - Refuses kits at level `empty` (`Z5`) and runs the level policy rules passed in (`levelRules`, required; normally `PLATFORM_LEVEL_RULES` from `@neusym/contract-levels` for `Z5–Z8`).
  - Runs auto-attached port rules (`Z9–Z14`).
- **`contracts.ts`**: `mergeContractBundles`, the single contract merge path used at boot and by `neusym plan`. Identical definitions from multiple sources merge cleanly; conflicting port, point, or event definitions fail composition.
- **`driver-order.ts`**: `orderDriversByDependencies` (vault first, providers before dependents).
- **`migrations.ts`**: kit data schema migrations. `resolveMigrationChain` finds the shortest path (fewest steps) through a kit's `migrations` from the stored version to its manifest `dataSchemaVersion`, never past it (`KIT_MIGRATION_MISSING` when no path reaches it, `KIT_SCHEMA_DOWNGRADE_FORBIDDEN` when the stored version is newer); `runKitMigrationsForTenant` runs the chain under a store fence on the kit's own collections and records the version in the kernel's `__kit_schema_versions` collection (unstamped stores count as version 1; `dryRun` only plans).
- **`resilience.ts`**: `KitResilienceController`, per-kit stage budgets from workspace `resilience.kitBudgets`. A guard, collector or filter stage that exceeds `stageTimeoutMs` (a `setTimeout` race) fails with `KIT_STAGE_TIMEOUT`. Failures of `optional` collectors and `dead-letter` listeners count toward the kit's circuit breaker: after `circuitFailureThreshold` consecutive failures it opens until `circuitResetMs` (default 30 s on the kernel clock) has passed, then goes `half_open`. While it is open, those collectors are skipped and those listeners fail with `KIT_CIRCUIT_OPEN`; guards and filters are never bypassed.
- **`executor.ts` & `guard-phase.ts`**: `ExtensionExecutor`.
  - Kernel-owned level ceiling on `action.authorize`.
  - Read-only Guard Phase 1 enforced with `AsyncLocalStorage` (`PHASE1_WRITE_FORBIDDEN`) across both store handles and driver port facades (`readMembers` allow-list), and kit port facades whose contract lists `readMembers`, running stages in deterministic `(phaseIndex, kitId, stage)` order.
  - Atomic Phase 2 commit on `allow`, with CAS retry, and `decidedBy` on every refusal. A guard that throws denies with `GUARD_ERROR`, one that exceeds its kit's stage budget with `GUARD_TIMEOUT_DENIED`.
  - Every `deny` or `require_approval` publishes the kernel's own `guard.refused` event (point, decision, code, `decidedBy`; never reason text), skipped inside another guard's Phase 1. Any kit attempting to publish it is refused with `EVENT_RESERVED`.
  - Intercept chains and collect/filter context pipelines; every point run and stage runs in its own span. An `optional` collector that fails or times out contributes no items (the span is marked `degraded`) and is skipped while its kit's circuit is open.
- **`delivery-depth.ts`**: tracks event delivery depth across commits so recursive event chains stop cleanly at `maxEventDepth` (`EVENT_DEPTH_EXCEEDED`).
- Both `AsyncLocalStorage` frames are exported (`runInGuardPhase`/`currentGuardPhase`, `runInDelivery`/`currentDeliveryDepth`) for hosts that carry kit work across a hop the async chain does not follow, such as a worker isolate's call back to the host: capture the frame when the call goes out and re-enter it for the reply, so the reply is read-only inside a guard and commits at the delivery's depth.
- **`tracer.ts`**: `Tracer`. Opens child spans of a context and sends finished spans to the `SpanSink`; a failing sink never fails the work. Honors `observe.spans` (`stages` · `points` · `off`), `observe.capture`, and `sessionId`.
- **`tenant-store.ts`**: kit-scoped `TenantStoreView`, `ReadOnlyTenantStoreView`, and granted `SystemStoreView`. Confines reads and writes to each kit's own `collections`, isolates fence scopes and dedupe keys per kit, and stamps `source`, run, task, span, mode, actor, session, capture, cause, and depth on every event.
- **`kernel.ts`**: `Kernel` and `bootKernel`.
  - Binds `store@1` and `bus@1` (including multi-process `bus-postgres` watch/draining under `eventDelivery: 'auto'`).
  - Issues symbol-bound contexts (`sleep(ms)` on kernel clock) and refuses forged contexts or copies that alter tenant, actor, mode, or capture (`CONTEXT_NOT_ISSUED`, `CONTEXT_TENANT_MISMATCH`, `CONTEXT_ACTOR_MISMATCH`, `CONTEXT_MODE_WIDENED`, `CONTEXT_CAPTURE_WIDENED`). Every checked copy gets the kernel's own level, clock, ids, `sleep`, cause and depth back, whatever the copy set; run, task, trace, session and span stay the copy's.
  - Wraps every kit port in a frozen context-latched facade (stripping `hostMembers`; a member that is not a method reads through only as a primitive or a frozen copy of a string list, never as one of the provider's objects; a first argument that names a tenant and a trace without a kernel binding is refused with `CONTEXT_NOT_ISSUED`), and wraps every driver port in a frozen context-first, tenant-bound facade governed by `members`, `readMembers`, and `tenantBinding` (refusing undeclared bindings with `PORT_MEMBERS_UNDECLARED` / `PORT_TENANT_BINDING_UNDECLARED`; see [docs/design/driver-tenant-facades.md](../../docs/design/driver-tenant-facades.md)).
  - Subscribes listening kits using `events.delivery` (`startAt`, `onFailure`, `maxAttempts`), delivers `StoredEvent`-only payloads while the kernel issues each listener's `RuntimeContext`, and supports `readEvents` (`asc` / `desc`), `listDeliveryFailures`, `redeliverDeadLetters`, and `pruneEvents`. `scanEventTenants(afterSeq)` names the tenants with events after a seq and the log's head, for hosts that work per tenant (the server's sweeps find a store's tenants with it after a restart). `watchEvents(listener)` names each tenant whose log may have grown (a commit here, or one another process made that the bus heard of), for hosts that show the log live. `checkReadiness({ timeoutMs })` asks every bound driver with a `checkReady` hook whether it can serve now (2 s each by default), for readiness probes.
  - Grants `handles.issueContext` only to kits declaring `requests.contextIssuer: true` and listed in `grants.contextIssuer`.
  - Builds legacy port facades from a kit's `contractAdapters` before checking `provides`, and applies kit schema migrations for each `migrationTenants` tenant (default `['default']`; `[]` for none) before any kit's `start()`; `migrateTenant(tenantId, { dryRun })` plans or applies them on demand (`neusym migrate`).
  - Takes `resilience` (per-kit stage budgets and circuit breakers) and reports a kit's breaker with `getKitCircuitSnapshot(kitId)` (`closed` · `open` · `half_open`).
  - Stops cleanly once (stopped kernels refuse re-boot with `KERNEL_STOPPED`), flushing and closing drivers in reverse dependency order.

## Boundaries

- License: `Apache-2.0`
- Depends **only** on `@neusym/sdk` and `node:async_hooks`: no file, module, or network I/O.
- Deterministic; multi-level isolation uses one `Kernel` instance per authority unit.
