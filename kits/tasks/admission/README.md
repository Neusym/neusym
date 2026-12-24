# @neusym/kit-admission

A queue of work with capacity (`admission@1`). Each piece of work is submitted once, under a key in a group, by a source; it waits while the queue or its group is full, while its source has used its starts for the day, or until an operator releases it (a held source), and starts, by priority and then age, when there is room: a goal and its plan, or one task. The end of the work it started (the plan completed, failed or was cancelled; the task finished) gives the place back and starts the next, with no command in between.

## Manifest Overview

| Field | Value |
|---|---|
| **Kit ID** | `admission` |
| **Package** | `@neusym/kit-admission@0.1.0` |
| **Section** | `tasks` |
| **Status** | Built |
| **Edition** | Open Source (`Apache-2.0`) |
| **Minimum Level** | `draft` |
| **Provides Ports** | `admission@1` |
| **Requires Ports** | `tasks@1`, `goals@1`, `planner@1` |
| **Optional Ports** | `tools@1`, `scheduler@1`, `budget@1` |
| **Requests** | `contextIssuer` (the workspace must grant it: `grants: { contextIssuer: [admission] }`) |

## Events

- **Publishes:** `admission.waiting`, `admission.started`, `admission.refused`, `admission.finished` (ids, names and codes only; never a title or description)
- **Listens:** `plan.completed`, `plan.step_failed`, `plan.budget_exhausted`, `goal.status_changed`, `task.changed`, `signal.resolved`, `kill_switch.changed`

## Owned State & Collections

- **Owns:** `admission`

| Collection | Indexes |
|---|---|
| `admissions` | `by_status` (`status`), `by_goal` (`goalId`), `by_task` (`taskId`), `by_tenant` (`tenantId`) |
| `admission_places` | — |

## Configuration (`configSchema`)

| Option | Type | Default | Required | Description |
|---|---|---|---|---|
| `maxActive` | `integer` | `3` | No | The most admitted work started and not yet ended at once, across every group and every process on the store. *(min: 1)* |
| `groups` | `object` | `{}` | No | The groups work is submitted to, by name (a key is unique within its group), each with an optional `maxActive` of its own. `*` stands for every group not listed. Work for a group not here is refused (`ADMISSION_UNKNOWN_GROUP`). |
| `sources` | `object` | `{}` | No | Who may submit, by name: `startsPerDay` (the most of its work that starts per UTC day; the rest waits for the next day), `maxDepth` (the deepest parent chain its work may have; deeper is refused with `ADMISSION_TOO_DEEP`), `hold` (its work waits until an operator releases it). `*` stands for every source not listed. Work from a source not here is refused (`ADMISSION_UNKNOWN_SOURCE`). |
| `keepsPlaceWhenPaused` | `boolean` | `false` | No | Whether started work whose plan or goal is paused keeps its place. By default paused work gives its place back and ends as `paused` (or `failed`, when a failed step paused it). |

## Submitting work

`submit(ctx, { key, group, source, parentId?, priority?, title?, description?, start })` records the work once and starts it when there is room. It returns the record: `started`, `waiting`, or `refused` with a closed code (`ADMISSION_DUPLICATE_KEY` for a key already in the group, `ADMISSION_UNKNOWN_GROUP`, `ADMISSION_UNKNOWN_SOURCE`, `ADMISSION_UNKNOWN_PARENT`, `ADMISSION_TOO_DEEP`); a malformed submission throws `INVALID_ADMISSION`. A refused submission is announced and not stored. `priority` is 0 to 100 (default 50); same priority, oldest first. `parentId` names the admitted work this follows from, and its depth is the parent's plus one.

`start` says what to create: `{ kind: "plan", goal, plan }` (a goal, labelled `admission-group` and `admission-source`, and its plan) or `{ kind: "task", task }`. The work is created for the actor that submitted it, under ids fixed by the admission id (`<id>-goal`, `<id>-task`), so a host that stopped between taking a place and creating the work is followed by one that creates it once: the next pass after a minute, which with `scheduler@1` a timer runs. A start that meets a conflict or a lost connection keeps its place and is tried again the same way for ten minutes; one its kits refuse (an invalid plan) ends at once as `start_failed`. `title` and `description` are the proposer's words, and untrusted: they are stored and shown (`--json`), and the started work gets them as an untrusted `admission.request` context item (on every step task of a plan), never in a prompt, a goal title or an argument.

## Capacity

Every change of who holds a place (a start, an end, a cancel) is one commit against the tenant's places document, so hosts that share a store never hold more than `maxActive` places between them, nor more than a group's own limit, nor more starts of a source in a day than it has. A queue pass runs when work is submitted, released or cancelled, and when admitted work ends (its plan's or goal's events, its task's end); it gives back the places of work that ended (also work that ended while no host listened) and starts what waits. With `scheduler@1`, a timer moves the queue on at the next UTC midnight when a source's daily starts held work back. A restart loses nothing: the queue is in the store.

A queue of any length runs to its end. Each submission keeps its place in its event chain (`chainAnchorId`), and its work starts one hop below that place, not below the end of the work before it, so waiting never brings it nearer to the kernel's `maxEventDepth`. Work that submits more work does go deeper each time, so agents that keep starting each other still stop there. Only a queue run in a worker isolate, which has no `eventChains`, keeps the ordinary depth.

Decision: paused work gives its place back by default, because stopped work that waits for a person would otherwise block everything behind it; resuming such a plan later is a person's act outside the queue.

With `budget@1`, nothing starts while the kill switch is on: waiting work stays waiting. A plan the switch paused (`PLAN_BUDGET_BLOCKED` with room left in its goal's budget) keeps its place, because the planner resumes it by itself when the switch goes off; the queue moves on then too. A plan whose goal has spent its budget gives its place back like other paused work.

## Releasing and cancelling

`releaseAdmission` (a held source's waiting work starts when there is room) and `cancelAdmission` (waiting work leaves the queue; started work has its plan cancelled, or its task halted, also when it was still being created, and its place is free) are host members: `neusym admission release|cancel <dir> <id> --as <actor>`, `POST /admission/:id/release|cancel` (operator). They record who acted. When the work could not be stopped, `cancelAdmission` throws why; the record stays cancelled, and cancelling it again tries to stop the work again. `neusym admission list <dir>` and `GET /admission` list the queue.

## The `admission.submit` tool

With `tools@1`, `admission.submit` submits work from a procedure step. It is taken only from a call no model chose, made from clean context (`ADMISSION_INPUT_FORBIDDEN` otherwise): an agent proposes work in its structured output, and a trusted step submits it. Its result is closed: the admission id, its status, a code when refused, and the started goal, plan or task id.

## Workspace Wiring

```yaml
level: draft
kits:
  - "@neusym/kit-admission@0.1.0"
grants:
  contextIssuer: [admission]
kitConfigs:
  admission:
    maxActive: 3
    groups: { app: { maxActive: 2 } }
    sources:
      person: {}
      agent: { startsPerDay: 5, maxDepth: 2 }
      outside: { hold: true }
```
