# Domain Packs, MCP Servers & Custom Connectors

Neusym is strictly **domain-free** (`scripts/ci/domain-free.mjs`). Vertical workflows — finance operations, incident remediation, compliance auditing, software delivery, or customer ops — live in **external repositories** that consume `@neusym/*` packages via npm, declare YAML 1.2 Domain Packs, connect MCP servers or custom TypeScript connectors, and lock every asset with `neusym.lock.json`.

---

## 1. Architecture of an External Domain Product

```mermaid
flowchart LR
    subgraph APP["Your External Product Repository"]
        WS["workspace.yaml<br/>level · profile · kits · grants · observe"]
        PACK["packs/billing-ops/pack.yaml<br/>needsPorts · connectors · domain assets"]
        ASSETS["Declarative YAML / Markdown<br/>ontology · rules · skills · constraints<br/>triggers · eventRoutes · seeds"]
        MCP["MCP Servers (stdio / Streamable HTTP)<br/>schemaSha256 pinned per tool"]
        CONN["Optional Custom TS Connectors<br/>ConnectorDefinition (@neusym/contract-tools)"]
        LOCK["neusym.lock.json<br/>SHA-256 of every pkg & domain file"]
    end

    subgraph NEUSYM["Installed @neusym/* Packages (Zero Core Edits)"]
        LOADER["@neusym/loader (YAML 1.2 + Digest Verifier)"]
        KERNEL["@neusym/kernel + Selected Kits + Drivers"]
        HOSTS["@neusym/cli · @neusym/server"]
    end

    WS & PACK & ASSETS --> LOADER
    LOCK -->|"NEUSYM_PACKAGE_LOCK"| LOADER
    LOADER --> KERNEL
    MCP & CONN --> KERNEL
    HOSTS --> KERNEL
```

Zero custom TypeScript is required to author domain ontologies, deterministic rules, reusable skills, constraint sets, reversibility ladders, triggers, or tenant bootstrap seeds.

---

## 2. Authoring a Declarative YAML Workspace & Domain Pack

### Step 1 — Define `pack.yaml`
Packs declare `needsPorts` and optional `minLevel` — **never kit IDs** (Plug-in Rule 4), so any conforming kit implementation satisfies them:

```yaml
# packs/ops-pack/pack.yaml
id: ops-pack
version: "1.0.0"
minLevel: execute
needsPorts:
  - tools@1
  - executor@1
  - operations@1
connectors:
  connector-ops: "./connectors/connector-ops"
line:
  - triage
  - reconcile
domain:
  ontologyFiles:
    - ./domain/ontology.yaml
  ruleFiles:
    - ./domain/rules.yaml
  skillFiles:
    - ./domain/skills/triage.md
  triggerFiles:
    - ./domain/triggers.yaml
  seeds:
    agentDefFiles:
      - ./domain/seeds/agents.yaml
    versionedConstraintSetFiles:
      - ./domain/seeds/constraints.yaml
    reversibilityPolicyFiles:
      - ./domain/seeds/reversibility.yaml
    budgetScopeFiles:
      - ./domain/seeds/budgets.yaml
    standingSealFiles:
      - ./domain/seeds/seals.yaml
    trialSuiteFiles:
      - ./domain/trials/basics.yaml
```

### Step 2 — Define `workspace.yaml`

```yaml
# workspace.yaml
level: execute
profile: local

packs:
  - ./packs/ops-pack/pack.yaml

kits:
  - "@neusym/kit-intake@0.1.0"
  - "@neusym/kit-tasks@0.1.0"
  - "@neusym/kit-harness@0.1.0"
  - "@neusym/kit-tool-gateway@0.1.0"
  - "@neusym/kit-secrets@0.1.0"
  - "@neusym/kit-budget@0.1.0"
  - "@neusym/kit-tenancy@0.1.0"
  - "@neusym/kit-injection-guard@0.1.0"
  - "@neusym/kit-goals@0.1.0"
  - "@neusym/kit-artifacts@0.1.0"
  - "@neusym/kit-validators@0.1.0"
  - "@neusym/kit-completion-gate@0.1.0"
  - "@neusym/kit-action-gate@0.1.0"
  - "@neusym/kit-operation-journal@0.1.0"
  - "@neusym/kit-audit-ledger@0.1.0"
  - "@neusym/kit-rules@0.1.0"
  - "@neusym/kit-ontology@0.1.0"
  - "@neusym/kit-skills@0.1.0"
  - "@neusym/kit-constraints@0.1.0"
  - "@neusym/kit-reversibility-gate@0.1.0"
  - "@neusym/kit-diagnostics@0.1.0"
  - "@neusym/kit-observability@0.1.0"
  - "@neusym/kit-worker-pool@0.1.0"

grants:
  systemStore: [tenancy]
  contextIssuer: [worker-pool]

observe:
  capture: content          # content | metadata | none (one-way narrowing)
  spans: stages             # stages | points | off
  sessions: true
```

