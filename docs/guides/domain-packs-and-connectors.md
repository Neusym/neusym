# Domain Packs and Connectors

A domain pack gives the agent a world to work in: the terms of one domain, its rules and playbooks, the tools that reach its systems, and trial suites that check the work. This page shows how to write a pack, connect tools (your own TypeScript connector or an MCP server) and lock the result. It starts where [Build an Environment](./build-an-environment.md) ends.

> In a checkout of this repository, `neusym` is `node apps/cli/dist/src/index.js` (run `npm run build` first). In your own project it is `npx neusym`, once `@neusym/cli` is installed; the packages are not on npm yet, and `npm run pack:oss` writes installable tarballs.

## Why Packs Live Outside This Repository

The runtime and the kits name no domain; a CI check, `scripts/ci/domain-free.mjs`, fails the build when product or domain words appear in their source. So each domain lives in its own repository: a `workspace.yaml`, one or more packs, and the `@neusym/*` packages it uses. No change to Neusym itself is needed.

An environment is a world, the rules for working in it, and checks that say whether the work was done ([What an Environment Is](../../README.md#what-an-environment-is)). `workspace.yaml` holds the rules. A pack holds the rest, and each part is read by one kit:

| What the pack adds | Pack key | Read by |
|---|---|---|
| Terms and their synonyms, added to the agent's context as a glossary | `ontologyFiles` | `ontology` |
| Business rules that deny an action or ask a person first | `ruleFiles` | `rules` |
| Playbooks, added to the context when a task mentions their trigger words (always, if they list none) | `skillFiles` | `skills` |
| Events that start tasks | `triggerFiles` | `intake` |
| Event routes | `eventRouteFiles` | `event-router` (Enterprise) |
| Tools that reach your systems | `connectors` | `tool-gateway` |
| Starting records: agent definitions, spending caps, grants, trial suites | `seeds` | the kit that owns each record |

A pack never names a kit. It lists the ports it needs (`needsPorts`); a port is a named interface such as `tools@1`, and any kit that provides it will do. When the workspace lacks the kit that reads a pack file, plan says so: `Declarative domain.ontology is configured, but this workspace does not load kit "ontology".`

## Write a Pack

A small bookkeeping pack lives in `packs/ledger/` next to `workspace.yaml`. Its manifest:

```yaml
# packs/ledger/pack.yaml
id: ledger
version: 0.1.0
minLevel: review                  # plan refuses a workspace below this level
needsPorts: [tools@1, executor@1] # ports, never kit names
connectors:
  ledger: ./connectors/connector-ledger/dist/src/index.js
line: [read, report]

domain:
  ontologyFiles: [./domain/ontology.yaml]
  ruleFiles: [./domain/rules.yaml]
  skillFiles: [./domain/skills/month-end.md]
  seeds:
    agentDefFiles: [./domain/agents/default.md]
    budgetScopeFiles: [./domain/budgets.yaml]
    trialSuiteFiles: [./domain/trials/basics.yaml]
```

`line` is a label for people; the runtime does not read it. `pack.json` works the same way. Domain file paths are relative to the pack folder and must stay inside it. Domain files are YAML or JSON; playbooks and agent definitions can be Markdown with a YAML header. Each `...Files` key has an inline twin (`rules`, `agentDefs`), and `workspace.yaml` may hold a `domain` section of its own. [schemas/pack.schema.json](../../schemas/pack.schema.json) lists every key.

`ontology.yaml` lists terms (`canonical: Account`, `aliases: [GL account]`). The rule and the playbook:

```yaml
# domain/rules.yaml
id: ledger-controls
domain: bookkeeping
rules:
  - id: no-payroll-reads
    point: action.authorize       # checked before every tool call
    decision: deny                # or require_approval
    code: PAYROLL_OFF_LIMITS
    reason: Payroll accounts are not part of this job.
    when:
      toolName: ledger.get_balance
      argIn:
        accountId: [payroll]
```

```markdown
---
id: month-end
workKind: bookkeeping
title: Month-end balance check
triggers: [month-end, balance]
---
1. Read each account with `ledger.get_balance`. Never guess a number.
2. Report balances in dollars, not cents.
```

The workspace loads the pack and the kits that read it:

```yaml
# workspace.yaml
level: review
profile: test

packs:
  - ./packs/ledger/pack.yaml      # or an npm package: "@acme/ledger-pack@0.1.0"

kits:
  # ...the seven starter kits from Build an Environment, then:
  - "@neusym/kit-ontology@0.1.0"   # reads the pack's terms
  - "@neusym/kit-rules@0.1.0"      # reads the pack's rules
  - "@neusym/kit-skills@0.1.0"     # reads the pack's playbooks
  - "@neusym/kit-evals@0.1.0"      # keeps the pack's trial suites

grants:
  systemStore: [tenancy]
```

Plan it, then run a scripted turn that asks for the payroll balance:

```bash
echo '[{"toolCalls":[{"id":"c1","toolName":"ledger.get_balance","args":{"accountId":"payroll"}}]},
 {"text":"I could not read the payroll account."}]' > turns.json
neusym plan ./my-env
neusym run ./my-env "What is the balance of the payroll account?" --model-turns turns.json
```

```text
task.run task_…  completed  29ms
├─ context context.build  1→3 items  4ms
├─ step 0  tool_calls  13ms
│  ├─ guard harness.step  allow  1ms
│  ├─ model.call  scripted-v1  140 tok  $0.0005  tool_calls  3ms
│  ├─ ✗ tool.call ledger.get_balance  denied  PAYROLL_OFF_LIMITS  by rules:action-rules  4ms
```

The context grew from one item to three: the glossary and the playbook (the prompt says "balance"). The rule stopped the call before the connector ran. Plan also checks the pack's needs: `Pack "ledger" requires port "grants@1", which has no provider in this workspace.` To share a pack, publish it as an npm package that exports `./pack.yaml` (or `.json`, `.yml`) and list it in `packs` by name and version.

## Seeds: Records a Pack Starts With

Seeds are records the pack writes into the environment's store at boot, for each tenant (the CLI's `--tenant`; the server's seed tenants). A seed never overwrites what is there (except a credential ref, below): an agent definition someone promoted stays active, a spending cap keeps what was spent, a revoked grant stays revoked. Five kinds cover most packs:

| Seed | File key | What it is | Needs the kit |
|---|---|---|---|
| Agent definition | `agentDefFiles` | In Markdown, a header with `name` and optionally `model`, `effort` (`low`, `medium`, `high`, `xhigh` or `max`: how hard every run of it thinks), `maxSteps`, `temperature` and `toolAllowlist` (the only tools it may call); the body is the instructions. The one named `default` runs every task that asks for no other. | `harness` |
| Budget scope | `budgetScopeFiles` | A spending cap: `scopeId` plus limits such as `maxCostUsd: 5` or `maxSteps: 200`. Use a goal's id, and every task for that goal draws from it. | `budget` |
| Grant | `grantFiles` | An `id`, `tools` and `effects` (`read`, `draft` or `execute`), optionally `maxUses`. Never `commit`: that comes only from a person's approval. | `action-gate` (level `execute`) |
| Credential ref | `credentialRefFiles` | An `id`, a `target` and the `vaultKey` a lease for that target reads, optionally `ttlSeconds` and `dynamic`. It names where the secret is kept, never the secret; one target per ref. Unlike the others, it is written again at every boot, so a changed `vaultKey` takes effect. | `secrets` |
| Trial suite | `trialSuiteFiles` | Tasks with a check each (next section). | `evals` |

If the needed kit is missing, plan refuses: `Declarative domain.seeds.trialSuites requires port "evals@1", which has no provider.` Names and ids must be unique across all packs. The schema lists the other seed kinds, such as versioned skills, rule tables and model routes for the learning loop. What grants and approvals allow is in [Authority and Safety](../concepts/authority-and-safety.md).

## When a Seed File Changes

Because a seed never overwrites, editing a seed file changes nothing in a store that already holds the entry. A test that starts from an empty store passes, while the live store keeps the old entry. `neusym seeds status` shows the gap. It opens the environment without seeding it, so it writes nothing:

```
$ neusym seeds status ./my-env
seeds · tenant default · 2 differ from the store
  changed   agent-def:writer      the store differs in effort (active: writer@v1)
  changed   budget-scope:nightly  the store differs in maxSteps
warning: workspace:./seeds/writer.md: agent definition "writer" has a key no agent definition has, ignored: efort
To make an entry match its declaration: neusym seeds apply <dir> --only <kind>:<id> --as <actorId> --reason <text>
```

Each line names the entry as `<kind>:<id>` and how it stands: `changed` (same id or name, other content; the fields are named, never their values), `inactive` (the declared version is stored, but another one is active, for example one a release promoted), `revoked` (a grant, seal, scope or policy rule someone revoked) or `absent` (not stored yet; the next start adds it). The warning is for a header key that no agent definition has: a misspelt key is otherwise dropped without a word. `--json` prints the same as data, and `--fail-on-drift` exits 1 when an entry differs, so a deploy can stop on it. The server and `neusym work` print one line at start when entries differ.

To make chosen entries match their files, name them, say who you are and why:

```
$ neusym seeds apply ./my-env --only budget-scope:nightly --only agent-def:writer --as ops-1 --reason "the files were fixed"
applied    budget-scope:nightly  limits set; what the scope has spent is kept
pending    agent-def:writer      release rel:writer:v2 holds writer@v2, but its gate did not let it go live: Release "rel:writer:v2" must pass an eval suite gate before promotion. Evaluate it (neusym releases evaluate <dir> rel:writer:v2 --suite <suite>), then apply again or promote it (neusym releases promote).
recorded as operator.acted (event 4)
```

Only the named entries change, and each kind changes the way it can:

| Kind | What `apply` does |
|---|---|
| `agent-def`, `skill`, `rule-table`, `model-route`, `constraint-set` | The declared version goes live. With the `release-manager` kit (Enterprise) loaded, that is a release candidate and its promotion, so the eval gate and rollback apply; until the gate passes, the entry is `pending`. Without it, the name's active version is switched. |
| `policy-rule`, `reversibility-policy`, `defect-definition`, `standing-seal` | Replaced under the same id or name. |
| `budget-scope` | Its limits are set; what it has spent stays. |
| `grant`, `actor-scope` | Added if absent. One that differs is refused: declare it under a new id and revoke the old one. |

A revoked entry is never brought back: `apply` reports it and leaves it revoked. An entry the store already holds is left alone, so running `apply` twice changes nothing the second time. Every apply that writes is recorded as an `operator.acted` event, with the operator as its actor, the entries' ids and outcomes, and the reason; the audit ledger keeps it. `apply` exits 1 when an entry was refused or is pending. It is a command for the operator on the host: no tool and no server route can run it. Credential refs and trial cases are not compared: refs are written again at every start, and a stored case is never rewritten (give a changed case a new name).

## Trial Suites as Files

A trial suite is a list of tasks, each with a check. It is how a pack says what "done right" means:

```yaml
# domain/trials/basics.yaml
suite: basics
description: Starting cases for the ledger pack
cases:
  - name: cash-balance                 # the case's key in its suite
    input:
      prompt: What is the balance of the cash account?
    check:
      expect:
        outputIncludes: ["$1,250.00"]
```

`input` needs a `prompt`, and may add `contextItems`, `procedureInput`, `outputSchema` or a `workerRole`. `check` needs at least one of:

- `expect`: tests the result: `status` (default `completed`), `outputIncludes`, `outputExcludes`, `maxSteps`, or an answer scorer.
- `evidence`: `path` and `equals` pairs read from trusted JSON evidence the task saved. Needs the `artifacts` kit (level `draft`).
- `verify`: a second task that checks the attempt on its own. The common case applies the attempt's changes to a fresh copy of the world and runs one allowlisted command there:

```yaml
    check:
      verify:
        procedureInput:
          workspace: ledger-small       # a named world on the runner driver
          command: check-totals         # listed in the sandbox kit's allowedVerifyCommands
          expectBaseFail: true          # the check must fail on the untouched world
          archiveArtifactId: { $fromTrial: artifactId, contentType: application/vnd.neusym.tree-delta+json }
      evidence:
        - path: passed
          equals: true
```

The verify task runs under the `evals` kit's `verifyRole` (default `verifier`); map that role to `sandbox.verify_archive` in `procedure-executor`'s `tools`, and turn on `enableArchiveVerify` in the `sandbox` kit.

Seeding keeps stored cases stable, so results stay comparable:

- A case is created once per `name` and never rewritten; to change one, give it a new name. A locked suite takes no new cases, and `heldOut: true` counts only when the suite is first created.
- One pack owns a suite. The same suite in two packs is refused, and so is a name already used by a replay suite (`EVAL_SUITE_NOT_TRIAL`).
- Cases hold prompts and expected text, so they are refused when `observe.capture` is narrower than `content` (the default).

`neusym eval list ./my-env` shows the seeded suite; `neusym eval trial-start ./my-env basics --max-cost 1` starts a run. Each attempt is a task with the worker role `eval`, so the `tasks` kit must allow that role (`allowedCreateRoles`) and a worker must serve it. [Knowledge and Learning](../concepts/knowledge-and-learning.md) covers trial runs and scoring.

## Write a Connector

A connector turns your system's API into tools. It is not a kit: the loader imports it and hands its tools to `tool-gateway`, so every call passes the same checks as any other tool (the payroll denial above was one). It is a `manifest.json` and an ES module; all six manifest keys are required ([schemas/connector.schema.json](../../schemas/connector.schema.json)):

```json
{
  "id": "connector-ledger", "version": "0.1.0",
  "requires": ["tools@1"], "optional": [], "network": false,
  "configSchema": {
    "type": "object", "additionalProperties": false,
    "properties": { "maxAgeMs": { "type": "integer", "minimum": 1000, "default": 60000 } }
  }
}
```

`network` tells reviewers whether the connector calls out; nothing enforces it today. The module default-exports a `ConnectorDefinition` from `@neusym/sdk`, whose `manifest` must match the file:

```ts
// connectors/connector-ledger/src/index.ts
import type { ToolDefinition } from '@neusym/contract-tools';
import { validateConfig, type ConnectorDefinition, type ConnectorManifest } from '@neusym/sdk';
import manifestJson from '../manifest.json' with { type: 'json' };

const MANIFEST = manifestJson as ConnectorManifest;
const BALANCES: Record<string, number> = { cash: 125_000, payroll: 980_000 };

const ledgerConnector: ConnectorDefinition<ToolDefinition> = {
  manifest: MANIFEST,
  create(config) {
    const checked = validateConfig(MANIFEST.configSchema, config, MANIFEST.id);
    if (!checked.ok) throw new Error(`Invalid connector config: ${checked.errors.join('; ')}`);
    const getBalance: ToolDefinition = {
      name: 'ledger.get_balance',
      description: 'Reads the balance of one ledger account, in cents.',
      effect: 'read',
      inputSchema: {
        type: 'object', required: ['accountId'], properties: { accountId: { type: 'string', minLength: 1 } },
      },
      dataContract: { maxAgeMs: checked.value.maxAgeMs as number, requiredFields: ['accountId', 'balanceCents'] },
      execute(args, { ctx }) {
        const accountId = String(args.accountId);
        const data = { accountId, balanceCents: BALANCES[accountId] ?? 0 };
        return { data, fetchedAtMs: ctx.nowMs(), untrusted: false };
      },
    };
    return [getBalance];
  },
};

export default ledgerConnector;
```

`create` gets the settings after the loader checked them against `configSchema` and filled in defaults, and returns the tools:

- `effect` (`read`, `draft`, `execute`, `commit`) decides which levels may run the tool and which checks apply.
- The gateway checks the agent's arguments against `inputSchema` before `execute` runs.
- `dataContract`: a result older than `maxAgeMs` is held back (`STALE_CONNECTOR_PAYLOAD`), and so is one missing a `requiredFields` entry. `evidenceFields` names fields a later check may use as evidence.
- `untrusted: false` says the data comes from a system you trust. Leave it out and the result counts as untrusted text, which `injection-guard` keeps away from writes.
- To refuse a call for its arguments, throw `toolRefusal(code, message)` from `@neusym/contract-tools`. The agent reads the message, corrects the call and goes on. Any other error counts as untrusted text, since it may quote the system behind the tool, and the run's writes are blocked from then on. So put only your own words and the call's own arguments in a refusal.

In `pack.yaml`, point `connectors` at the built module, not the folder; the loader finds `manifest.json` in that file's folder or a parent inside the pack. A published connector is named by package name instead and exports `.` and `./manifest.json`, like `examples/demo-product/connectors/connector-demo`. The key on the left (`ledger`) is only a label; the id comes from the manifest.

A connector that needs to read platform records, such as the content of an artifact a step produced, lists the port in `requires` or `optional`. `create` then gets `runtime.ports`, with a read-only view of each listed port that a kit provides: `runtime.ports['artifacts@1'].getArtifactContent(ctx, id)`. A view has only the methods the port's contract lists as `readMembers`, so a connector cannot write through it. Pass the `ctx` your tool was given; a view refuses any context the kernel did not issue, and one changed to another tenant. Driver ports such as `vault@1` are never handed over: a connector reaches a credential only through its tool's `credentialTarget`.

To change a connector's settings for one environment, use `connectorConfigs` in `workspace.yaml`, keyed by connector id. Plan checks the values: `Invalid config for connector "connector-ledger": connectorConfigs.connector-ledger.maxAgeMs: value 500 is less than minimum 1000.`

## Connect an MCP Server

The `mcp-bridge` kit turns tools of an MCP server into Neusym tools, one by one, each with a pinned schema. It needs the `draft` level or higher and an `mcp-transport@1` driver: `driver-mcp-transport-stdio` starts the server as a local process, `driver-mcp-transport-http` talks Streamable HTTP. No profile binds a real transport, so you add the binding. This goes in `workspace.yaml`, not the pack, since it binds a driver and configures a kit. Add `"@neusym/kit-mcp-bridge@0.1.0"` to the kits of a `draft` environment, then:

```yaml
bindingOverrides:
  mcp-transport:
    driver: "@neusym/driver-mcp-transport-stdio"
    config:
      servers:
        rates:
          command: node
          args: [./mcp/rates-server.mjs]

kitConfigs:
  mcp-bridge:
    tools:
      - server: rates                 # a key under servers
        remoteName: get_rate          # the tool's name on the MCP server
        name: rates.get_rate          # the name the agent sees
        effect: read
        inputSchema:                  # what the gateway checks the agent's arguments against
          type: object
          required: [from, to]
          properties: { from: { type: string }, to: { type: string } }
        schemaSha256: fa76ea16e7b446f5118d5c3fc61a39fb3cd365bab5da1b3407ccaafa88e5bef2
```

The stdio driver starts the server in the folder you run Neusym from (or in `cwd`, read from that folder), not in the workspace folder, so relative paths in `args` resolve there; run from the workspace folder or use absolute paths. The server process gets only a few safe variables (`PATH`, `HOME`, `LANG` and the like), plus the names in `envAllowlist`, the values in `staticEnv`, and secrets through `secretEnv`.

For a remote server, use `"@neusym/driver-mcp-transport-http"` and give each server an `https://` `url` (`allowInsecureHttp: true` is for local testing). For a bearer token, set `authSecret: ratesToken` on the server and `secrets: { ratesToken: "env:RATES_MCP_TOKEN" }` (or `vault:KEY`) on the binding. Each driver's `driver.json` under `drivers/mcp-transport/` lists its options.

### Pin Each Tool's Schema

`schemaSha256` is the SHA-256 of the input schema the server advertises for that tool, with keys sorted. Before every call, `mcp-bridge` lists the server's tools and hashes the schema again. If the tool is gone or its schema changed, the call is refused before it is sent (`MCP_SCHEMA_DRIFT`) and an `mcp.schema_drift` event is published, so a changed tool stops working until someone reviews it and updates the pin. `schemaPinCacheMs` reuses a check for a while; the default `0` checks every call. Review the server's schema, then hash it with the helper from `@neusym/contract-mcp-transport`:

```bash
node --input-type=module -e "import { computeMcpSchemaSha256 as hash } from '@neusym/contract-mcp-transport';
console.log(hash({ type: 'object', required: ['from', 'to'], properties: { from: { type: 'string' }, to: { type: 'string' } } }));"
# fa76ea16e7b446f5118d5c3fc61a39fb3cd365bab5da1b3407ccaafa88e5bef2
```

When the test server added a `date` parameter, the next call stopped with `✗ tool.call rates.get_rate  error  MCP_SCHEMA_DRIFT`. A result with `isError: true` never counts as success either (`MCP_TOOL_ERROR`), and MCP output is untrusted text by default. More per-tool keys, each allowed only with some effects ([mcp-bridge README](../../kits/tools/mcp-bridge/README.md)):

| Key | Effect | What it does |
|---|---|---|
| `parallelSafe` | `read` | The tool may run at the same time as other parallel-safe reads. |
| `idempotentByOpKey` + `opKeyArgName` | `execute`, `commit` | The server drops a repeated write; Neusym sends the operation key in the named argument. |
| `isErrorOutcome` | any | How a remote error is recorded for a write: `unknown` (default, a person reconciles it) or `rejected`. |
| `targetStateReader` | `commit` | A pinned read tool; a person's approval is tied to what it returned. |
| `declassifies` | `read` | Lets a schema-checked structured result count as trusted, when `tool-gateway`'s `declassificationAllowlist` names the tool ([Authority and Safety](../concepts/authority-and-safety.md)). |
| `timeoutMs` | any | Per-tool timeout; `defaultTimeoutMs` (30 seconds) otherwise. |

## Lock the Environment

When the environment does what you want, pin every package and pack file:

```bash
neusym lock ./my-env --write          # without --write it only prints
export NEUSYM_PACKAGE_LOCK=./my-env/neusym.lock.json
```

`neusym.lock.json` has two parts. `packages` holds every kit, driver, contract, connector and npm-installed pack by `name@version`, with a SHA-256 over every file in its folder (`node_modules` and `.git` skipped, symlinks refused) and every file its code loads by a relative path from outside that folder: a connector that imports `../../shared/lib.js` changes its digest when that file changes. `domainFiles` holds the workspace file itself (`workspace.json` or `workspace.yaml`), the profile when the workspace names one by path (`profile: ./my.profile.json`), each local pack manifest that has a `domain` section, and every file they name, by its path from the workspace folder: a pack beside the workspace folder is pinned as `../packs/team/team.pack.yaml`. An npm-installed pack's files are not listed there; its package digest covers them.

With `NEUSYM_PACKAGE_LOCK` set, a package that changed (`PACKAGE_DIGEST_MISMATCH`) or is missing from the lock (`PACKAGE_NOT_IN_LOCK`) is refused before its code is imported. Packages are checked as they load at boot (`run`, `work`, the server); `plan` checks the pack files. After one word changed in `rules.yaml`:

```text
Digest mismatch for domain asset "packs/ledger/domain/rules.yaml": expected "sha256:76167c2c…", got "sha256:85bae0e2…".
```

The workspace file is always in the lock, since it says which kits load, at what level, with which grants: after any change to it (`neusym kit add` included), run `neusym lock` again. `--sign-key` adds an Ed25519 signature; with `NEUSYM_TRUSTED_PUBKEYS` set, boot refuses an unsigned lock or one signed by an unknown key. A signed lock must pin the workspace's files: one with no `domainFiles` is refused (`DOMAIN_FILE_NOT_IN_LOCK`). An unsigned lock with only `packages` (the platform's release digests) is checked for packages only.

## Next Steps

- **See a complete example:** [examples/demo-product](../../examples/demo-product/README.md) has a pack, a connector package and a workspace.
- **Read about one kit:** the [Kit Catalog](../../kits/README.md) links every kit's README.
- **Start tasks from events:** triggers and intake are in [Coordination and Events](../concepts/coordination-and-events.md).
