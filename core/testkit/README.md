# @nsym/testkit

Deterministic test runtime and kit-isolation helpers for unit, integration, contract, and hardening tests.

## Exports

- **`clock.ts`** — `FakeClock` for deterministic timestamps, time advancement, and instant `ctx.sleep(ms)` execution
- **`ids.ts`** — `SeqIdGenerator` for reproducible sequential IDs
- **`faults.ts`** — `FaultInjector` for deterministic failure injection across storage, model, and transport boundaries
- **`runtime.ts`**:
  - `createBaseplateHarness` — boots a real `Kernel` with deterministic clock, IDs, and faults from pre-built `engines` or `engineDefinitions` (via `@nsym/loader`), enforcing the platform level policy (`@nsym/contract-levels`) unless custom `levelRules` are provided
  - `bootKitInIsolation` — boots a single kit alone inside a real `Kernel` with full manifest confinement, own-collection read/write enforcement, `configSchema` validation, synthetic extension-point runners/authorities for points the kit contributes to, and optional `stubPorts`

## Tests

`test/baseplate.test.ts` verifies M0 baseplate integration (empty workspace gate, 2-phase guard voting, intercepts, context pipelines, `systemStore` and `contextIssuer` grants, engine loader ordering/secret resolution/reverse shutdown, automatic `Z9` enforcement) and kernel hardening (context binding, level ceiling enforcement, guard Phase 1 write refusal, manifest confinement, own-collection reads, and tenant-bound engine facades).

## License

`Apache-2.0`
