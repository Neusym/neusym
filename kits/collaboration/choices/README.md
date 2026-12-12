# @neusym/kit-choices

Choice requests (`choices@1`): asks an actor to pick one of two to eight options, each with an id, a label and an optional description, with the option the asker recommends marked. The asking task parks until the request is answered, its wait passes (the default option is taken, or it expires) or it is cancelled, and gets back only the chosen option id, which a clean caller, such as a later plan step's `when` condition, can act on.

## Manifest Overview

| Field | Value |
|---|---|
| **Kit ID** | `choices` |
| **Package** | `@neusym/kit-choices@0.1.0` |
| **Section** | `collaboration` |
| **Status** | Built |
| **Edition** | Open Source (`Apache-2.0`) |
| **Minimum Level** | `draft` |
| **Provides Ports** | `choices@1` |
| **Requires Ports** | `tasks@1` |
| **Optional Ports** | `tools@1`, `scheduler@1`, `notifier@1`, `scopes@1` |

## Events

- **Publishes:** `choice.requested`, `choice.answered`, `choice.expired`, `signal.resolved`
- **Listens:** `signal.resolved` (its wait timers)

## Owned State & Collections

- **Owns:** `choice`

| Collection | Indexes |
|---|---|
| `choices` | `by_status` (`status`), `by_task` (`taskId`), `by_goal` (`goalId`) |

## Configuration (`configSchema`)

| Option | Type | Default | Required | Description |
|---|---|---|---|---|
| `allowSelfAnswer` | `boolean` | `false` | No | Lets the actor that asked answer its own question. |
| `defaultWaitMs` | `integer` | `0` | No | How long a request waits for an answer when it names no wait (0: no limit). *(min: 0)* |
| `defaultAllowedRoles` | `string[]` | `[]` | No | The roles that may answer a request that names none (empty: any actor but the asker). |
| `answererRolesByActor` | `object` | `{}` | No | The roles each actor holds for answering, by actor id; `scopes@1`, when bound, adds the actor's active scopes. |

## Requests and answers

A request has a question, its options, the recommended option, optionally a default option and a wait (`waitMs`, else `defaultWaitMs`), and optionally the roles allowed to answer (else `defaultAllowedRoles`). It is `pending`, then `answered`, `expired` or `cancelled`, and settles once. Validation refuses (`INVALID_CHOICE_REQUEST`) fewer than two or more than eight options, an option id outside `[A-Za-z0-9._-]` (at most 64, starting with a letter or digit), a repeated id, and a recommended or default option that is not one of the options.

- **Answer** (`answerChoice`, a host member: the server and CLI call it, no kit does): recorded as the answering context's own actor, never one named in the input. The actor that asked cannot answer its own question unless `allowSelfAnswer` is set, and an answer with no actor is refused (`CHOICE_SELF_ANSWER_FORBIDDEN`); a request with allowed roles takes an answer only from an actor holding one (`CHOICE_ROLE_FORBIDDEN`); an option the request does not have is `CHOICE_OPTION_UNKNOWN`; a request no longer pending is `CHOICE_NOT_PENDING`. A note may come with an answer: it is kept as untrusted text and never returned by the tool.
- **The wait**: with `scheduler@1` bound, a timer settles the request when its wait passes: its default option is taken (`answered`, `usedDefault`, no `answeredBy`), or, without one, it expires. Without a scheduler the wait is settled when someone next tries to answer. A late answer never overrides the default.
- **Cancel** (`cancelChoice`): withdraws a pending request.

Each settlement commits a `signal.resolved` of kind `choice` (ref: the request id, outcome `answered`, `expired` or `cancelled`; `byClock` for the wait) in the same commit, so the parked task wakes to a settled request. The kind is not under `external.`, so `POST /signals/resolve` refuses it. `choice.requested`, `choice.answered` and `choice.expired` carry ids and counts only, and with `notifier@1` bound each request sends a `choice_requested` notice with ids only: the question and the options may be an agent's text, read where the answer is given.

## The `choice.request` tool

Registered when `tools@1` is bound (effect `draft`). It opens a request and parks its caller on the request's signal; called again with the same run and call id (as a woken harness or procedure step does), it returns that request instead of asking twice. Settled, it returns a closed summary: `choiceId`, `status`, `optionId`, `usedDefault`, `answeredBy`; never a label, a description or the note. In a replay or simulation it returns `skipped`.

- **Who wrote the question**: a call no model chose (`modelFree`, a procedure step) made from clean context is recorded as `authorKind: "system"`; any other call as `"agent"`, so a screen can mark a question an agent wrote.
- **Trusted code only**: a default option, a wait and the allowed roles are taken only from such a call; any other call naming one of them is refused (`CHOICE_INPUT_FORBIDDEN`), since a default after a short wait would let an agent answer its own question.
- **A caller that cannot wait** (a command-line agent's run tool call, `noWait`) is refused with `TOOL_WAIT_UNSUPPORTED` before anything is asked.

## Workspace Wiring

```yaml
level: draft
kits:
  - "@neusym/kit-choices@0.1.0"
kitConfigs:
  choices:
    defaultWaitMs: 86400000
    answererRolesByActor:
      alice: [lead]
```
