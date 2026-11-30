# Graduated Authority, Safety & Trust

> **In Plain English:** Instead of trusting an AI with everything at once, Neusym lets you start in read-only mode (`review`) and unlock power step-by-step (`draft` → `execute` → `commit`). Every write is journaled against crashes, every outside document is treated as untrusted data, and irreversible actions automatically pause until a second human approves the exact details.

Production organizations reject "all-or-nothing" autonomous agents because a single hallucinated API call, prompt injection, or retried timeout can cause irreversible financial or security damage. Neusym solves this at the **kernel boundary** through graduated authority levels, transactional journaling, cryptographic approvals, taint isolation, and tamper-evident auditing.

---

## 1. The 5-Level Authority Ladder (`Z5–Z8`)

Every workspace explicitly declares its `level` in `workspace.yaml`. The kernel enforces the level ceiling unconditionally on every tool call (`LEVEL_CEILING_DENIED`) and verifies cumulative required **sockets** (ports, authorities, and extension-point phases from [contracts/levels/contract.json](../../contracts/levels/contract.json)):

```mermaid
flowchart LR
    L0["empty<br/>Zero kits permitted<br/>Baseplate only"] --> L1["review<br/>Read-only safe loop<br/>budget · taint · tenant · DLP · secret-leak"]
    L1 --> L2["draft<br/>Verified deliverables<br/>goals · artifacts · validators · completion-gate"]
    L2 --> L3["execute<br/>Granted, journaled writes<br/>action-gate · operation-journal · audit-ledger"]
    L3 --> L4["commit<br/>High-stakes human-bound writes<br/>approvals · notifier · target-state hash"]
```

| Level | Permitted Tool Effects | Kernel-Required Sockets (Cumulative) | Typical Production Rollout |
|---|---|---|---|
| `empty` | None (kits refused) | Baseplate only | Kernel / engine smoke tests |
| `review` | `read` | Ports: `store`, `bus`, `tasks`, `tools`, `scopes`, `budget`, `secrets`. Phases: `action.authorize:{budget,taint,tenant}`, `context.build:{redact,isolate,taint}`, `output.release:{secret-leak,tenant-dlp}`, `harness.step:budget`, `trigger.admit:identity` | **Week 1 (Shadow & Triage):** Live ingestion, diagnosis, zero external mutations |
| `draft` | `read`, `draft` | + Ports: `goals`, `artifacts`. Authority: `task.complete`. Phases: `task.complete:{authority,validate}`, `action.authorize:validate` | **Week 2 (Verified Drafts):** Immutable SHA-256 artifacts, offline sandbox runs, dry-run simulations |
| `execute` | `read`, `draft`, `execute` | + Ports: `grants`, `operations`, `audit`. Authority: `action.authorize`. Phases: `action.authorize:{precheck,authority}`, `action.execute:journal`, `task.complete:precheck` | **Week 3 (Bounded Automation):** Revocable grants, standing seals, idempotent journaled writes, hash-chained audit |
| `commit` | `read`, `draft`, `execute`, `commit` | + Ports: `approvals`, `notifier` | **Week 4+ (High-Stakes Autonomy):** Parameter/goal/target-state-bound human approvals with separation of duties |

> **Multi-level isolation:** To combine untrusted drafting workers with privileged release/commit execution, run dedicated workspaces at different levels (e.g., `draft` builder workspace + `commit` zero-LLM release workspace) sharing one database via role-scoped queues (`workerRole`).

---

## 2. Eliminating the Human Bottleneck: Authority × Urgency

Neusym separates **authority** (*whether* an action may proceed autonomously) from **urgency** (*when* to interrupt a human):

| | **Low Urgency** | **High Urgency** |
|---|---|---|
| **Autonomous Authority** (`review`, `draft`, bounded `execute`) | Background parallel AI execution (queued, budget-capped, zero human touch) | Immediate parallel AI triage & safe automated containment (zero human wait) |
| **Operator Authority Required** (irreversible, high blast-radius, `commit`) | Async approval queue (waits safely for batch operator review with zero interruption) | Synchronous operator alert via `notifier@1` carrying pre-computed diagnosis, live `readTargetState` diff, and `scheduler` expiry timer |

Confidence scores may steer retries or model-tier escalation within an existing grant, **never** bypass `commit` authority.

---

## 3. Write-Ahead Operation Journal & `UNKNOWN` Reconciliation

Network timeouts during external side effects are the #1 cause of duplicate payments and corrupted external state. At level `execute` and above, `@neusym/kit-operation-journal` wraps `action.execute` with a strict write-ahead state machine:

```mermaid
stateDiagram-v2
    [*] --> PREPARED: Save intent + args hash before call
    PREPARED --> CONFIRMED: External tool succeeded (cached)
    PREPARED --> REJECTED: Clean pre-call refusal
    PREPARED --> UNKNOWN: Timeout / crash / MCP error (locks retries)
    UNKNOWN --> CONFIRMED: Operator reconciles confirmed
    UNKNOWN --> REJECTED: Operator reconciles rejected
```

