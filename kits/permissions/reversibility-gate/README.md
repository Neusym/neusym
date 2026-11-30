# @neusym/kit-reversibility-gate

Provides `reversibility@1`, deterministically classifying actions into `one_click`, `cleanup`, or `no_undo` tiers and enforcing the corresponding authority and evidence ladder (trusted evidence, trace verification, independent review, and wakeable human approval) with monotonic label escalation. Evidence (`requireTrustedEvidenceTiers`) and traces (`requiredTraceToolsForCleanup`) belong to a task: a call outside any task, or a workspace without `artifacts@1`, has none to show, so a tier that requires them is refused (`UNDO_TIER_EVIDENCE_REQUIRED`, `UNDO_TIER_TRACE_REQUIRED`), as `task.complete` is. For an action that applies archives (`archiveArtifactId`, `archiveArtifactIds`, `artifactIds`), evidence and traces must be about those archives: every archive must be named (`archiveArtifactId` / `archiveArtifactIds`, as `sandbox.verify_archive` reports them) by some passing trusted evidence, and by an ok observation of each required trace tool (in the observation's trusted `evidence`), so verifying one archive never unlocks applying another. An archive the action names whose changed paths cannot be read (missing, no `artifacts@1`, or a tree delta that does not parse) is classified `no_undo` whenever a rule looks at mutated paths (`unreadableArchiveIds` on the evaluation), so an unknown change never falls to a lower tier. When `digital-twin@1` is bound and a call's args carry `twinOperations`, the transition is simulated first and an invalid one is denied (`UNDO_TIER_TWIN_VIOLATION`).

## Manifest Overview

| Field | Value |
|---|---|
| **Kit ID** | `reversibility-gate` |
| **Package** | `@neusym/kit-reversibility-gate@0.1.0` |
| **Section** | `permissions` |
| **Status** | Built |
| **Edition** | Open Source (`Apache-2.0`) |
| **Minimum Level** | `execute` |
| **Provides Ports** | `reversibility@1` |
| **Requires Ports** | `tools@1`, `tasks@1` |
| **Optional Ports** | `artifacts@1`, `review@1`, `approvals@1`, `digital-twin@1` |

## Extension Points

| Point | Kind | Stage | Phase | Optional |
|---|---|---|---|---|
| `action.authorize` | `guard` | `undo-tier-gate` | `policy` | No |
| `task.complete` | `guard` | `undo-tier-gate` | `policy` | Yes |

## Events

- **Publishes:** `reversibility.evaluated`
- **Listens:** —

## Owned State & Collections

- **Owns:** `reversibility_policy`

| Collection | Indexes |
|---|---|
| `reversibility_policies` | `by_name` (`name`), `by_active` (`active`), `by_tenant` (`tenantId`) |

## Configuration (`configSchema`)

| Option | Type | Default | Required | Description |
|---|---|---|---|---|
| `staticPolicies` | `array` | `[]` | No | Optional static reversibility policies merged below tenant-managed policies of the same name. |
| `enforceOnTaskComplete` | `boolean` | `false` | No | When true, task.complete verifies trusted evidence requirements for active reversibility policies. |

## Workspace Wiring

```yaml
level: execute
kits:
  - "@neusym/kit-reversibility-gate@0.1.0"
```
