# Quickstart & First Governed Run

This tutorial takes you from zero to planning, digest-locking, running, observing, and embedding a governed Neusym workspace in under 10 minutes — completely offline using deterministic scripted turns, and then with a real LLM.

## Prerequisites

- **Node.js `>= 22.14.0`** (uses built-in `node:sqlite`, `node:test`, and native ESM)
- Optional: **Docker** (for hardened offline `--network none` sandbox execution in `local` profile or the coding benchmark)

```bash
node -v   # Confirm v22.14.0 or newer
```

---

## 1. Install, Verify & Build

From the repository root:

```bash
npm install         # Links all workspace packages
npm run check       # Static verification: manifests, schemas, boundaries, determinism, licensing, docs sync
npm run build       # Compiles TypeScript project references (tsc -b)
```

> **Tip:** To run the full verification suite including all unit, isolation, contract, and acceptance tests, run `npm run verify`.

---

## 2. Plan & Digest-Lock a Workspace

Neusym never scans folders at runtime. Instead, `neusym plan` resolves every kit, driver, contract, pack, and declarative domain asset declared in `workspace.yaml` / `workspace.json` and verifies all composition rules (`Z1–Z14`) before executing a single line of agent code.

```bash
node apps/cli/dist/src/index.js plan examples/demo-product
```

Expected JSON output shows the resolved profile, authority level, kits, drivers, and guard authorities:

```json
{
  "profile": "test",
  "level": "review",
  "kits": [
    "intake", "tasks", "harness", "tool-gateway", "secrets", "budget",
    "tenancy", "injection-guard", "observability", "diagnostics",
    "evals", "worker-pool", "scheduler"
  ],
  "drivers": {
    "store": "store-memory",
    "bus": "bus-inproc",
    "vault": "vault-env",
    "queue": "queue-memory",
    "model": "model-scripted",
    "telemetry": "telemetry-memory"
  },
  "authorities": {}
}
```

Next, generate a cryptographic lockfile (`neusym.lock.json`) covering **every file** of every loaded package and declarative domain asset:

```bash
node apps/cli/dist/src/index.js lock examples/demo-product --write
```

When `NEUSYM_PACKAGE_LOCK` points to this file, `@neusym/loader` refuses to import any modified, unlisted, or symlinked package (`PACKAGE_DIGEST_MISMATCH` / `PACKAGE_SYMLINK_FORBIDDEN`).

---

## 3. Run Your First Governed Task (Offline)

`examples/demo-product` runs at authority level `review` (read-only: zero external writes are possible by kernel construction). Run it with deterministic scripted model turns:

```bash
cat <<'EOF' > /tmp/neusym-turns.json
[
  {
    "toolCalls": [
      { "id": "call-1", "toolName": "demo_inspect", "args": { "itemId": "item-1" } }
    ]
  },
  {
    "text": "item-1 is healthy."
  }
]
EOF

NEUSYM_PACKAGE_LOCK=examples/demo-product/neusym.lock.json \
  node apps/cli/dist/src/index.js run examples/demo-product \
  "Inspect item-1" \
  --model-turns /tmp/neusym-turns.json
```

Neusym prints:
1. The **session ID** and final verified answer (`item-1 is healthy.`)
2. The complete **span tree** (`intake.admit` → `task.run` → `agent.step` → `model.call` / `tool.call` → guard evaluations)
3. The **diagnostics summary** (status, step count, tokens, tool outcomes, refusals)

### Try Symbolic Output Verification (`status-report`)

The `examples/demo-product/status-report` workspace adds a custom kit that checks the model's final answer against the trusted `demo_inspect` observation:

```bash
demo=examples/demo-product/status-report

# Passes: model answer matches trusted tool evidence
node apps/cli/dist/src/index.js run "$demo" "Inspect item-1" --model-turns "$demo/turns/matching.json"

# Blocked (exit code 1, STATUS_CONTRADICTED): model tries to lie about tool output
node apps/cli/dist/src/index.js run "$demo" "Inspect item-1" --model-turns "$demo/turns/contradicting.json"
```

---

## 4. Try a Durable Workspace & the Learning Loop (`local` Profile)

The `test` profile stores state in memory. To persist tasks, traces, ratings, and replay evaluations across CLI invocations, switch a workspace to `profile: local` (backed by `node:sqlite` with `WAL` + `synchronous = FULL`):

