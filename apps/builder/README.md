# @neusym/builder

`neusym-build` builds an environment repository in the terminal. You describe the job to a builder agent, or toggle kits on a board yourself. The builder writes the workspace file, a domain pack, a README and a package.json, and `neusym plan` checks the folder after every change. `/try` runs a question in the environment you are building. The builder agent is itself a Neusym environment, so the kits that govern any other agent govern it too.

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

## What It Builds

The folder becomes an environment repository that someone can clone, install and run:

```text
my-env/
├── workspace.yaml              level, profile, kits, grants, kit settings, the model binding
├── packs/<id>/pack.yaml        the domain pack
│   └── domain/ontology.yaml        terms of the domain and their aliases       (read by ontology)
│       domain/skills/*.md          playbooks: steps, with trigger words         (read by skills)
│       domain/agents/default.md    the instructions of the environment's agent  (seeded for harness)
│       domain/trials/basics.yaml   trial cases: a prompt and words to expect    (kept by evals)
├── README.md                   what it is for, how it is built, kit by kit, how to run it, what is left
├── package.json                its @neusym dependencies, at the versions it was planned with; plan, run and lock scripts
└── .gitignore                  plus `git init` when the folder is in no repository
```

Every change, yours or the builder's, rewrites these files and plans the folder at once. The builder owns `level`, `profile`, `packs`, `kits`, `grants`, `kitConfigs` and `bindingOverrides` in the workspace file; other fields are kept as they were. It rewrites the README and `package.json` only while they carry its first line, so a file you take over (by deleting that line) is never replaced. The first write over a workspace file it did not write copies it to `<file>.bak`. A run from the builder, for a read-only support bot:

```text
▸ level_baseline  review: 7 kits
▸ draft_write     review · 10 kits · plan ✓ 10 kits
✕ pack_write      not written: 10 problems
▸ pack_write      product-support · 7 terms · 3 playbooks · 4 trials · plan ✗ 1 error
▸ draft_write     review · 13 kits · plan ✓ 13 kits
▸ model_bind      claude-opus-5-5 through the claude CLI · plan ✓ 13 kits
▸ readme_write    README · 6 to-dos · plan ✓ 13 kits
▸ draft_plan      plan ✓ 13 kits
```

What these tools cannot make (a connector to your systems, documents loaded through the `ingestion` port, secrets) ends up in the README's to-do list, which the Plan panel shows too.

## The Screen

The left side is the conversation: your messages, each tool the builder calls with its result, its answers, and what `/try` runs. The right side has three tabs over the plan result:

| Tab | Shows |
|---|---|
| `1` Kits | Every installed kit by category. `◆` the level needs it and the draft has it, `●` the draft has it, `◇` the level needs it and it is missing, `○` out; `EE` marks Enterprise kits, `draft`, `execute` or `commit` the level a kit needs, `⚙` a kit with settings. |
| `2` Files | The environment's files (`●` written in this session) and a preview of the selected one. |
| `3` Settings | The selected kit's settings: type, default, the value set in the draft, and what each does. |

The Plan panel shows the plan result, the drivers the profile picks, the model, the pack, the grants and the to-do list. The title bar shows what the builder's own session has used of its cap.

`/try <question>` runs the question in the environment being built, the way `neusym run <folder> <question>` does: with its own profile, model and pack. The answer and the run's trace (context items, model calls, guards, refused tool calls) appear in the chat. `/try` alone uses the first trial case. It runs only once the plan passes, and it works with the builder agent off.

| Where | Key | What it does |
|---|---|---|
| Chat | `enter` | Send the message to the builder. Start it with `?` to only ask (a read-only agent answers), or with `/try` to run the environment. |
| Chat | `esc` | Stop the builder while it works; otherwise go to the board. |
| Chat | `↑` `↓`, wheel | Scroll the conversation. |
| Board | `1` `2` `3` | Kits, Files, Settings. |
| Board | `↑` `↓` `j` `k` | Move between kits (Kits, Settings) or files (Files). |
| Board | `←` `→`, `pgup` `pgdn` | Jump between categories (Kits); scroll the preview (Files). |
| Board | `space`, `enter` | Add or remove the kit. Grants follow: a kit that needs one is granted it by name. |
| Board | `l` `L`, `f`, `p` | Next or previous level; add what the level needs (and `harness` when there is no executor); plan again. |
| Anywhere | `tab`, `?` (board), `q` (board), `ctrl+c` | Switch side, list the keys, quit. |

Board changes wait while the builder is working, so the two never write over each other.

## The Builder Agent

