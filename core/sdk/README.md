# @nsym/sdk

Zero-dependency, deterministic shared types, schema validators, and level contracts for Neusym.

## Modules

- **`time.ts`** — `Clock` and `IdGenerator` interfaces
- **`schema.ts`** — Manifest config validation (`ConfigSchema`, `EMPTY_CONFIG_SCHEMA`, `validateConfig`, `validateConfigSchemaDefaults`) and JSON data schema validation (`JsonSchema`, `findUnsupportedJsonSchema`, `validateJsonValue`)
- **`manifests.ts`** — Manifest and workspace schemas/types (`KitManifest` with `KitEventDelivery`, `EngineManifest`, `ProfileManifest`, `WorkspaceConfig`, `WorkspaceGrants`, `ConnectorManifest`, `PackManifest`, `WorkspaceLevel`, `AuthorityLevel`, `KIT_SECTIONS`, `compareWorkspaceLevel`)
- **`store.ts`** — Kernel store slot (`StoreSlot`), scoped store views (`TenantStoreView`, `ReadOnlyTenantStoreView`, `SystemStoreView`), write/commit/event types (events carry a kernel-stamped `EventRunContext`: `runId`, `taskId`, `spanId`, `mode`, `actorId`, `causationId`, `depth`), event reads filtered by type, run, task, trace or cause (`ReadEventsOptions`), the bus's bookkeeping (`scanEventTenants`, `registerConsumer` with `ConsumerStartAt`, `recordDeliveryFailure` / `listDeliveryFailures` with `DeliveryFailureRecord`), and `StoreError` / `StoreErrorCode`
- **`bus.ts`** — Event bus slot (`BusSlot`, with its delivery guarantees), `BusSubscription` (`startAt`, `onFailure`: `DeliveryFailurePolicy`, `maxAttempts`), `BusDeliveryReport` / `BusDeliveryFailure`, `EventHandler`, `EVENT_WILDCARD` and `DEFAULT_MAX_DELIVERY_ATTEMPTS`
- **`context.ts`** — `RuntimeContext` (with kernel-assigned `spanId` / `parentSpanId`, and `causationId` / `eventDepth` inside an event delivery), `RuntimeHandles` (including `withSpan` and the read-only `deployment`: level, kits and engines by version, as `DeploymentInfo`), `ActionProposal`, `ExecutionMode`, and `ActionEffectKind`
- **`capture.ts`** — What observing kits may keep: `CaptureLevel` (`none` · `metadata` · `content`), `SpanDetail` (`stages` · `points` · `off`), `ObserveSettings` (`workspace.json` `observe`), `narrowestCapture`, `captureAllows`, `captureOf`, and `SESSION_ID_PATTERN` / `isValidSessionId` for session ids
- **`trace.ts`** — Span types: `SpanRecord`, `SpanSink`, `ActiveSpan`, `SpanAttributes` (ids, codes, counts and flags only, never payload content)
- **`hash.ts`** — `stableJson` (code-point key order) and `stableHash` (53-bit, non-cryptographic) for naming configurations such as run manifests, and `collectStrings` (every string, key and scalar a value carries, unescaped) for content checks such as DLP and secret-leak guards
- **`extensions.ts`** — Default-export definition interfaces (`KitDefinition`, `KitInstance`, `EngineDefinition`, `EngineCreateEnv`, `EngineInstance`, `ConnectorDefinition`), 2-phase guard vote types (`GuardVote`, `GuardEvalContext`, `GuardTallyResult` with `decidedBy`), the kernel's own events (`EVENT_GUARD_REFUSED` with `GuardRefusedPayload`, `KERNEL_EVENT_SOURCE`, `KERNEL_EVENT_TYPES`), intercepts, and context collect/filter pipelines
- **`rules.ts`** — Contract bundle types (`PortContract` with its `audience`, `ExtensionPointContract`, `EventContract`, with `publisher: "kernel"` for kernel events, `CompositionPlan`, `CompositionRule`), the level mechanism (`LevelPolicy`, and `levelContractRules`, which turns a policy into `Z5–Z8`; the platform's own policy lives in `@nsym/contract-levels`), and `isEffectAllowedAtLevel`

## Boundaries

- Zero runtime npm dependencies (`scripts/boundaries/rules.json`).
- Strictly deterministic and network-free; names no kit, engine, or product.
