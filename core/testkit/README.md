# @nsym/testkit

Deterministic test runtime and isolation helpers for unit, integration, and hardening tests.

## Exports

- **`clock.ts`** — `FakeClock` for deterministic timestamps and time advancement
- **`ids.ts`** — `SeqIdGenerator` for reproducible sequential IDs
- **`faults.ts`** — `FaultInjector` for deterministic failure injection
- **`runtime.ts`**:
  - `createBaseplateHarness` — boots a real `Kernel` with deterministic clock/IDs/faults from pre-built `engines` or `engineDefinitions` (via `@nsym/loader`), checking the platform level policy (`@nsym/contract-levels`) unless the test passes its own `levelRules`
  - `bootKitInIsolation` — boots a single kit alone inside a real `Kernel` with full manifest confinement, own-collection read/write enforcement, `configSchema` validation, synthetic extension-point runners/authorities for points the kit contributes to, and optional `stubPorts`

## Tests

`test/baseplate.test.ts` covers M0 baseplate integration (empty workspace gate, 2-phase guard voting, intercepts, context pipelines, `systemStore` grants, engine loader ordering/secret resolution/reverse shutdown, automatic `Z9` enforcement) and kernel hardening (context binding, level ceiling enforcement, guard phase write refusal, manifest confinement, own-collection reads).
