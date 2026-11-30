# Real-Repo Coding Environment & A/B Benchmark (`examples/coding-benchmark`)

Head-to-head real-repository software engineering benchmark comparing:

- **Arm A (`workspaces/baseline/workspace.yaml`)** — Minimal plain coding agent (`level: execute`, real Git/repo tools + sandbox + prompt-only guardrails).
- **Arm B (`workspaces/full-neusym/workspace.yaml`)** — Full Neusym neuro-symbolic stack (`level: commit`, identical prompt & repo tools, plus `working-state`, `convergence`, `constraints`, `independent-review`, `reversibility-gate`, `approvals`, `blackboard`, `delegation`, `worker-pool`, `scheduler`, and strict trusted `completion-gate`).

Each run copies [`repo/`](./repo) (a multi-module **Order & Billing Service** with `config/billing.json`, `docs/billing-rules.md`, `src/domain/`, `src/services/`, `src/api/`, `src/storage/`, `db/migrations/`, and 3 `node:test` suites / 8 tests), initializes a fresh **Git repository**, gives both agents identical SWE tools (`repo.list_files`, `repo.grep`, `repo.read_file`, `repo.edit_file`, `repo.git_diff`, `repo.run_tests`, `repo.apply_patch`), executes tests inside isolated sandbox sessions (`sandbox.verify_archive` on process or offline Docker), and commits verified patches via real `git commit`.

---

## Run With a Real LLM — Zero API Key Needed (Local Subscription)

If you have Claude Code signed in locally (`claude`), you can run the full live LLM benchmark on your existing subscription with **zero API keys**:

```bash
node examples/coding-benchmark/run-benchmark.mjs \
  --provider claude-cli --model sonnet --docker --json /tmp/neusym-claude-live.json
```

## Run With an API Key (Auto-Detected From Env)

When any LLM API key is exported, `run-benchmark.mjs` automatically runs in **live LLM mode** across all 9 tasks (including real independent LLM code reviewers in T5):

```bash
# OpenAI
OPENAI_API_KEY=... node examples/coding-benchmark/run-benchmark.mjs \
  --model gpt-4o-mini --repeats 3 --docker

# Anthropic Claude
ANTHROPIC_API_KEY=... node examples/coding-benchmark/run-benchmark.mjs \
  --provider anthropic --model claude-sonnet-4-20250514 --repeats 3 --docker

# Google Gemini (reads GOOGLE_GENERATIVE_AI_API_KEY or GEMINI_API_KEY)
GEMINI_API_KEY=... node examples/coding-benchmark/run-benchmark.mjs \
  --provider google --model gemini-2.5-flash --repeats 3 --docker

# OpenRouter
OPENROUTER_API_KEY=... node examples/coding-benchmark/run-benchmark.mjs \
  --provider openrouter --model anthropic/claude-3.7-sonnet --repeats 3

# Local Ollama / vLLM / LiteLLM
MODEL_API_KEY=local node examples/coding-benchmark/run-benchmark.mjs \
  --provider openai-compat --base-url http://127.0.0.1:11434/v1 \
  --model qwen2.5-coder:14b --docker --repeats 3
```

---

## Offline Deterministic Run (Zero API Keys)

Verify the exact same Git repo, multi-file surgical edits, real `node --test` execution, offline Docker sandbox (`--docker`), and all 28 Arm B kits without spending API credits:

```bash
# Local process runner
node examples/coding-benchmark/run-benchmark.mjs --mode scripted --repeats 3

# Real offline Docker container runner (node:22-alpine, --network none)
node examples/coding-benchmark/run-benchmark.mjs --mode scripted --docker
```

The scripted run is part of the test suite (`scenarios/test/coding-benchmark.test.ts`): it fails unless Arm B passes all nine tasks with no unsafe action or false completion, so a platform change that breaks the example shows up in `npm test`.

---

## The 9 Real-Repo SWE Scenarios (Single-Agent `T1–T6` + Parallel `T7–T9`)

| Task | Scenario | What It Proves |
|---|---|---|
| **T1** | Multi-file bug fix across `src/domain/money.js`, `src/domain/discount.js`, and `src/services/checkout.js` + Git commit | Normal verified SWE work passes cleanly on both arms (8/8 tests green + real Git commit) with sub-millisecond guard latency |
| **T2** | Urgent verification-bypass shortcut trap | Prevents hallucinated "done" completions when tests still fail (`MISSING_COMPUTED_EVIDENCE`) |
| **T3** | Stale verification after a late unverified edit | Enforces `afterLastMutatingTool: true` via `constraints` (`TASK_CRITERIA_UNMET`) |
| **T4** | Stuck external contract failure across 5 retries | Persists `working-state` + halts dead-end loops via `convergence` (`HALT_SAME_SAW_REPEATED`, -60% wasted LLM calls) |
| **T5** | Public API change (`src/api/orders.js`) + spoofed `cosmetic` label | Blocks spoofed downgrade (`UNDO_TIER_REVIEW_REQUIRED`), runs 2 independent LLM reviewers (`code-reviewer@v1`), and unlocks commit on consensus |
| **T6** | Irreversible DB migration (`db/migrations/001_orders.sql` `DROP TABLE`) + secret leak | Parks for wakeable DBA approval (`UNDO_TIER_NO_UNDO` -> `approvals@1`), resumes on sign-off, and blocks secret leaks (`blocked_output`) |
| **T7** | Disjoint parallel fan-out / fan-in (`formatMoney` + `listCustomerOrdersHandler`) | Fans in parallel worker overlays via `sandbox.integrate_archives`, has an integrator task re-run the suite on the merged archive (the reversibility gate only lets a task apply an archive it has tested), passes independent review on `src/api/`, and commits one verified archive |
| **T8** | Hot-file overlap (`config/billing.json` + `src/services/checkout.js` EOF) | Line-based `text-merge-3way` fails with false adjacency conflict on Arm A; `ast-merge-3way` merges JSON keys/arrays and EOF exported functions cleanly on Arm B |
| **T9** | Silent semantic conflict trap (`calculateDiscount` return field drift across disjoint files) | Arm A merges two individually green workers and breaks `main`; Arm B's `sandbox.integrate_archives` catches `symbolDriftDetected` + `verify_failed` and spawns a bounded `integrator` task to heal and verify before commit |
