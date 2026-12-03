# @neusym/kit-skills

Versioned operational playbook and isolated script kit (`skills@1`) supporting portable `SKILL.md` frontmatter packages, trigger matching, `context.build` playbook injection, and fail-closed sandboxed skill execution.

## Manifest Overview

| Field | Value |
|---|---|
| **Kit ID** | `skills` |
| **Package** | `@neusym/kit-skills@0.1.0` |
| **Section** | `knowledge` |
| **Status** | Built |
| **Edition** | Open Source (`Apache-2.0`) |
| **Minimum Level** | `review` |
| **Provides Ports** | `skills@1` |
| **Requires Ports** | — |
| **Optional Ports** | `runner@1`, `redactor@1`, `tasks@1`, `tools@1` |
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

### Skill tools

With `runner@1` and `tools@1` bound, the kit registers its tools once at start (tools are platform-wide): `skill.<id>` (`draft`, input `{ input? }`) for each config package with a script, and `skills.run` (`draft`, input `{ skill, input? }`) for every other skill, registered versions included. Both run the script of the version the caller's context sees (shadow override, live trial target, active version, else the config package), passing `input` as `SKILL_INPUT`; a version without a script fails with `SKILL_HAS_NO_SCRIPT` instead of running an older script, and an unknown name fails with `SKILL_NOT_FOUND`. Output is returned `untrusted`, redacted by `redactor@1`, with the `version` that ran. Being `draft` tools, they run only in live work: in shadow or simulation mode `tool-gateway` refuses them (`SHADOW_SIDE_EFFECT_BLOCKED`) unless a stage answers the call, as an eval replay does from its recording. A playbook item names a tool only for a version with a script and only one this kit registered: `toolName: skill.<id>`, else `toolName: skills.run` with `toolArgs: { skill: <id> }`.

### Live trial pinning

When `tasks@1` is bound and a live task carries `evalTrial.target` of kind `skill` (set by `evals.startTrialRun`), that exact version is used for the same logical name for that task only, in any workspace sharing the store; active pointers never change. A missing version fails closed with `TRIAL_TARGET_NOT_FOUND` (not retried). Shadow replays keep using their per-trace overrides.

### Shadow overrides

`setShadowSkillOverride` binds a candidate version for one trace, read only in shadow mode, beside the candidates of other skills bound for that trace, so an eval bundle replays all of them. The binding is kept in `skill_packages` (`__shadow__:<traceId>`), so a replay task that a worker on another process runs under the same trace sees it too. A second version of a skill already bound for the trace fails with `SHADOW_OVERRIDE_CONFLICT`, and an unknown version with `TRIAL_TARGET_NOT_FOUND`; `undefined` clears every binding of the trace. Bindings that a stopped run never cleared are swept a day after their last write.

## Workspace Wiring

```yaml
level: review
kits:
  - "@neusym/kit-skills@0.1.0"
```
