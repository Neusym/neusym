# Run an Environment Unattended

This guide turns on, in order, what an environment needs to run with no person watching: work that waits for room, agents that follow promotions, reviews that do not stall, approvals your config decides, notices that are kept, and several workspaces run as one. Read it when your environment works with a person at the keyboard and you want it to keep working without one. Every step is optional; each removes one reason the environment would stop and wait.

A complete, runnable example of everything below is in [examples/unattended-environment](../../examples/unattended-environment/README.md): `node examples/unattended-environment/run.mjs` takes one piece of work from submission to publication with no person involved.

## 1. Split the environment into workspaces

A workspace has one executor, so model-free checks, agents and actions that write are usually separate workspace folders on one store. Describe the set in an environment file and let `neusym env plan` check it:

```bash
neusym env plan ./environment.json
```

It plans each member and checks that they share one store, bus and queue, run at most one server, serve each worker role once, serve every reviewer role, seed nothing twice with different content, give every member that runs agents a `releases@1` provider when canaries are used, and serve eval trials at `draft` or below. `neusym env up|status|down` then runs each member as its own process ([Deployment](../operations/deployment-and-api.md#several-workspaces-as-one-environment)).

## 2. Keep seeds and the store in step

Seeds only add at start: a changed seed file changes nothing in a store that already holds the entry. Before you rely on a change, compare and apply it on purpose:

```bash
neusym seeds status ./environment.json --fail-on-drift
neusym seeds apply ./agents --only agent-def:writer --as ops-1 --reason "new instructions"
```

`neusym work` and the server print one line at start when seeds differ ([Domain Packs](./domain-packs-and-connectors.md)).

## 3. Name agents by name

Give plan steps, triggers and reviewers an agent name (`agentDefName`, `reviewerAgentDefNames`) instead of an exact version. Each run uses the name's active version, or a canary's candidate, when it starts, so a promoted version reaches the next task without renaming the agent ([Knowledge and Learning](../concepts/knowledge-and-learning.md#which-version-a-task-runs)).

## 4. Keep reviews from stalling

A reviewer whose run gives no verdict (an empty reply, a provider limit) is not a disagreement. In `independent-review`, `reviewerRetries` (default 1) gives it a replacement task, and `onMissingVerdict: reject` rejects the work when a verdict never comes, so the plan's retry gets the findings instead of waiting for a person. `saveFindings: always` keeps the notes reviewers attach to an approval for a later step ([Authority and Safety](../concepts/authority-and-safety.md)).

## 5. Let CLI agents finish cleanly

In `cli-executor`, `replyFollowUps` (default 2) asks an agent again, in the same session, when its final reply does not fit the task's output schema. On the ACP driver, `limitSignals.replyNotices` recognises a provider limit an agent reports as a short reply, and holds back only that task until the reset ([Coordination and Events](../concepts/coordination-and-events.md#how-work-runs)).

## 6. Decide named approvals by rule

List the approvals your environment may decide itself in `approvals` `decisionRules`: by tool, by the labels of the request's goal, after an approved review of the same call, and at most so many a day. A rule approves as `rule:<id>`, on the record, never rejects, and stops while the kill switch is on; everything else still waits for a person. So does a call another check sent to a person, such as one that cannot be undone, unless the rule lists that check's code in `escalations`:

```yaml
kitConfigs:
  approvals:
    decisionRules:
      - id: publish-admitted-notes
        toolNames: [notes.publish]
        goalLabels: { admission-group: notes }
        maxPerDay: 10
```

`neusym waiting` lists what rules approved in the last day, and `neusym audit decisions` every decision and who made it ([Authority and Safety](../concepts/authority-and-safety.md#approval-rules)).

## 7. Queue work with capacity

Load `admission` (grant it `contextIssuer`) and submit work instead of starting it: it waits for room and starts by priority, then age, and the end of each piece of work starts the next. Work from agents can be held for a release or limited per day and by depth ([Coordination and Events](../concepts/coordination-and-events.md#how-work-starts)).

## 8. Keep notices

Bind a notifier whose inbox outlives the process, `notifier-file` (the `local` profile's default), so alerts, escalations and rule decisions wait for you: `neusym notices list|ack` and `GET /notices` ([Deployment](../operations/deployment-and-api.md#notices)).
