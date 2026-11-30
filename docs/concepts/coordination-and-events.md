# Event Backbone, Multi-Agent Coordination & Reliability

> **In Plain English:** Real work is messy: webhooks arrive out of order, big goals split into parallel tasks, agents get stuck repeating failed ideas, and multi-system actions sometimes fail halfway through. This page explains the kits that coordinate background workers, lock shared files so parallel agents never overwrite each other, stop dead-end loops, and roll back partial failures.

Neusym is built for **continuous, parallel autonomous work** driven by both incoming events and persistent goals — without collapsing into race conditions, context drift, infinite retries, or cascading agent storms.

---

## 1. The Event Backbone

Every state mutation in Neusym commits its events **atomically** in the same store transaction as document writes (`events` table, strict append-only). The `bus@1` engine (`bus-inproc` OSS; `bus-postgres` Enterprise) delivers events to each listening kit via independent per-subscriber `event_cursors`:

- **At-least-once, strictly in `seq` order** per tenant.
- **One active delivery per tenant** (across processes via `bus:delivery` store fencing and `LISTEN/NOTIFY` on Postgres).
- **Per-kit delivery policy** declared in `kit.json`:
  - `startAt: "beginning" | "latest"` — Projections replay history; reactions start at tail.
  - `onFailure: "block" | "dead-letter"` — Projections (`diagnostics`, `lineage`) hold the cursor until resolved; reactions (`evals`, `observability`, `intake`, `event-router`) retry `maxAttempts` times, then dead-letter (`neusym events --failures` / `neusym events --redeliver`).
- **Cascade protection:** The kernel stamps `actorId`, `causationId`, and `depth` on every event. Any chain exceeding `maxEventDepth` (default `8`) fails closed with `EVENT_DEPTH_EXCEEDED`, halting runaway event-agent loops deterministically.

---

## 2. Dual-Trigger Control Plane: Reactive Events + Proactive Goals

```mermaid
flowchart TB
    subgraph REACTIVE["Reactive Loop (System & External Events)"]
        WH["HMAC Webhook / POST /events/ingest<br/>intake@1 (permanent dedupe + stale-event rejection)"]
        TRIG["Deterministic Intake Triggers (OSS)<br/>envelope-only prompt · tainted payload"]
        ER["Hybrid Semantic Event Router (Enterprise)<br/>event-router@1: <1ms rule fast-path +<br/>taint-isolated LLM closed-enum check"]
    end

    subgraph PROACTIVE["Proactive / Homeostatic Loop (Persistent Goals)"]
        GOAL["goals@1<br/>Finite Objectives & Continuous Monitoring Goals"]
        PLAN["planner@1<br/>Bounded Parallel DAG (maxParallelSteps, $fromStep, when)"]
        SCHED["scheduler@1 + timers@1<br/>Cron / Wait / Approval Expiry Timers"]
    end

    subgraph EXEC["Role-Routed Parallel Execution"]
        Q["queue@1 (tasks:<role>) + worker-pool"]
        S1["procedure-executor (0-LLM deterministic)"]
        S2["harness (API LLM loop)"]
        S3["cli-executor (ACP / external CLI harness in sandbox)"]
    end

    WH --> TRIG & ER
    TRIG & ER --> Q
    GOAL --> PLAN
    SCHED --> PLAN & Q
    PLAN --> Q
    Q --> S1 & S2 & S3
```

### Reactive Event Admission & Routing
- **`@neusym/kit-intake` (OSS):** Enforces registered producer authentication (`requireTrustedProducer`), permanent `(source, eventId)` deduplication, stale out-of-order rejection (`intentKey` + `eventTimestampMs`), and declarative `triggers` where prompts interpolate only safe envelope fields (`{{type}}`, `{{id}}`, `{{source}}`) while raw event payloads arrive strictly as `tainted: true` context.
- **`@neusym/kit-event-router` (Enterprise):** Adds hybrid symbolic + governed LLM routing (`rule`, `semantic_llm`, `hybrid`). Rule matches dispatch in `<1ms` on the bus; unmatched ambiguous events never block the bus — instead, `event-router` queues a read-only check task constrained to a closed-enum `outputSchema` over operator-registered routes, validates confidence/urgency, and emits `route.decided`, `route.ignored`, or `route.escalated` (notifying operators via `notifier@1`).

