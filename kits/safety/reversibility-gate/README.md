# @neusym/kit-reversibility-gate

Provides `reversibility@1`, deterministically classifying actions into `one_click`, `cleanup`, or `no_undo` tiers and enforcing the corresponding authority and evidence ladder (trusted evidence, trace verification, independent review, and wakeable human approval) with monotonic label escalation. Evidence (`requireTrustedEvidenceTiers`) and traces (`requiredTraceToolsForCleanup`) belong to a task: a call outside any task, or a workspace without `artifacts@1`, has none to show, so a tier that requires them is refused (`UNDO_TIER_EVIDENCE_REQUIRED`, `UNDO_TIER_TRACE_REQUIRED`), as `task.complete` is. For an action that applies archives (`archiveArtifactId`, `archiveArtifactIds`, `artifactIds`), evidence and traces must be about those archives: every archive must be named (`archiveArtifactId` / `archiveArtifactIds`, as `sandbox.verify_archive` reports them) by some passing trusted evidence, and by an ok observation of each required trace tool (in the observation's trusted `evidence`), so verifying one archive never unlocks applying another. A policy with `evidenceScope: "archive"` reads them instead from the evidence artifacts the call names (`evidenceArtifactId`, `evidenceArtifactIds`), whichever task saved them, so work verified in one task (or workspace) can be applied by another: a named artifact counts only when it is a trusted JSON `evidence` artifact that names each archive the call applies (the call must apply one) and was produced by the right tool (`metadata.producedByTool`, stamped by `procedure-executor`): for evidence, one of the policy's `evidenceTools` (required then) with `passed: true`; for a trace, the required tool. `task.complete` is checked against task-scoped policies only. A policy with `appliesToTools` (exact tool names, or `prefix.*`) governs only calls to those tools: for any other call, and for `task.complete`, it is as if it were not there (its rules, defaults, labels, evidence and traces), so a requirement meant for applying a change does not fall on the status checks and reverts around it. An archive the action names whose changed paths cannot be read (missing, no `artifacts@1`, or a tree delta that does not parse) is classified `no_undo` whenever a rule looks at mutated paths (`unreadableArchiveIds` on the evaluation), so an unknown change never falls to a lower tier. When `digital-twin@1` is bound and a call's args carry `twinOperations`, the transition is simulated first and an invalid one is denied (`UNDO_TIER_TWIN_VIOLATION`). Operator `staticPolicies` are a floor: tenant policies add to them and never weaken them. A `cleanup` action needs an approved independent review; when no `review@1` provider is bound it needs explicit human approval instead (`UNDO_TIER_REVIEW_REQUIRED`, wakeable like `no_undo`), unless `requireReviewOnCleanupWhenUnbound` is `false`.

## Manifest Overview

| Field | Value |
|---|---|
| **Kit ID** | `reversibility-gate` |
| **Package** | `@neusym/kit-reversibility-gate@0.1.0` |
| **Section** | `safety` |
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
| `staticPolicies` | `array` | `[]` | No | Operator reversibility policies: a floor tenants cannot lower. A tenant policy of the same name never removes or replaces one; when active it applies as well, and the strictest tier of all active policies wins. |
| `enforceOnTaskComplete` | `boolean` | `false` | No | When true, task.complete verifies trusted evidence requirements for active reversibility policies. |
| `requireReviewOnCleanupWhenUnbound` | `boolean` | `true` | No | When no review@1 provider is bound, a cleanup-tier action requires explicit human approval instead of passing without an independent review. Set false only where another control reviews cleanup actions. |

## Tools

- **`reversibility.evaluate`** (`read`, trusted): `{ toolName, args? }` returns `{ effectiveTier, baseTier, governed, matchedRuleIds, policyNames }`, the tier the gate would give that call, computed by `evaluateAction` with the policies that govern that tool (the call's archives, paths and labels count as they do in the guard). `governed` is `false` for a read or a call no active policy applies to, which the gate does not hold. It echoes nothing the caller sent. A plan step runs it (through `procedure-executor`) and a later step's `when` condition reads `effectiveTier` to choose a branch. A step skipped by `when` also skips every step that depends on it, so a branch that leaves out a review needs its own copy of the steps after the review, not a dependency on the skipped one. Registered when `tools@1` is bound.

## Workspace Wiring

```yaml
level: execute
kits:
  - "@neusym/kit-reversibility-gate@0.1.0"
```
