# @neusym/kit-constraints

Provides `constraints@1`: versioned, scope-matched deterministic constraint sets (`never`, `always`, `required_check`, `split_rule`) capped at 240 single-line characters per rule, with `context.build` injection and shadow/trial isolation.

## Manifest Overview

| Field | Value |
|---|---|
| **Kit ID** | `constraints` |
| **Package** | `@neusym/kit-constraints@0.1.0` |
| **Section** | `reasoning` |
| **Status** | Built |
| **Edition** | Open Source (`Apache-2.0`) |
| **Minimum Level** | `review` |
| **Provides Ports** | `constraints@1` |
| **Requires Ports** | — |
| **Optional Ports** | `tasks@1` |

## Scope

An entry's `scopeMatch` narrows it to tasks of some `workerRoles` and/or tasks whose lease paths start with some
`pathPrefixes`; an entry without one applies to every task. The contract also names `workKinds`, `toolNames` and
`goalTags`, but nothing supplies those when constraints are resolved, so registration refuses them
(`INVALID_CONSTRAINT_SET`) rather than store a rule that would never apply.

## Activation

Each set name has at most one active version per tenant. `setActiveConstraintSet` switches it to a version;
`deactivateConstraintSet(ctx, name)` switches it off, so none of its entries apply, and returns the removed pointer
(`undefined`, with no event, when nothing was active). Both publish `constraints.changed`. Versions are never deleted,
so a deactivated set can be activated again. A `staticSets` entry from kit config is not tenant state: it applies
whenever no tenant version of its name is active, and is removed by changing the config.

## Shadow Overrides

`setShadowConstraintSetOverride` binds a candidate version for one trace, read only in shadow mode, beside the
candidates of other sets bound for that trace, so an eval bundle replays all of them. The binding is kept in
`constraint_sets` (`__shadow__:<traceId>`), so a replay task that a worker on another process runs under the same
trace is held to it too. A second version of a set already bound for the trace fails with `SHADOW_OVERRIDE_CONFLICT`,
and an unknown version with `TRIAL_TARGET_NOT_FOUND`; `undefined` clears every binding of the trace. Bindings that a
stopped run never cleared are swept a day after their last write.

## Extension Points

| Point | Kind | Stage | Phase | Optional |
|---|---|---|---|---|
| `context.build` | `collect` | `active-constraints` | `skills` | Yes |

## Events

- **Publishes:** `constraints.changed`
- **Listens:** —

## Owned State & Collections

- **Owns:** `constraint_set`

| Collection | Indexes |
|---|---|
| `constraint_sets` | `by_name` (`name`), `by_kind` (`kind`) |

## Configuration (`configSchema`)

| Option | Type | Default | Required | Description |
|---|---|---|---|---|
| `staticSets` | `array` | `[]` | No | Optional static constraint sets merged below tenant-activated versions of the same name. |

## Workspace Wiring

```yaml
level: review
kits:
  - "@neusym/kit-constraints@0.1.0"
```