### Declarative Bootstrap Seeds (`domain.seeds`)
`@neusym/operator`'s `applyDomainSeeds` applies all seed classes **idempotently** at startup — never overwriting promoted active versions, never resetting spent budget usage, and never un-revoking revoked seals or actor scopes:
- `agentDefs`, `defectDefinitions`, `policyRules`
- `versionedSkills`, `versionedRuleTables`, `versionedModelRoutes`, `versionedConstraintSets`
- `reversibilityPolicies`, `budgetScopes`, `standingSeals` (never `commit`), `grants`, `actorScopes`
- `trialSuites` (trial suites and their created cases, below)

### An Environment as Files (`domain.seeds.trialSuites`)

An environment is a world to work in, the rules for working there, and checks that say whether a task was done ([What an Environment Is](../../README.md#what-an-environment-is)). A pack declares the tasks and checks as trial suites, so the whole environment is a folder that can be shared, versioned and locked:

| Part | What it is | Where it is declared |
|---|---|---|
| World | A folder holding the starting state. Every attempt gets a fresh copy in an offline session. | A named `workspaces` entry on the `runner@1` driver binding |
| Rules | The authority level and the kits that enforce it | `workspace.yaml`: `level`, `kits`, `grants` |
| Tools | How the worker reads and changes the world | Connectors, `mcp-bridge` tools, `sandbox.exec` |
| Task | A prompt, context and an output shape | A case's `input` |
| Check | What a finished attempt must satisfy | A case's `check`: `expect`, `evidence`, or a `verify` task |
| Knowledge | Terms, rules and playbooks | `ontologyFiles`, `ruleFiles`, `skillFiles` |

```yaml
# packs/ops-pack/domain/trials/basics.yaml
suite: basics
description: Starting cases
cases:
  - name: totals-match              # the case's key in its suite
    input:
      prompt: Reconcile the open items and report the closing total.
      procedureInput:
        session:
          workspace: ledger-small   # the world, as `cli-executor` reads it
    check:
      # A verifier task applies the attempt's changes to a fresh copy of the world and
      # runs one operator-allowlisted command there. Its result is trusted evidence.
      verify:
        procedureInput:
          workspace: ledger-small
          command: check-totals
          expectBaseFail: true      # the check must fail on the untouched world
          archiveArtifactId:
            $fromTrial: artifactId
            contentType: application/vnd.neusym.tree-delta+json
      evidence:
        - path: passed
          equals: true
```

The `verify` task goes to the evals kit's `verifyRole` (default `verifier`). Map that role to `sandbox.verify_archive` in `procedure-executor`'s `tools`, and list the command in the sandbox kit's `allowedVerifyCommands`. A case that needs no world can use `expect` alone (`status`, `outputIncludes`, `outputExcludes`, a scorer).

Seeding is idempotent per tenant, like the other seeds:

- A suite is configured only when it does not exist. `heldOut` is set then, since a suite can only become held-out while it is empty.
- A case is created once per `name`. A stored case is never rewritten, so results across runs compare the same case. To change a case, give it a new name.
- A locked suite takes no new case. Declared cases it lacks are counted in `trialCasesSkippedLocked` and left out.
- One source declares a suite. The same suite in two packs is refused, because the order of its cases would depend on pack order.
- A suite that already exists as a `replay` suite is refused (`EVAL_SUITE_NOT_TRIAL`).

Cases keep prompts and expected text, so seeding them needs capture `content`. `evidence` checks need an `artifacts@1` provider. Start a run with `neusym eval trial-start <dir> basics --max-cost <usd>`.

---

## 3. Connecting External MCP Servers (`@neusym/kit-mcp-bridge`)

Neusym connects to local (`@neusym/driver-mcp-transport-stdio`) and remote Streamable HTTP/SSE (`@neusym/driver-mcp-transport-http`) MCP servers with production hardening:

- **Canonical schema pinning (`schemaSha256`):** Before executing a remote write tool, `mcp-bridge` checks the remote server's tool JSON Schema digest against your pinned `schemaSha256` and fails closed on drift (`MCP_SCHEMA_DRIFT`).
- **Fail-closed `isError: true` handling:** Remote MCP error frames fail with `CODE_MCP_TOOL_ERROR` and transition `operation-journal` writes to `UNKNOWN` (or `REJECTED` when `isErrorOutcome: "rejected"`), never `CONFIRMED`.
- **Full governance annotations:** Declare `effect` (`read` | `draft` | `execute` | `commit`), `parallelSafe` (for concurrent read batching), `idempotentByOpKey` + `opKeyArgName`, `declassifies` (structured taint declassification), and `targetStateReader` (live state-hash binding on `commit` approvals).

```yaml
# Example mcp-bridge + http transport wiring in workspace.yaml
kits:
  - "@neusym/kit-mcp-bridge@0.1.0"
  # ...other workspace kits

bindingOverrides:
  mcp-transport:
    driver: "@neusym/driver-mcp-transport-http"
    config:
      servers:
        erp:
          url: "https://mcp.erp.internal/v1"
          requestTimeoutMs: 15000
    secrets:
      authToken: "vault:ERP_MCP_TOKEN"

kitConfigs:
  mcp-bridge:
    tools:
      - server: erp
        remoteName: get_invoice
        toolName: erp.get_invoice
        effect: read
        parallelSafe: true
        schemaSha256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
      - server: erp
        remoteName: post_credit_memo
        toolName: erp.post_credit_memo
        effect: commit
        idempotentByOpKey: true
        opKeyArgName: idempotencyKey
        targetStateReader: erp.get_invoice
        schemaSha256: "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08"
```

---

## 4. Writing a Custom TypeScript Connector

When you need custom transport logic, freshness contracts (`dataContract`), or structured evidence extraction, author a standard ESM package implementing `ConnectorDefinition<ToolDefinition>` against `@neusym/sdk` and `@neusym/contract-tools`:

```json
// connectors/connector-ledger/manifest.json
{
  "id": "connector-ledger",
  "version": "1.0.0",
  "network": false,
  "configSchema": {
    "type": "object",
    "additionalProperties": false,
    "properties": {
      "maxAgeMs": { "type": "integer", "minimum": 1000, "default": 60000 }
    }
  }
}
```

```ts
// connectors/connector-ledger/src/index.ts
import type { ToolDefinition } from '@neusym/contract-tools';
import {
  validateConfig,
  type ConnectorDefinition,
  type ConnectorManifest,
} from '@neusym/sdk';
import manifestJson from '../manifest.json' with { type: 'json' };

const MANIFEST = manifestJson as ConnectorManifest;

export const ledgerConnector: ConnectorDefinition<ToolDefinition> = {
  manifest: MANIFEST,
  create(config) {
    const validated = validateConfig(MANIFEST.configSchema, config, MANIFEST.id);
    if (!validated.ok) {
      throw new Error(`Invalid connector config: ${validated.errors.join('; ')}`);
    }
    const maxAgeMs = validated.value.maxAgeMs as number;

    return [
      {
        name: 'ledger.inspect_account',
        description: 'Reads an account balance snapshot with freshness guarantee.',
        effect: 'read',
        parallelSafe: true,
        inputSchema: {
          type: 'object',
          required: ['accountId'],
          additionalProperties: false,
          properties: { accountId: { type: 'string', minLength: 1 } },
        },
        dataContract: {
          maxAgeMs,
          requiredFields: ['accountId', 'status', 'balanceCents'],
          evidenceFields: ['accountId', 'status', 'balanceCents'],
        },
        async execute(args, { ctx }) {
          const accountId = String(args.accountId);
          return {
            untrusted: false,
            fetchedAtMs: ctx.nowMs(),
            data: { accountId, status: 'active', balanceCents: 125_000 },
          };
        },
      },
    ];
  },
};

export default ledgerConnector;
```

---

## 5. Supply-Chain Integrity (`neusym.lock.json`)

Before shipping a workspace to staging or production, pin the exact SHA-256 digests of every package **and** every declarative domain file:

```bash
# 1. Validate manifests, level sockets, schemas, and seeds
npx neusym plan ./my-workspace

# 2. Compute and write full-tree SHA-256 digests (refuses symlinks)
npx neusym lock ./my-workspace --write

# 3. Enforce pre-import verification at runtime in CLI or Server
export NEUSYM_PACKAGE_LOCK=./my-workspace/neusym.lock.json
npx neusym-server ./my-workspace --port 8787 --watch
```

At boot, `@neusym/loader` verifies:
1. Every regular file in every resolved package (skipping only `node_modules` and `.git`), failing closed on symlinks (`PACKAGE_SYMLINK_FORBIDDEN`).
2. Full `dist` vs. root manifest parity (`PACKAGE_MANIFEST_MISMATCH`).
3. Every declarative domain asset (`ontologyFiles`, `ruleFiles`, `skillFiles`, `triggerFiles`, `eventRouteFiles`, and all `seeds.*Files`) against `neusym.lock.json` (`DOMAIN_FILE_DIGEST_MISMATCH`).
4. Optional Enterprise vetting checks via `@neusym/kit-supply-chain` (`NEUSYM_SUPPLY_CHAIN_REGISTRY`).