The builder runs in its own environment, [`env/subscription`](./env/subscription/workspace.yaml) or [`env/api`](./env/api/workspace.yaml). The two are the same apart from the model binding, and a test keeps them so. Both use the `draft` level with its eleven kits, in-memory state, `claude-opus-5-5`, and a cap of $3 per session (`budget` `defaultLimits`). Through the CLI that figure is the API list price the CLI reports, so it caps usage rather than spending. Its ten tools are registered by this host on the environment's tool gateway:

| Tool | Effect | What it does |
|---|---|---|
| `kits_list` | read | The installed kits, optionally one category: id, lowest level, one-line summary, ports, grants. |
| `kit_describe` | read | One kit in full: the start of its README, ports, guards, every setting with its default, and the draft's current settings. |
| `level_baseline` | read | The fewest kits a level requires, with the reason for each, plus an executor if named. |
| `draft_read` | read | The environment as it is: workspace fields, pack, README notes, files, the last plan. |
| `draft_plan` | read | Runs `neusym plan`; succeeds only when the plan passes. |
| `draft_write` | draft | The level, the complete kit list (ids checked against the installed kits) and optionally the profile. |
| `kit_configure` | draft | One kit's settings; names are checked against the kit's settings, values by the plan. |
| `model_bind` | draft | What answers for the environment's agent: `subscription` (the claude CLI), `anthropic-api`, `openai-compatible` or `scripted`, and optionally the profile. |
| `pack_write` | draft | The whole domain pack in fixed shapes (terms, playbooks, agent instructions, trial cases); says which kits read it. |
| `readme_write` | draft | Title, purpose, a reason per kit, and the to-do list. |

Each write tool returns the plan for the result. Each message is one task. A build task carries a completion criterion: it closes only after `draft_plan` passed following the builder's last write. The `completion-gate` kit enforces it, and a refused completion goes back to the model with the reason (`maxCompletionRetries: 2`), so "done" means `neusym plan` agrees. A message that starts with `?` runs as a second agent definition with only the read tools and no criterion.

A failed `draft_plan` returns an error, which `injection-guard` treats as untrusted text and marks the run tainted. A tainted run may not write, except through the draft tools a workspace names in `taintedDraftAllowlist`. The builder's environment names its five write tools there: they take only structured fields, so tainted text cannot reach a file as anything but checked data.

The conversation so far and the environment's current state go into each task's prompt. Nothing of a builder session is kept after you quit; everything it made is in the folder.

The kit catalog lists the kits installed where the workspace resolves packages: its `node_modules` folders, then those the builder's own package resolves from (in a checkout, the repository's; installed, the builder's dependencies and the `node_modules` folders above it). A kit is any package, in any scope, whose `kit.json` the loader resolves by the package's name, so a third-party kit shows beside the `@neusym` ones. Its section comes from its package.json `repository.directory` (`kits/<section>/<id>`, else `other`) and its edition from `license` (an SPDX expression is open source; a license file reference, `UNLICENSED` or none is marked `EE`). Planning and booting still load each kit by package name. A level's baseline is computed from the level policy in `@neusym/contract-levels` and the installed kit manifests; `neusym plan` stays the judge.

## Exports & Boundaries

- License: `Apache-2.0`
- Exports the catalog, draft, pack, repo, plan, session, tools, agent, try, state and view modules for hosts that want the pieces (`loadKitCatalog`, `levelBaseline`, `DraftSession`, `builderTools`, `BuilderAgent`, `tryInEnvironment`, `view`, `update`, ...).
- Declares what its own environments boot, so an installed builder can open them: the eleven kits and six drivers of `env/api` and `env/subscription` as peer dependencies (npm installs them beside the builder; the builder never imports them, the loader finds them by name from `env/`), and `@neusym/profiles` for their `test` profile. A test computes both environments' boot set and checks the list.
- Imports `@neusym/cli` (planning, booting, `run`), `@neusym/lib-tui-primitives` (the screen, widgets, key parser and terminal; not `@neusym/tui`, so the builder does not install `@neusym/server`), `@neusym/loader`, `@neusym/sdk`, its declared contracts, and `node:fs`, `node:path`, `node:url`, `node:child_process` (only for `git init`) (`scripts/boundaries/rules.json`, layer `apps/builder`). It imports no kit or driver.
- Tests: the catalog and level baselines against the documented level kit sets, the YAML writer and the workspace, pack and README round trips (a planned repository with a pack, a model binding and settings), the builder agent with a scripted model (a refused plan fixed through a tainted run, completion refused until `draft_plan` passes, a read-only question), the views and tabs at several sizes, the keys, and the whole app through a fake terminal.
