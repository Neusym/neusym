# @neusym/builder

`neusym-build` builds an environment in the terminal. You describe the job to a builder agent, or toggle kits on a board yourself. Every change is written to the folder's `workspace.yaml` and checked by `neusym plan` right away. The builder agent is itself a Neusym environment, so the kits that govern any other agent govern it too.

## Usage

After compiling the monorepo (`npm run build`):

```bash
node apps/builder/dist/src/main.js ./my-env          # build ./my-env/workspace.yaml
node apps/builder/dist/src/main.js ./my-env --no-agent
```

The builder agent needs a model. It answers in one of two ways:

- **Your Claude plan.** If the `claude` CLI is installed and logged in, the builder uses it by default (`--subscription`). No API key is needed; calls count against your plan's usage limits.
- **An API key.** With `ANTHROPIC_API_KEY` set and no `claude` on `PATH`, or with `--api`, it calls the Anthropic API.

The kit board works with neither.

| Argument | Meaning |
|---|---|
| `<workspace-dir>` | The folder whose workspace file you build (default: the current folder). It is created on the first change. If it already has a `workspace.yaml` or `workspace.json`, that file is edited, and the first write copies it to `<file>.bak`. |
| `--subscription` | Answer through the logged-in `claude` CLI ([`env/subscription`](./env/subscription/workspace.yaml), driver `model-claude-cli`). |
| `--api` | Answer with `ANTHROPIC_API_KEY` ([`env/api`](./env/api/workspace.yaml), driver `model-ai-sdk`). |
| `--env <dir>` | Another builder environment, for example a copy of one of the two with a different model. |
| `--no-agent` | Only the kit board. |

It needs an interactive terminal of at least 60×16. From 100 columns the chat and the board sit side by side; below that, `tab` switches between them.

## The Screen

The left side is the conversation with the builder: your messages, each tool the builder calls with its result, and its answer. The right side is the kit board, grouped by category, with the plan result under it:

```text
┃   REVIEW NEEDS 6 · 10 IN DRAFT                      ┃
┃ ▌ ● worker-pool                     Durable queued… ┃
┃ ─────────────────────────────────────────────────── ┃
┃ worker-pool · runtime · from review                 ┃
┃ provides workers@1 · requires tasks@1, queue@1 · n… ┃
...
│ ◎ Plan                      ✓ plan passes · 10 kits │
│ ✓ Passes: 10 kits on profile test.                  │
│   drivers: store store-memory · bus bus-inproc ·    │
```

On the board, `◆` is a kit the level needs and the draft has, `●` a kit the draft has, `◇` a kit the level needs that is missing, and `○` a kit that is out. `EE` marks Enterprise kits; `draft`, `execute` or `commit` marks a kit that needs that level.

| Where | Key | What it does |
|---|---|---|
| Chat | `enter` | Send the message to the builder. Start it with `?` to only ask: the answer comes from a read-only agent. |
| Chat | `esc` | Stop the builder while it works; otherwise go to the board. |
| Chat | `↑` `↓`, wheel | Scroll the conversation. |
| Board | `↑` `↓` `j` `k`, `←` `→` | Move; jump to the previous or next category. |
| Board | `space`, `enter` | Add or remove the kit. Grants follow: a kit that needs one is granted it by name. |
| Board | `l` `L` | Next or previous level. |
| Board | `f` | Add what the level needs (and `harness` when the draft has no executor), keeping every kit already in. |
| Board | `p` | Plan again, after you edit the file in another program. |
| Anywhere | `tab`, `?` (board), `q` (board), `ctrl+c` | Switch side, list the keys, quit. |

Board changes wait while the builder is working, so the two never write over each other.

## The Builder Agent

The builder runs in its own environment, [`env/subscription`](./env/subscription/workspace.yaml) or [`env/api`](./env/api/workspace.yaml). The two are the same apart from the model binding, and a test keeps them so. Both use the `draft` level with its eleven kits, in-memory state, `claude-opus-5-5`, and a cap of $3 per session (`budget` `defaultLimits`). Through the CLI that figure is the API list price the CLI reports, so it caps usage rather than spending. It has six tools, all registered by this host on the environment's tool gateway:

