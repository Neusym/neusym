# Modular Neuro-Symbolic Architecture

> **In Plain English:** Think of Neusym like a clean Lego baseplate. The core kernel is tiny and touches no files or networks. Every capability (memory, budget, approvals, sandboxes) is an independent plug-in **Kit** that talks only through standard **Contracts**, while databases and cloud services are swappable **Engines**. Because no kit directly imports another kit, you can add, remove, or swap pieces without breaking the rest of the system.

Neusym is designed around a single structural principle: **probabilistic intelligence (models and external harnesses) proposes; deterministic symbolic architecture disposes**.

Instead of a monolithic agent framework where prompts, tools, memory, permissions, and storage share one mutable object graph, Neusym decomposes the runtime into **strictly isolated layers** governed by allow-list import rules, declarative manifests, and kernel-enforced contracts.

---

## 1. Layered Allow-List Dependency Graph

Every layer in the repository may import **only** what is explicitly permitted in [scripts/boundaries/rules.json](../../scripts/boundaries/rules.json) (checked on source tokens by `npm run check`):

```mermaid
flowchart TB
    EX["External Product Repos & Examples<br/>workspace.yaml · pack.yaml · connectors/*"]
    APPS["apps/<br/>@neusym/cli · @neusym/server<br/>(NEVER imports kits or engines directly)"]
    CORE_OP["core/operator (@neusym/operator)<br/>Shared seeds · retention · waiting snapshot (no I/O)"]
    KITS["kits/&lt;section&gt;/&lt;kit-id&gt;/ (62 Kits across 9 Sections)<br/>Deterministic · No network · No cross-kit imports"]
    PROF["profiles/ & profiles-ee/<br/>@neusym/profiles (test, local) · @neusym-ee/profiles (self-host)"]
    ENG["engines/&lt;port&gt;/&lt;driver&gt;/ (37 Built Drivers · 15 Ports)<br/>All I/O, DBs, HTTP, Sandboxes, Vaults, Models"]
    CON["contracts/ (65 Built Packages · Apache-2.0)<br/>Ports · Extension Points · Events · Rules Z1-Z14 · Contract Suites"]
    CORE["core/<br/>sdk (0 deps) · kernel (sdk only, no I/O)<br/>loader (fs/module I/O) · testkit"]

    EX --> CORE
    EX --> CON
    EX -.->|"package specs"| KITS
    EX -.->|"profile spec"| PROF
    APPS --> CORE_OP
    APPS --> CORE
    APPS --> CON
    CORE_OP --> CORE
    CORE_OP --> CON
    KITS --> CON
    KITS --> CORE
    PROF -.->|"driver specs"| ENG
    ENG --> CON
    ENG --> CORE
    CON --> CORE
```

*Solid arrows represent compile-time static imports; dashed arrows represent declarative package references resolved at boot by `@neusym/loader`.*

### Core Packages (`core/`, 5 Packages — All Apache-2.0)

| Package | Dependencies | Responsibility |
|---|---|---|
| `@neusym/sdk` | **Zero** | Core types, pure FIPS 180-4 SHA-256 hashing, deterministic canonical JSON (`stableJson`), config schema validation, event predicate evaluator, capture scale (`none`/`metadata`/`content`), trace types. |
| `@neusym/kernel` | `@neusym/sdk`, `node:async_hooks` | Pure I/O-free composition planner (`planWorkspace`), runtime kernel (`Kernel`), two-phase guard executor, extension-point runner, tenant-bound store/engine facade factory, span tracer, event context stamper. |
| `@neusym/loader` | `@neusym/sdk`, `@neusym/kernel`, Node fs/module | Only core package touching disk or importing modules: resolves kits/engines/contracts/packs by package name, parses YAML 1.2 without dependencies, merges declarative Domain Packs, enforces `neusym.lock.json` full-file digests (refusing symlinks), and boots/stops engines in topological order. |
| `@neusym/operator` | `@neusym/sdk`, `@neusym/kernel`, `@neusym/loader`, contracts | Shared operator services (`applyDomainSeeds`, `pruneRetention`, `collectWaitingSnapshot`) with zero I/O of its own so CLI and Server never drift. |
| `@neusym/testkit` | `@neusym/sdk`, `@neusym/kernel`, `@neusym/loader`, contracts | Deterministic fake clocks, ID generators, fault injectors, `createBaseplateHarness`, and `bootKitInIsolation`. |

