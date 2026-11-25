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
| **Optional Ports** | `runner@1`, `secrets@1`, `tools@1` |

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

## Workspace Wiring

```yaml
level: review
kits:
  - "@nsym/kit-skills@0.1.0"
```