| Tool | Effect | What it does |
|---|---|---|
| `kits_list` | read | The installed kits, optionally one category: id, lowest level, one-line summary, ports, grants. |
| `kit_describe` | read | One kit in full: the start of its README, ports, guards, settings and defaults. |
| `level_baseline` | read | The fewest kits a level requires, with the reason for each, plus an executor if named. |
| `draft_read` | read | The draft as it is now and its last plan result. |
| `draft_write` | draft | Writes the level, the complete kit list (by id, checked against the installed kits) and optionally the profile; returns the new plan result. |
| `draft_plan` | read | Runs `neusym plan`; succeeds only when the plan passes. |

Each message is one task. A build task carries a completion criterion: it closes only after `draft_plan` passed following the builder's last `draft_write`. The `completion-gate` kit enforces it, and a refused completion goes back to the model with the reason (`maxCompletionRetries: 2`), so "done" means `neusym plan` agrees. A message that starts with `?` runs as a second agent definition with only the read tools and no criterion.

A failed `draft_plan` returns an error, which `injection-guard` treats as untrusted text and marks the run tainted. A tainted run may not write, except through the draft tools a workspace names in `taintedDraftAllowlist`. The builder's environment names `draft_write` there: it takes only structured fields, so tainted text cannot reach the file through it.

The conversation so far and the draft's current state go into each task's prompt. Nothing of a session is kept after you quit, except the workspace file (and its `.bak` copy).

## What It Writes

The builder owns `level`, `profile`, `kits` and `grants`. Every other field (`packs`, `kitConfigs`, `bindingOverrides`, `observe`, ...) is written back as it was read, as JSON, which is valid YAML. A `workspace.json` stays JSON. Comments in a YAML file are not carried over; the `.bak` copy keeps them.

```yaml
# workspace.yaml, written by neusym-build. Check it with: neusym plan <this folder>
level: review
profile: test

kits:
  # runtime
  - "@neusym/kit-harness@0.1.0"
  - "@neusym/kit-worker-pool@0.1.0"
  # tasks
  - "@neusym/kit-tasks@0.1.0"
  # safety
  - "@neusym/kit-budget@0.1.0"
  - "@neusym/kit-injection-guard@0.1.0"
  - "@neusym/kit-secrets@0.1.0"
  - "@neusym/kit-tenancy@0.1.0"
  # tools
  - "@neusym/kit-tool-gateway@0.1.0"
  # knowledge
  - "@neusym/kit-retrieval@0.1.0"
  - "@neusym/kit-search-keyword@0.1.0"

grants:
  systemStore: [tenancy]
  contextIssuer: [worker-pool]
```

The kit catalog lists the kits installed where the workspace resolves packages (its `node_modules` folders, then the repository root in a checkout). Planning and booting still load each kit by package name. A level's baseline is computed from the level policy in `@neusym/contract-levels` and the installed kit manifests; `neusym plan` stays the judge.

## Exports & Boundaries

- License: `Apache-2.0`
- Exports the catalog, draft, plan, session, tools, agent, state and view modules for hosts that want the pieces (`loadKitCatalog`, `levelBaseline`, `DraftSession`, `builderTools`, `BuilderAgent`, `view`, `update`, ...).
- Imports `@neusym/cli` (planning and booting), `@neusym/tui` (the screen, widgets and key parser), `@neusym/loader`, `@neusym/sdk`, its declared contracts, and `node:fs`, `node:path`, `node:url` (`scripts/boundaries/rules.json`, layer `apps/builder`). It imports no kit or driver.
- Tests: the catalog and level baselines against the documented level kit sets, the draft file round trip, the builder agent with a scripted model (a refused plan fixed through a tainted run, completion refused until `draft_plan` passes, a read-only question), the views at several sizes, the keys, and the whole app through a fake terminal.