---

## 2. The Three Connection Primitives (Contracts)

Kits **never** import other kits, and apps **never** import kits or engines. Pieces connect strictly through **65 open Apache-2.0 contract packages** (`contracts/*`) defining three primitives:

1. **Ports (`<name>@1`):** Typed interfaces with explicit `members`, `readMembers` (allowed during Guard Phase 1), `audience` (`kits` vs `host`), `hostMembers` (host-only privileged methods such as `scopes.grantScope` or `evals.configureSuite`), and `tenantBinding` rules.
2. **Extension Points (`point`):** Named hooks owned by a single port contract with ordered **named phases** (never magic priority numbers) across four kinds:
   - `guard` — Votes `allow`, `deny`, `require_approval`, or `abstain` (two-phase isolated execution).
   - `intercept` — Wraps execution like middleware (e.g., `operation-journal` wrapping `action.execute`, or `evals` replaying recorded tool results).
   - `collect` — Contributes structured context items (e.g., `skills`, `working-state`, `constraints`, `goals`, `memory`).
   - `filter` — Redacts, isolates, or marks taint on context items before model calls (`secrets`, `tenancy`, `injection-guard`).
3. **Events (`type`):** Append-only, kernel-stamped records (`tenantId`, `actorId`, `runId`, `taskId`, `spanId`, `sessionId`, `mode`, `capture`, `causationId`, `depth`, `source`) committed atomically in the same store transaction as state mutations.

---

## 3. Two-Phase Guard Evaluation & Atomic Commits

Every high-stakes decision (`action.authorize`, `output.release`, `task.complete`, `harness.step`, `trigger.admit`, `delegation.spawn`, `memory.admit`) runs through the kernel's **two-phase guard protocol**:

```mermaid
sequenceDiagram
    participant Caller as Runner Kit (e.g. tool-gateway)
    participant Kernel as @neusym/kernel (Guard Phase ALS)
    participant G1 as Guard 1 (e.g. injection-guard)
    participant G2 as Guard 2 (e.g. budget)
    participant Auth as Authority Guard (e.g. action-gate)
    participant Store as store@1 (CAS + Events)

    Caller->>Kernel: runGuardPoint(ctx, "action.authorize", proposal)
    Kernel->>Kernel: Validate proposal & workspace level ceiling
    Note over Kernel,Auth: Phase 1 — Read-Only AsyncLocalStorage Guard Scope
    Kernel->>G1: evaluate(readOnlyStore, proposal)
    G1-->>Kernel: { decision: "abstain" }
    Kernel->>G2: evaluate(readOnlyStore, proposal)
    G2-->>Kernel: { decision: "abstain", commitWrites: [...], commitEvents: [...] }
    Kernel->>Auth: evaluate(readOnlyStore, proposal)
    Note right of Auth: Any direct store write throws<br/>PHASE1_WRITE_FORBIDDEN
    Auth-->>Kernel: { decision: "allow", commitWrites: [...], commitEvents: [...] }

    alt Any guard voted deny or require_approval
        Kernel->>Store: Publish kernel event guard.refused (no guard writes committed)
        Kernel-->>Caller: { decision: "deny" | "require_approval", code, decidedBy }
    else Unanimous non-deny + Authority allowed
        Note over Kernel,Store: Phase 2 — Atomic Commit (retries CAS_CONFLICT up to 3x)
        Kernel->>Store: Commit all proposed commitWrites + commitEvents atomically
        Store-->>Kernel: Committed
        Kernel-->>Caller: { decision: "allow", decidedBy }
    end
```