Key invariants (proven by catalog scenarios `v5-05`, `v5-14`, `v5-15`, `v5-16`, `v5-21`):
- **Cross-run idempotency:** Re-invoking a confirmed `opKey` with identical parameters returns the cached confirmation without re-calling the external API.
- **Parameter tampering protection:** Reusing an `opKey` with different arguments fails closed with `ACTION_ARGS_CHANGED`.
- **Fail-closed `UNKNOWN` lock:** If an external call times out or an MCP server returns `isError: true`, the operation transitions to `UNKNOWN` and the task cannot claim completion (`task.complete` precheck blocks it) until an operator inspects the external system and settles it via `neusym reconcile <dir> <opKey> confirmed|rejected --as ops-1` (or `POST /operations/:opKey/reconcile`).
- **Restore-mode write lock:** After a database backup restore, enabling restore mode blocks all new writes until in-flight operations are reconciled.
- **Deterministic business `opKey`:** For cross-agent at-most-once guarantees across parallel workers, supply a deterministic business key (e.g., `refund:<invoiceId>:<reason>`) rather than relying on the per-run fallback key, and set `idempotentByOpKey: true` only when the connector forwards `opKey` to a remotely idempotent endpoint.

---

## 4. Grants, Standing Seals & Bound Human Approvals

### Execution Grants & Standing Seals (`@neusym/kit-action-gate`)
- Every `execute` or `commit` call requires an active grant from `grants@1` (versioned, revocable mid-run, optionally bound to `goalId` and `goalRevision`, with `maxUses` and `expiresAt`).
- **Standing seals** authorize recurring `execute` work kinds without per-action grants — and **are forbidden on `commit` tools** (`STANDING_SEAL_COMMIT_FORBIDDEN`).
- When a goal changes (`goal.revised`), stale grants and pending approvals tied to the previous revision are invalidated automatically (`v5-03`).

### Bound Approvals (`@neusym/kit-approvals`)
When a `commit` action runs in live mode without a single-use approval grant:
1. `tool-gateway` computes the canonical parameter hash (and invokes `readTargetState` if declared on the tool to hash live external state) and opens a pending request via `approvals@1`.
2. The task parks cleanly in `waiting` state (zero compute burned while waiting) and `notifier@1` dispatches an operator notice.
3. A **different actor** (`allowSelfApprove: false` enforces separation of duties) inspects the live target state (`GET /approvals/:id/target-state` or `neusym approve`) and approves or rejects.
4. On approval, `approvals` issues a **single-use (`maxUses: 1`) bound grant** matching the exact tool, parameters, goal revision, and `targetStateHash`, and emits `signal.resolved` to wake the task.
5. Before executing, `tool-gateway` re-reads `readTargetState`: if the external object changed while waiting, the approval is invalidated and a fresh approval is requested. If the `scheduler` expiry timer fires first, the request expires (`APPROVAL_EXPIRED`).

---

## 5. Three-Tier Reversibility Ladder & Independent Review Quorum

Two Apache-2.0 kits layer deterministic risk classification and isolated peer verification directly onto the authority pipeline:

### Reversibility Gate (`@neusym/kit-reversibility-gate`)
Classifies actions deterministically into three undo-price tiers (with monotonic label escalation — an agent can never downgrade a higher tier by spoofing metadata):

| Undo Tier | Meaning | Enforced Ladder |
|---|---|---|
| `one_click` | Cheaply reversible (e.g., draft/edit in isolated overlay) | Standard authority & optional evidence |
| `cleanup` | Reversing requires cleanup or affects public interfaces | Requires trusted evidence artifacts, required trace tools (e.g., test execution), and/or `@neusym/kit-independent-review` quorum (`UNDO_TIER_REVIEW_REQUIRED`) |
| `no_undo` | Irreversible mutation (e.g., destructive migration, external funds transfer) | Escalates directly to wakeable human approval via `approvals@1` (`UNDO_TIER_NO_UNDO`) |

### Independent Review (`@neusym/kit-independent-review`)
Runs **1–5 context-isolated reviewer tasks** with zero producer conversation history, cryptographically bound to immutable artifact digests and action arguments:
- **Unanimous approve:** Unlocks the gated action automatically.
- **Unanimous reject:** Returns structured findings to the producer (and records a convergence attempt when `convergence@1` is bound).
- **Disagreement:** Escalates to a human arbiter for resolution.