```yaml
# my-workspace/workspace.yaml
level: review
profile: local

kits:
  - "@neusym/kit-intake@0.1.0"
  - "@neusym/kit-tasks@0.1.0"
  - "@neusym/kit-harness@0.1.0"
  - "@neusym/kit-tool-gateway@0.1.0"
  - "@neusym/kit-secrets@0.1.0"
  - "@neusym/kit-budget@0.1.0"
  - "@neusym/kit-tenancy@0.1.0"
  - "@neusym/kit-injection-guard@0.1.0"
  - "@neusym/kit-observability@0.1.0"
  - "@neusym/kit-diagnostics@0.1.0"
  - "@neusym/kit-evals@0.1.0"
  - "@neusym/kit-worker-pool@0.1.0"

grants:
  systemStore: [tenancy]
  contextIssuer: [worker-pool]

bindingOverrides:
  model:
    driver: "@neusym/driver-model-openai-compat"
    config:
      baseUrl: "https://api.openai.com/v1"
      defaultModel: "gpt-4o-mini"
    secrets:
      apiKey: "vault:MODEL_API_KEY"
```

Now run a live task, inspect its event timeline, rate it, and turn it into a deterministic replay eval:

```bash
export MODEL_API_KEY="sk-..."

neusym run ./my-workspace "Summarize current system health"
neusym runs ./my-workspace
neusym events ./my-workspace --run <runId>
neusym report ./my-workspace --by refusal

# Rate a bad run and capture it into a replay suite
neusym feedback ./my-workspace <runId> down --correction "Must include exact item status"
neusym eval capture ./my-workspace --suite core --run <runId> --expect-includes "healthy"
neusym eval run ./my-workspace core --repeats 3
```

---

## 5. Run the Real-Repo Coding A/B Benchmark (100% Apache-2.0)

`examples/coding-benchmark` compares a minimal plain agent (Arm A) against a full Neusym neuro-symbolic stack (Arm B: `working-state`, `convergence`, `constraints`, `independent-review`, `reversibility-gate`, `approvals`, `completion-gate`) across 9 real Git repository tasks (6 single-agent + 3 parallel fan-out/merge tasks):

```bash
# Deterministic offline verification (zero API keys)
node examples/coding-benchmark/run-benchmark.mjs --mode scripted --repeats 3

# With real offline Docker container execution (--network none)
node examples/coding-benchmark/run-benchmark.mjs --mode scripted --docker

# With a real OpenAI / Anthropic / Gemini / Ollama LLM
OPENAI_API_KEY=... node examples/coding-benchmark/run-benchmark.mjs --model gpt-4o-mini --docker
```

---

## 6. Embed Neusym Programmatically in TypeScript

External applications consume Neusym as standard ESM npm packages without touching core code:

```ts
import { openWorkspace, executeCommand } from '@neusym/cli';
import { TASKS_PORT, type TasksPort } from '@neusym/contract-tasks';
import { DIAGNOSTICS_PORT, type DiagnosticsPort } from '@neusym/contract-diagnostics';

const session = await openWorkspace('./my-workspace', {
  tenantId: 'acme-corp',
  packageLockPath: './my-workspace/neusym.lock.json',
});

try {
  const ctx = session.newContext({ actorId: 'service-ops', sessionId: 'sess-001' });
  const tasks = session.kernel.requirePort<TasksPort>(TASKS_PORT);

  const task = await tasks.createTask(ctx, {
    prompt: 'Inspect item-1 and verify freshness',
  });
  const outcome = await tasks.runTask(ctx, task.id);
  await session.flushEvents();

  const diagnostics = session.kernel.requirePort<DiagnosticsPort>(DIAGNOSTICS_PORT);
  const summary = await diagnostics.getRunSummary(ctx, outcome.runId);
  console.log({ status: outcome.status, answer: outcome.output, summary });
} finally {
  await session.close();
}
```

### Start the Multi-Tenant HTTP/SSE Control Plane

```bash
export LOCAL_API_TOKEN="dev-secret-token"
export NEUSYM_OPERATOR_TOKEN="dev-secret-token"
node apps/server/dist/src/index.js ./my-workspace --port 8787 --watch

# Query health and waiting operator queue
curl -s http://127.0.0.1:8787/health
curl -s -H "Authorization: Bearer dev-secret-token" http://127.0.0.1:8787/waiting
```

---

## Next Steps

- Understand how the kernel isolates kits and evaluates guards in **[Modular Neuro-Symbolic Architecture](../concepts/architecture.md)**.
- Learn how to safely progress from read-only `review` to production `commit` in **[Graduated Authority, Safety & Trust](../concepts/authority-and-safety.md)**.
- Package your own domain logic with zero core changes in **[Domain Packs, MCP Servers & Custom Connectors](../guides/domain-packs-and-connectors.md)**.
