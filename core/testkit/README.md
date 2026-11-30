# @neusym/testkit

Deterministic test runtime and kit-isolation helpers for unit, integration, contract, and hardening tests.

## Exports

- **`clock.ts`** — `FakeClock` for deterministic timestamps, time advancement, and instant `ctx.sleep(ms)` execution
- **`ids.ts`** — `SeqIdGenerator` for reproducible sequential IDs
- **`faults.ts`** — `FaultInjector` for deterministic failure injection across storage, model, and transport boundaries
- **`runtime.ts`**:
  - `createBaseplateHarness` — boots a real `Kernel` with deterministic clock, IDs, and faults from pre-built `drivers` or `driverDefinitions` (via `@neusym/loader`), enforcing the platform level policy (`@neusym/contract-levels`) unless custom `levelRules` are provided
  - `bootKitInIsolation` — boots a single kit alone inside a real `Kernel` with full manifest confinement, own-collection read/write enforcement, `configSchema` validation, synthetic extension-point runners/authorities for points the kit contributes to, and optional `stubPorts`

## Tests

`test/baseplate.test.ts` verifies M0 baseplate integration (empty workspace gate, 2-phase guard voting, intercepts, context pipelines, `systemStore` and `contextIssuer` grants, driver loader ordering/secret resolution/reverse shutdown, automatic `Z9` enforcement) and kernel hardening (context binding, level ceiling enforcement, guard Phase 1 write refusal, manifest confinement, own-collection reads, and tenant-bound driver facades).

The other suites also boot a real `Kernel`: `confinement.test.ts` (checked copies of contexts, writes and votes; driver port facades; per-kit fences; shutdown), `events.test.ts` (event causation and depth, delivery options, dead-letter redelivery), `observe.test.ts` (capture ceilings, sessions, span detail), `tracing.test.ts` (spans per point and stage, `guard.refused`), `kit-migrations.test.ts` (sequential `dataSchemaVersion` migrations before `start()`, `contractAdapters`, refused downgrades and missing steps), and `kit-circuit-breaker.test.ts` (stage timeouts, an optional collector's circuit opening and recovering through `half_open`, and guards failing closed with `GUARD_TIMEOUT_DENIED`).

## License

`Apache-2.0`
