# @neusym/kit-rules

Versioned declarative rule-table kit (`rules@1`) evaluating deny-precedence admission, action authorization, and completion rules with runtime version management and rollback.

## Manifest Overview

| Field | Value |
|---|---|
| **Kit ID** | `rules` |
| **Package** | `@neusym/kit-rules@0.1.0` |
| **Section** | `reasoning` |
| **Status** | Built |
| **Edition** | Open Source (`Apache-2.0`) |
| **Minimum Level** | `review` |
| **Provides Ports** | `rules@1` |
| **Requires Ports** | — |
| **Optional Ports** | `approvals@1`, `releases@1`, `tasks@1` |
| **Capabilities** | `versioned-rules` |

## Extension Points

| Point | Kind | Stage | Phase | Optional |
|---|---|---|---|---|
| `trigger.admit` | `guard` | `admission-rules` | `policy` | Yes |
| `action.authorize` | `guard` | `action-rules` | `policy` | No |
| `task.complete` | `guard` | `completion-rules` | `policy` | No |
| `context.build` | `collect` | `rule-table-canary` | `skills` | Yes |

## Events

- **Publishes:** `rules.changed`
- **Listens:** —

## Owned State & Collections

- **Owns:** `rule_table`

| Collection | Indexes |
|---|---|
| `rule_tables` | `by_domain` (`domain`), `by_tenant` (`tenantId`), `by_name` (`name`), `by_kind` (`kind`) |

## Configuration (`configSchema`)

| Option | Type | Default | Required | Description |
|---|---|---|---|---|
| `tables` | `object[]` | `[]` | No | — |

### Which tables apply

Workspace-configured `tables` always apply and cannot be replaced at runtime. Stored tables (`registerRuleTable` + `setActiveRuleTable`) replace each other by name: the active version, replaced by a live trial target or a shadow override of the same name. A stored table that shares a configured table's name is evaluated beside it, never instead of it, and deny takes precedence over `require_approval` across all of them.

### Condition keys per point

Every point checks `actorId`, `actorIn`, `goalId` and the combinators `all`, `any`, `not`. Beyond those, `trigger.admit` checks `source`, `promptIncludes`, `promptExcludes`; `action.authorize` checks `toolName`, `effect` and the `arg*` keys; `task.complete` checks `outputIncludes`, `outputMissing`, `minEvidenceIds`. A rule (configured or registered) whose condition, at any depth, names a key its point never checks is refused (`INVALID_RULE_TABLE` on `registerRuleTable`, a boot error for `tables`), since that key would be ignored and the rule would match more, or under `not` less, than it says.

### Live trial pinning

When `tasks@1` is bound and a live task carries `evalTrial.target` of kind `rule_table` (set by `evals.startTrialRun`), that exact version is used for the same logical name for that task only, in any workspace sharing the store; active pointers never change. A missing version fails closed with `TRIAL_TARGET_NOT_FOUND` (not retried). Shadow replays keep using their per-trace overrides.

### Shadow overrides

`setShadowRuleTableOverride` binds a candidate table version for one trace, read only in shadow mode, beside the candidates of other tables bound for that trace, so an eval bundle replays all of them. The binding is kept in `rule_tables` (`__shadow__:<traceId>`), so the guards of a replay task that a worker on another process runs under the same trace enforce it too (guard Phase 1 reads it). A second version of a table already bound for the trace fails with `SHADOW_OVERRIDE_CONFLICT`, and an unknown version with `TRIAL_TARGET_NOT_FOUND`; `undefined` clears every binding of the trace. Bindings that a stopped run never cleared are swept a day after their last write.

### Canary rollouts

When `releases@1` is bound, a live task that a rule-table canary's current stage takes (`resolveCanaryTargetsForTask`) is judged by the candidate version in place of the active one, at every rule point. A guard cannot record anything (Phase 1 is read-only), so the `rule-table-canary` collector asks once more as the task's run builds its context, where the release manager can record that the task runs the candidate; only such tasks count as the canary's samples. The collector adds no context items. A task that never builds a context (one a procedure runs) is judged by the candidate but is not counted.

## Workspace Wiring

```yaml
level: review
kits:
  - "@neusym/kit-rules@0.1.0"
```