Key guarantees:
- **Zero side effects on refusal:** During Phase 1, any direct write through `storeFor` or a non-`readMembers` engine method throws `PHASE1_WRITE_FORBIDDEN`. Guards instead return declarative `commitWrites` and `commitEvents` that the kernel commits atomically in Phase 2 **only if every guard passes**.
- **Explicit authority:** Points marked `requiresAuthority: true` (such as `action.authorize`, `task.complete`, `delegation.spawn`) fail closed unless exactly one loaded kit claims `authorityFor` and votes `allow`.
- **Mandatory refusal record:** Every `deny` or `require_approval` causes the kernel itself to emit the reserved `guard.refused` event (which no kit is allowed to forge).

---

## 4. Confinement, Tenant Facades & Determinism

| Guarantee | Mechanism |
|---|---|
| **Manifest-only state isolation** | A kit can read and write **only** its own declared `collections` in `kit.json`. Cross-tenant state requires both `requests.systemStore: true` in the manifest and explicit operator opt-in under `grants.systemStore` in `workspace.yaml`. |
| **Kernel-issued contexts** | Every kit port method takes `ctx: RuntimeContext` first. The kernel verifies that `ctx` was issued by that kernel instance (`CONTEXT_NOT_ISSUED`), latches `tenantId` and `actorId` (`CONTEXT_TENANT_MISMATCH` / `CONTEXT_ACTOR_MISMATCH`), and enforces one-way narrowing for `mode` (`live → shadow | simulation`) and `capture` (`content → metadata → none`). |
| **Tenant-bound engine facades** | Kits never receive raw engine objects or lifecycle methods (`close`, `start`, `stop`). The kernel wraps every engine port in a frozen context-first facade according to `contract.json` `members`, `readMembers`, and `tenantBinding` (see [engine-tenant-facades.md](../design/engine-tenant-facades.md)). |
| **Deterministic core & kits** | `core/*`, `contracts/*`, `kits/*/*`, and `examples/**` forbid `Date.now`, `new Date()`, `Math.random`, `crypto.randomUUID`, `performance.now`, dynamic `import()`, `require`, `eval`, and `Function` (verified by `scripts/ci/source-scan.mjs`). Kits use `ctx.nowMs()`, `ctx.nowIso()`, and `ctx.nextId()`. |
| **Domain-free platform** | `scripts/ci/domain-free.mjs` verifies that all 8 platform roots stay completely free of customer or vertical-specific vocabulary. |

---

## 5. Plug-In / Plug-Out Rules (Summary of Rules 1–12)

1. **Loaded by package name:** Every kit (`kit.json`), engine (`engine.json`), and connector (`manifest.json`) is loaded by npm package name with a single `default` export — never by directory scanning.
2. **Manifest confinement:** Kits access only declared ports, collections, points, events, and config keys.
3. **Single contract owner & zero raw literals:** Every point and event has exactly one owning contract package; kit source files import exported constants (never raw strings).
4. **No cross-kit IDs:** No kit, engine, or pack names another kit or engine by ID.
5. **Versioned ports only:** `provides`, `requires`, and `optional` list versioned ports (`tasks@1`); `needs` lists only `minLevel` and required port capabilities.
6. **Named phases, not numbers:** Extension-point stages run in deterministic `(phaseIndex, kitId, stage)` order.
7. **No dead contributions:** Unknown points, kinds, or phases always fail composition.
8. **Levels check sockets, never kit IDs:** `contracts/levels/contract.json` specifies required ports, authorities, and phases per level (`Z5–Z8`), so any conforming kit can fill a socket.
9. **Demand-driven engine boot:** `@neusym/loader` selects only needed ports, boots `vault@1` first to resolve `vault:` secrets, constructs engines in dependency order, and flushes/closes them in reverse order.
10. **Identical plan & boot rules:** Both `neusym plan` and `Kernel` enforce port capabilities and contract rules (`Z9` store, `Z10` scheduler→budget, `Z11–Z12` retrieval scopes, `Z13–Z14` policy & memory guard isolation).
11. **Manifest-owned `configSchema`:** Defaults live exclusively in manifests; unknown keys or invalid types stop boot.
12. **Standalone proof:** Every built kit passes `bootKitInIsolation`, every built port exports reusable contract test cases (`build*ContractCases`), and unplugging a kit never deletes persisted data.

