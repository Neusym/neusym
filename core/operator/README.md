# @neusym/operator

Operator services that both hosts, `@neusym/cli` and `@neusym/server`, run over a booted kernel. Each one lives here once, so the two hosts cannot drift apart. Before this package, retention pruning in the CLI had stopped pruning the activity feed that the server's route pruned.

| Module | What it does |
|---|---|
| `admission.ts` | `admitOrCreateTask`: the one way a host creates a task from a request. Through `intake@1` when it is bound (producer check, `trigger.admit` guards, deduplication by request id, context stamping), through `tasks@1` otherwise. A field intake cannot carry yet (`scopeId`, `acceptanceCriteria`) is refused while intake is bound, never dropped or created around intake. |
| `seeds.ts` | Applies a workspace's declarative `domain.seeds` (agent definitions, defect definitions, policy rules, versioned skills, rule tables, model routes and constraint sets, reversibility policies, budget scopes, standing seals, grants, actor scopes) idempotently to a tenant, and checks at plan time that their ports are loaded. |
| `onboarding.ts` | `onboardTenant`: brings a tenant the kernel did not migrate at boot (an OIDC tenant on its first request) up to date before its first work: `kernel.migrateTenant`, then the workspace's domain seeds. Once per kernel and tenant (calls at the same time share the run; a failed run is tried again), so a host can call it before every request. |
| `producers.ts` | `createTrustedProducerTokens`: the tokens a host holds for its own intake sources (the CLI's `cli`, a server's one per tenant and actor) and their registrations: once per intake instance (again after a reload), awaited, concurrent asks coalesced, a failed one tried again, at most `maxSources` sources kept. |
| `release-gate.ts` | `assertReleaseGateAllowsDirectActivation`: before a host switches a version live directly (an agent definition, skill, rule table, model route or constraint set), refuses with `RELEASE_GATE_REQUIRED` while `releases@1` is loaded, so the version goes live only by promoting a release. |
| `retention.ts` | `pruneRetention`: prunes a tenant's tasks (and their activity feed), feedback, eval recordings and events older than a cutoff. Explicitly named targets must all be supported before anything is pruned. |
| `waiting.ts` | `collectWaitingSnapshot`: a tenant's pending approvals, unresolved operations and failed event deliveries. |
| `worker-sweep.ts` | `runWorkerSweepTick`: one tick of a host's worker loop. Delivers pending events, fires due timers, sweeps each tenant's `UNKNOWN` operations and stalled saga compensations (one tenant's failure reported, the others still swept), runs queued tasks and deferred kit jobs (`workers@1`, `jobOutcomes`), and prunes closed queue jobs when due. `WorkerSweepState` keeps what a loop carries between ticks: its tenants, a periodic store scan for tenants nothing else names (after a restart), and the prune schedule, all timed on a clock the host injects. |

The package does no I/O of its own. It reads files and the network only through the kernel's ports. Each host parses its own input (flags or a JSON body) and renders its own output.
