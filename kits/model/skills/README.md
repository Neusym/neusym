# @nsym/kit-skills

Versioned operational playbook and isolated script kit (`skills@1`) supporting portable `SKILL.md` frontmatter packages, trigger matching, `context.build` playbook injection, and fail-closed sandboxed skill execution.

## Manifest Overview

| Field | Value |
|---|---|
| **Kit ID** | `skills` |
| **Package** | `@nsym/kit-skills@0.1.0` |
| **Section** | `model` |
| **Status** | Built |
| **Edition** | Open Source (`Apache-2.0`) |
| **Minimum Level** | `review` |
| **Provides Ports** | `skills@1` |
| **Requires Ports** | — |
| **Optional Ports** | `runner@1`, `secrets@1`, `tasks@1`, `tools@1` |
| **Capabilities** | `versioned-skills` |

## Extension Points

| Point | Kind | Stage | Phase | Optional |
|---|---|---|---|---|
| `context.build` | `collect` | `skill-playbook` | `skills` | Yes |

## Owned State & Collections

- **Owns:** `skill_package`

| Collection | Indexes |
|---|---|
| `skill_packages` | `by_work_kind` (`workKind`), `by_name` (`name`), `by_kind` (`kind`) |

## Configuration (`configSchema`)

| Option | Type | Default | Required | Description |
|---|---|---|---|---|
| `allowScriptsWithoutRunner` | `boolean` | `false` | No | — |
| `packages` | `object[]` | `[]` | No | — |
| `markdownPackages` | `string[]` | `[]` | No | Portable SKILL.md documents (YAML frontmatter + Markdown playbook body) parsed and validated at boot. |

### Live trial pinning

When `tasks@1` is bound and a live task carries `evalTrial.target` of kind `skill` (set by `evals.startTrialRun`), that exact version is used for the same logical name for that task only, in any workspace sharing the store; active pointers never change. A missing version fails closed with `TRIAL_TARGET_NOT_FOUND` (not retried). Shadow replays keep using their per-trace overrides.

## Workspace Wiring

```yaml
level: review
kits:
  - "@nsym/kit-skills@0.1.0"
```
