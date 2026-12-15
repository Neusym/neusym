# @neusym/sdk

Zero-dependency, deterministic shared types, schema validators, pure FIPS 180-4 SHA-256 hashing, and level contracts for Neusym.

## Modules

- **`time.ts`** — `Clock` and `IdGenerator` interfaces
- **`schema.ts`** — Manifest config validation (`ConfigSchema`, `EMPTY_CONFIG_SCHEMA`, `validateConfig`, `validateConfigSchemaDefaults`) and JSON data schema validation (`JsonSchema`, `findUnsupportedJsonSchema`, `validateJsonValue`; `anyOf` / `oneOf` with at most `MAX_SCHEMA_ALTERNATIVES` (16) schemas each, multiplying to at most `MAX_NESTED_ALTERNATIVES` (64) along one path; `quoteValues: false` words the messages with the schema only, never the value or an undeclared property name, for messages sent back to an agent)
- **`schema-pattern.ts`** — The ReDoS guard both use for `pattern`: a pattern is at most `MAX_SCHEMA_PATTERN_LENGTH` (512) characters and may not repeat anything that can match the same text in more than one way (nested repetition, repeated alternatives with a shared first character, two repeated parts in a row over the same characters); a string longer than `MAX_PATTERN_INPUT_LENGTH` (2048) is refused rather than matched. A refused pattern fails closed.
- **`manifests.ts`** — Manifest and workspace schemas/types (`KitManifest` with `KitEventDelivery` and optional `dataSchemaVersion`, `DriverManifest`, `ProfileManifest`, `WorkspaceConfig` with declarative `domain` config, per-kit `resilience` budgets (`WorkspaceResilienceConfig`, `KitResilienceBudget`: `stageTimeoutMs`, `circuitFailureThreshold`, `circuitResetMs`) and per-kit `isolation` (`KitIsolationMode`: `inproc` · `worker`), `WorkspaceGrants`, `ConnectorManifest`, `PackManifest`, `WorkspaceLevel`, `AuthorityLevel`, `KIT_SECTIONS`, `compareWorkspaceLevel`)
- **`store.ts`** — Kernel store slot (`StoreSlot`), scoped store views (`TenantStoreView`, `ReadOnlyTenantStoreView`, `SystemStoreView`), write/commit/event types (`EventRunContext`: `runId`, `taskId`, `spanId`, `mode`, `actorId`, `causationId`, `depth`, `sessionId`, `capture`), ascending and descending event reads (`ReadEventsOptions` with `order?: 'asc' | 'desc'`), retention pruning (`pruneEvents`), bus bookkeeping (`scanEventTenants`, `registerConsumer`, `recordDeliveryFailure` / `listDeliveryFailures`), and `StoreError` / `StoreErrorCode`
- **`bus.ts`** — Event bus slot (`BusSlot`, `StoredEvent`-only `BusEventHandler`), `BusSubscription` (`startAt`, `onFailure`: `DeliveryFailurePolicy`, `maxAttempts`), `BusDeliveryReport` / `BusDeliveryFailure`, `EVENT_WILDCARD`, and `DEFAULT_MAX_DELIVERY_ATTEMPTS`
- **`context.ts`** — `RuntimeContext` (kernel-assigned `spanId` / `parentSpanId`, `causationId` / `eventDepth`, `capture`, `sessionId`, `mode`, `sleep(ms)`), `RuntimeHandles` (`withSpan`, `callerKitId` for a port provider, frozen `deployment`: `DeploymentInfo`), `ActionProposal`, `ExecutionMode`, and `ActionEffectKind`
- **`capture.ts`** — Observation ceilings: `CaptureLevel` (`none` · `metadata` · `content`), `SpanDetail` (`stages` · `points` · `off`), `ObserveSettings`, `narrowestCapture`, `captureAllows`, `captureOf`, and `SESSION_ID_PATTERN` / `isValidSessionId`
- **`trace.ts`** — Span types: `SpanRecord`, `SpanSink`, `ActiveSpan`, `SpanAttributes` (ids, codes, counts and flags only—never payload content)
- **`hash.ts`** — `sha256Hex` (pure FIPS 180-4 SHA-256), `stableJson` (code-point key order), `stableHash` (53-bit, non-cryptographic), `collectStrings` (every string, key and scalar a value carries, unescaped) for DLP and secret-leak guards, and `verifyEd25519Signature` (async Ed25519 check through WebCrypto `globalThis.crypto.subtle`, taking a PEM or base64 SPKI public key; `false` on a bad signature or malformed input)
- **`extensions.ts`** — Default-export definition interfaces (`KitDefinition` with optional `migrations`: `KitMigration` and `contractAdapters`: `ContractVersionAdapter`, `KitInstance`, `DriverDefinition`, `DriverCreateEnv`, `DriverInstance`, `ConnectorDefinition`), 2-phase guard vote types (`GuardVote`, `GuardEvalContext`, `GuardTallyResult` with `decidedBy`), kernel events (`EVENT_GUARD_REFUSED` / `GuardRefusedPayload`, `KERNEL_EVENT_SOURCE`, `KERNEL_EVENT_TYPES`), intercepts, and context collect/filter pipelines
- **`rules.ts`** — Contract bundle types (`PortContract` with `audience`, `hostMembers`, `members`, `readMembers`, and `tenantBinding`; `ExtensionPointContract`; `EventContract`; `CompositionPlan`; `CompositionRule`), level rules (`LevelPolicy`, `levelContractRules` generating `Z5–Z8`), and `isEffectAllowedAtLevel`

## Boundaries

- License: `Apache-2.0`
- Zero runtime npm dependencies (`scripts/boundaries/rules.json`).
- Strictly deterministic and network-free; names no kit, driver, or product.