### Proactive Goals, DAG Plans & Delegation
- **Finite & Continuous Goals (`@neusym/kit-goals`):** Continuous monitoring goals stay open across periodic checks (`v5-20`), emitting `no_action` when healthy or spawning corrective subtasks on drift.
- **DAG Planner (`@neusym/kit-planner`):** Executes dependency graphs with `maxParallelSteps`, `$fromStep` artifact handoffs, conditional `when` branches (e.g., spawning a conflict resolver only when an integration gate fails), step-level `acceptanceCriteria`, and bounded step retries. Operator-supplied `procedureInput` passes through while model-originated `procedureInput` is blocked by default (`CODE_PLAN_PROCEDURE_INPUT_FORBIDDEN`).
- **Delegation (`@neusym/kit-delegation`):** Spawns child tasks and fan-out/barrier batches inheriting the parent's `budget@1` scope (preventing sub-task spend escape, `v5-08`) and resolves cross-agent disagreements through a named arbiter with `scheduler` timeouts (`v5-07`).

---

## 3. Three Interchangeable Execution Substrates

Neusym owns the outer governance, coordination, and verification loops while letting you pick the optimal `executor@1` per workspace (and mix them across role workspaces sharing one database):

| Substrate | Kit | Best For | Key Mechanics |
|---|---|---|---|
| **Zero-LLM Deterministic** | `@neusym/kit-procedure-executor` | Preflight checks, schema validations, archive verification, deterministic commits | Runs registered tools directly from `procedureInput` at ~\$0 LLM cost; mints `trusted: true` evidence artifacts. |
| **API-Model Operational Loop** | `@neusym/kit-harness` | High-volume parallel triage, investigation, drafting, tool workflows | Multimodal `ModelMessage`, streaming, token-budget compaction (`trim.ts`), `parallelSafe` read batching, loop detection (`v5-10`), run-manifest pinning (`v5-09`). |
| **External CLI Agent Harnesses** | `@neusym/kit-cli-executor` + `cli-harness@1` (`@neusym/engine-cli-harness-acp`) | Deep multi-step inner loops inside isolated containers/microVMs | Bidirectional ACP v2/v1 JSON-RPC 2.0 over `runner.spawnInSession`, `blackboard@1` lease enforcement, zero-secret Host Relay Proxy, forensic archive capture. |

---

## 4. Parallel Multi-Agent Coordination & Conflict-Free Merging

When multiple workers operate concurrently on shared entities or repositories, Neusym coordinates them deterministically:

1. **Role-Isolated Queues (`worker-pool` + `tasks`):** Tasks declare `workerRole`, routed to `tasks:<role>`. Worker pools lease only `allowedRoles`, and `tasks` denies creating unlisted roles (`allowedCreateRoles`).
2. **Blackboard Leases, Frozen Contracts & Notes (`@neusym/kit-blackboard`):**
   - Workers acquire **path leases** and **symbol-write leases** with lock modes and TTL heartbeats (`cli-executor` enforces lease boundaries before export, failing out-of-scope edits with `CLI_LEASE_SCOPE_VIOLATION`).
   - Preflight tasks publish **frozen interface contracts** (`plan.contract`) injected into every parallel worker's context so concurrent agents build against identical signatures.
   - Workers share structured **discovery notes** (`symbol_map`, `constraint`, `interface_spec`, `discovery`).
3. **Speculative AST Integration & Drift Detection (`@neusym/kit-sandbox` + `runner@1`):**
   - `sandbox.verify_archive` applies a worker's tree-delta archive inside an isolated offline container (`--network none`, `--cap-drop=ALL`, `--read-only`), runs allowlisted verification commands, spills redacted logs to `blobs@1`, and returns strictly scalar `untrusted: false` metadata so `procedure-executor` mints trusted completion evidence.
   - `sandbox.integrate_archives` speculatively merges parallel worker overlays using Neusym's zero-dependency **`ast-merge-3way`** structured merger (eliminating false adjacency conflicts on JSON configs and exported symbols), checks for **cross-file exported symbol drift**, and verifies the integrated tree before any commit.
