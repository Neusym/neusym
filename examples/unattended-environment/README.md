# examples/unattended-environment

A reference environment that runs with no person involved: three workspaces on one store, work that comes in through a queue, agents named by name, a review, an approval the configuration decides, and notices kept in files. The agents are scripted (no model, no network).

```bash
npm run build
node examples/unattended-environment/run.mjs          # --keep leaves the state folder for a look
```

```text
environment unattended-notes: 3 member(s) · ok
  control  server  level=draft  kits=13
  agents  worker  level=draft  kits=12  roles=writer,reviewer
  tools  worker  level=commit  kits=17  roles=check,review,apply
ok    neusym env plan: the members share one store and serve every role once
ok    admission started the work (adm_…)
ok    the work finished: finished/completed
ok    the plan completed: write=completed check=completed review=completed apply=completed
ok    the write step ran the agent named writer: writer@v1
ok    the review was approved by the agent named checker: checker@v1
ok    the publish was approved by the rule, not a person: rule:publish-admitted-notes
ok    the note was published once
ok    the rule's decision is a kept notice (2 notice file(s))
unattended environment: done, with no person involved
```

CI runs the same command (`scenarios/test/unattended-environment-example.test.ts`).

## The workspaces

| Folder | Level | What it does |
|---|---|---|
| `control/` | `draft` | Plans (`planner`) and queues work (`admission`: one at a time, from the sources `person` and `agent`). |
| `agents/` | `draft` | Runs the agents `writer` and `checker` (`harness` on the scripted model), seeded as agent definitions; its worker pool serves the roles `writer` and `reviewer`. |
| `tools/` | `commit` | Runs model-free steps (`procedure-executor`): a check, a review request, and the publish. `independent-review` sends each review to one reviewer, the agent named `checker`, retries a reviewer that gives no verdict and rejects when a verdict never comes. `approvals` has one decision rule: a publish for a goal admitted to the group `notes` is approved without a person, at most ten a day. |

All three bind the `local` profile with one shared state folder (`../.state`: the SQLite store, which also holds the queue, the blobs and the kept notices). `environment.json` names the three as one environment, so `neusym env plan environment.json` checks them and `neusym env up|status|down environment.json` runs them as processes (the run script opens them in one process instead, and registers the two tools the steps call: `notes.check` and `notes.publish`).

## The story

1. `run.mjs` submits one piece of work to `admission` in `control`: a goal and a plan of four steps, `write` (worker role `writer`, agent `writer`), `check`, `review` (must be approved) and `apply`.
2. There is room, so admission starts it, for the submitting actor, with the goal labelled `admission-group: notes`.
3. The worker pools only run what is queued for their roles. `agents` runs the write step with the active version of `writer`; `tools` runs the check, then the review request, whose reviewer task `agents` runs with `checker`.
4. The publish is a commit, so it needs an approval. The rule `publish-admitted-notes` approves it as `rule:publish-admitted-notes`, the task resumes, and the note is published once.
5. The plan completes, admission frees the place, and the notice of the rule's decision is in `.state/notices`.

See [Run an Environment Unattended](../../docs/guides/run-unattended.md) for each setting in the order an operator turns them on.