---

## 6. Code Example: Writing a Custom Kit

A custom kit is a standalone ESM package containing `kit.json` and a default-exported `KitDefinition`. Below is the real pattern from [examples/demo-product/status-report](../../examples/demo-product/status-report):

```json
// kit.json
{
  "id": "invoice-verifier",
  "version": "0.1.0",
  "needs": { "minLevel": "review" },
  "provides": [],
  "requires": ["tasks@1"],
  "optional": [],
  "owns": [],
  "collections": [],
  "runs": [],
  "contributes": [
    { "point": "context.build", "kind": "collect", "phase": "skills", "stage": "policy-hint" },
    { "point": "task.complete", "kind": "guard", "phase": "validate", "stage": "verify-totals" }
  ],
  "events": { "publishes": [], "listens": [] },
  "configSchema": {
    "type": "object",
    "additionalProperties": false,
    "properties": {
      "maxEvidenceAgeMs": { "type": "integer", "minimum": 0, "default": 60000 }
    }
  }
}
```

```ts
// src/index.ts
import { EXECUTOR_POINTS } from '@neusym/contract-executor';
import {
  TASKS_CONTRACT,
  TASKS_POINTS,
  TASKS_PORT,
  type TaskCompleteInput,
  type TasksPort,
} from '@neusym/contract-tasks';
import type { GuardVote, KitDefinition, KitManifest } from '@neusym/sdk';
import kitJson from '../kit.json' with { type: 'json' };

const deny = (code: string, reason: string): GuardVote => ({ decision: 'deny', code, reason });

const invoiceVerifier: KitDefinition = {
  manifest: kitJson as KitManifest,
  contracts: {
    ports: [TASKS_CONTRACT],
    points: [...TASKS_POINTS, ...EXECUTOR_POINTS],
  },
  create(handles, config) {
    const maxAgeMs = config.maxEvidenceAgeMs as number;
    return {
      collectors: {
        'policy-hint': (ctx) => [
          {
            id: 'invoice-verifier:hint',
            source: 'system',
            kind: 'instructions',
            tenantId: ctx.tenantId,
            content: 'Always verify invoice totals via ledger_get before completing.',
          },
        ],
      },
      guards: {
        'verify-totals': async ({ ctx }, input: TaskCompleteInput) => {
          const tasks = handles.requirePort<TasksPort>(TASKS_PORT);
          const task = await tasks.getTask(ctx, input.taskId);
          const run = task?.activeRunId ? await tasks.getRun(ctx, task.activeRunId) : undefined;
          const obs = run?.checkpoint.observations.filter((o) => o.toolName === 'ledger_get').at(-1);

          if (!obs || obs.untrusted || obs.status !== 'ok' || !input.evidenceIds.includes(obs.id)) {
            return deny('INVOICE_UNVERIFIED', 'A cited trusted ledger_get observation is required.');
          }
          if (obs.fetchedAtMs === undefined || ctx.nowMs() - obs.fetchedAtMs > maxAgeMs) {
            return deny('INVOICE_STALE', 'Ledger observation exceeded freshness window.');
          }
          return { decision: 'abstain' };
        },
      },
    };
  },
};

export default invoiceVerifier;
```

Notice how the kit:
- Uses `ctx.nowMs()` instead of `Date.now()`
- Imports contract constants (`TASKS_PORT`, `TASKS_POINTS`) instead of string literals
- Returns `{ decision: 'abstain' }` when passing (only the designated `authorityFor` kit votes `allow`)
- Can be plugged into or unplugged from any `workspace.yaml` by package name with zero core edits.