4. **Fenced Run Leases (`@neusym/kit-resilience`):** Checks run status, `claimEpoch`, and queue lease expiry before each step (`HALT_LEASE_LOST`), preventing split-brain workers after pauses or restarts (`v5-04`).

---

## 5. Long-Horizon Agent Reliability (`working-state`, `convergence`, `constraints`)

Three Apache-2.0 kits prevent common multi-step LLM failure modes (proven in `examples/coding-benchmark`):

| Kit | Problem Solved | How It Works |
|---|---|---|
| **`@neusym/kit-working-state`** | Agents forget prior progress or overwrite operator goals after context compaction | Persists a structured external ledger (`known`, `tried`, `next`, `never`) separate from operator-pinned `operatorGoalSummary` and `fence`; injects fresh state at `context.build` phase `plan` with strict taint separation. |
| **`@neusym/kit-convergence`** | Agents repeat identical failing approaches and burn tokens in dead-end loops | Fingerprints stage outcomes (`computeSawHash`), injects `EXPECTED / SAW / FENCE / DEAD ENDS` feedback, and halts deterministically on repeated identical failures (`HALT_SAME_SAW_REPEATED`). |
| **`@neusym/kit-constraints`** | Long prose prompts bury critical invariants or let stale checks count after late edits | Stores versioned, scope-matched single-line rules (`never`, `always`, `required_check`, `split_rule`, max 240 chars), injects matching rules into `context.build`, and enforces `afterLastMutatingTool` checks on `task.complete`. |

---

## 6. Enterprise Multi-System Coordination (`saga` & `a2a-bridge`)

For enterprise workflows spanning multiple external systems or federated agent runtimes, Enterprise Edition provides two kits built directly on open Apache-2.0 contracts (`@neusym/contract-saga`, `@neusym/contract-a2a`, `@neusym/contract-a2a-transport`):

### Durable Compensating Sagas (`@neusym/kit-saga` — Enterprise)
When a multi-system workflow succeeds on Step 1 (e.g., reserve inventory / create preview) and Step 2 (update ticket), then fails on Step 3, `saga@1` automatically executes registered compensating tools in **strict reverse order** through `tool-gateway` and `operation-journal`, emitting `saga.changed` and `saga.compensation_failed` on definitive compensation errors.

```ts
import { SAGA_PORT, type SagaPort } from '@neusym/contract-saga';

const saga = kernel.requirePort<SagaPort>(SAGA_PORT);
const record = await saga.beginSaga(ctx, { sagaKey: 'order-fulfill-901' });

await saga.registerStep(ctx, record.id, {
  stepKey: 'reserve-inventory',
  order: 1,
  forwardOpKey: 'inv-reserve-901',
  forwardToolName: 'inventory.reserve',
  compensateToolName: 'inventory.release',
  compensateArgs: { reservationId: 'res-901' },
});
// If the task fails downstream (or an operator calls POST /sagas/:id/compensate),
// kit-saga executes registered compensations in reverse order (N -> 1).
```

### Governed A2A v1.0 Federation (`@neusym/kit-a2a-bridge` + `@neusym/engine-a2a-transport-http` — Enterprise)
Exposes authenticated Agent Card discovery (`GET /.well-known/agent-card.json`) and JSON-RPC 2.0 endpoints (`POST /a2a/v1/rpc`: `message/send`, `tasks/get`, `tasks/cancel`) where:
- **Inbound peer tasks** are admitted idempotently and marked `tainted: true` by construction.
- **Outbound peer delegation** verifies pinned Agent Card SHA-256 hashes (`cardSha256`), enforces strict HTTPS peer allowlists and per-peer budget caps, leases auth headers from `vault@1`, and journals outbound calls idempotently.