```yaml
# Declarative reversibility policy seed in workspace.yaml
domain:
  seeds:
    reversibilityPolicies:
      - name: production-undo-ladder
        active: true
        rules:
          - id: public-api-edits
            tier: cleanup
            toolNames: [repo.apply_patch]
            mutatedPathPrefixes: [src/api/]
          - id: destructive-migrations
            tier: no_undo
            toolNames: [db.apply_migration]
        requireTrustedEvidenceTiers: [cleanup, no_undo]
        requiredTraceToolsForCleanup: [sandbox.verify_archive]
```

---

## 6. Prompt Injection Defense & Structured Taint Declassification

Neusym defends against indirect prompt injection using **sticky run-level taint** plus an explicit **Reader / Actor Split** (never heuristic prompt filters):

```mermaid
sequenceDiagram
    participant Agent as Clean Acting Run
    participant GW as Tool Gateway
    participant Guard as Injection Guard
    participant Ext as Allowlisted Reader Tool
    participant Raw as Untrusted Document

    Agent->>GW: Call invoice.extract (docId = inv-42)
    GW->>Ext: Run isolated tainted reader (zero write tools)
    Ext->>Raw: Read raw external PDF / email
    Raw-->>Ext: Contains hidden prompt injection text
    Ext-->>GW: Return typed JSON fields only
    GW->>GW: Strictly validate bounded outputSchema
    GW->>Guard: Independent allowlist and schema check
    Guard-->>GW: Validated -> mark declassified and audit
    GW-->>Agent: Safe typed fields (Agent stays untrusted = false)
    Agent->>GW: Call ledger.post_credit with validated fields
    Note over GW,Guard: Allowed to proceed through execute or commit guards
```

- **Default fail-closed:** Every external tool result defaults to `untrusted: true`. Once a run observes any untrusted payload, its checkpoint becomes `tainted: true` permanently, and `injection-guard` blocks all `draft`, `execute`, and `commit` actions for that run (`v5-23`).
- **Structured declassification does NOT wash an already-tainted run:** Only a clean acting run invoking an operator-allowlisted `read` extractor tool (`declassificationAllowlist` + strict closed `declassifies.outputSchema`) receives typed fields without tainting the actor.

```ts
// Tool declaration with structured taint declassification
const extractInvoiceTool: ToolDefinition = {
  name: 'invoice.extract',
  description: 'Extracts typed invoice fields from an untrusted document.',
  effect: 'read',
  inputSchema: {
    type: 'object',
    required: ['documentId'],
    additionalProperties: false,
    properties: { documentId: { type: 'string', minLength: 1 } },
  },
  declassifies: {
    outputSchema: {
      type: 'object',
      required: ['invoiceId', 'amountCents', 'currency'],
      additionalProperties: false,
      properties: {
        invoiceId: { type: 'string', pattern: '^INV-[0-9]+$' },
        amountCents: { type: 'integer', minimum: 1, maximum: 10_000_000 },
        currency: { type: 'string', enum: ['USD', 'EUR', 'GBP'] },
      },
    },
  },
  async execute(args) {
    // Runs isolated extraction; any schema violation or freeform text fails closed
    return { untrusted: true, data: await parseUntrustedInvoice(String(args.documentId)) };
  },
};
```

---

## 7. Secret Redaction, Tenant DLP, Audit Anchoring & Capture Ceilings

- **Secrets & Redaction (`@neusym/kit-secrets` + `vault@1`):** Secret values are leased into process memory only (never persisted to the database), scrubbed from every model context, tool output, span, artifact download, and feedback string (including object keys and numeric values, longest match first), and dynamically revoked on lease expiry (`vault-openbao`).
- **Cross-Tenant DLP (`@neusym/kit-tenancy` + `dlp@1`):** Host-only `dlp@1` registers per-tenant canary/confidential markers under `__platform__`. `tenancy` blocks any `context.build` or `output.release` containing another tenant's marker without revealing the marker or owning tenant (`v5-24`).
- **Hash-Chained Audit Ledger & Pullable Anchors (`@neusym/kit-audit-ledger`):** Appends every authorized action, policy version, approval, and declassification into a FIPS 180-4 SHA-256 (or opt-in HMAC) hash chain. Operators pull `<seq>:<hash>` anchors (`neusym audit anchor` / `GET /audit/anchor`) into an external witness store and verify end-to-end integrity anytime (`neusym audit verify --anchor <seq>:<hash>`).
- **One-Way Privacy Capture Ceilings (`workspace.yaml` `observe`):**
  - `content` — Full redacted prompts, tool results, answers, feedback, and spans.
  - `metadata` — IDs, statuses, codes, counts, timings, and costs only; zero prompts or payloads stored.
  - `none` — Zero telemetry spans, summaries, recordings, or session IDs.
  - Workspaces set a ceiling, tenants may narrow it (`observe.tenantCapture`), and individual requests may narrow it further (`--capture metadata`), **never widen** (`CONTEXT_CAPTURE_WIDENED`). Safety guards, fencing, event logs, refusals, and audit chains operate identically at every capture setting.
