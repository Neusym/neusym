import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { DIAGNOSTICS_PORT, type DiagnosticsPort } from '@nsym/contract-diagnostics';
import { EXECUTOR_PORT, POINT_CONTEXT_BUILD, type ExecutorPort } from '@nsym/contract-executor';
import { POLICY_PORT, type PolicyPort } from '@nsym/contract-policy';
import { POINT_ACTION_AUTHORIZE } from '@nsym/contract-tools';
import {
  createOperatorServer,
  loadWebhookConfigFile,
  openServerWorkspace,
  parseSeedTenants,
} from '../src/index.js';

const repoRoot = resolve(import.meta.dirname, '../../../..');
const hasPolicyEngine = existsSync(join(repoRoot, 'kits/permissions/policy-engine/src'));

describe('@nsym/server declarative YAML domain packs', () => {
  it('boots a pure-YAML domain workspace with multi-tenant idempotent seeding', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'nsym-server-legal-pack-'));
    try {
      const wsDir = join(tmp, 'legal-server');
      const packDir = join(wsDir, 'packs', 'legal-ops');
      mkdirSync(join(packDir, 'agents'), { recursive: true });
      mkdirSync(join(packDir, 'policies'), { recursive: true });
      mkdirSync(join(packDir, 'skills'), { recursive: true });

      writeFileSync(
        join(wsDir, 'workspace.yaml'),
        `level: review
profile: test
packs:
  - ./packs/legal-ops/pack.yaml
kits:
  - "@nsym/kit-intake@0.1.0"
  - "@nsym/kit-tasks@0.1.0"
  - "@nsym/kit-harness@0.1.0"
  - "@nsym/kit-tool-gateway@0.1.0"
  - "@nsym/kit-secrets@0.1.0"
  - "@nsym/kit-budget@0.1.0"
  - "@nsym/kit-tenancy@0.1.0"
  - "@nsym/kit-injection-guard@0.1.0"
  - "@nsym/kit-diagnostics@0.1.0"
${hasPolicyEngine ? '  - "@nsym/kit-policy-engine@0.1.0"\n' : ''}  - "@nsym/kit-rules@0.1.0"
  - "@nsym/kit-skills@0.1.0"
grants:
  systemStore:
    - tenancy
kitConfigs:
  tasks:
    allowedCreateRoles:
      - legal-reviewer
`,
        'utf8'
      );

      writeFileSync(
        join(packDir, 'pack.yaml'),
        `id: legal-ops
version: 0.1.0
minLevel: review
needsPorts:
  - tools@1
  - executor@1
connectors: {}
line:
  - intake
  - review
domain:
  rules:
    - id: legal-controls
      domain: law
      rules:
        - id: high-value-contract
          point: action.authorize
          decision: require_approval
          code: LEGAL_PARTNER_REQUIRED
          reason: High-value contracts require partner approval.
          when:
            toolName: legal.sign
            argGte:
              amountUsd: 100000
  skillFiles:
    - ./skills/nda.md
  seeds:
    agentDefFiles:
      - ./agents/counsel.md
    defectDefinitions:
      - id: missing-governing-law
        title: Missing governing law clause
        severity: medium
${hasPolicyEngine ? '    policyRuleFiles:\n      - ./policies/rebac.yaml\n' : ''}`,
        'utf8'
      );

      writeFileSync(
        join(packDir, 'skills', 'nda.md'),
        `---
id: nda-checklist
triggers:
  - nda
---
Verify confidentiality survival period.
`,
        'utf8'
      );

      writeFileSync(
        join(packDir, 'agents', 'counsel.md'),
        `---
name: counsel
maxSteps: 5
activate: true
---
Review agreements for material risk.
`,
        'utf8'
      );

      writeFileSync(
        join(packDir, 'policies', 'rebac.yaml'),
        `policyRules:
  - id: deny-paralegal-sign
    resourceType: tool
    resource: legal.sign
    relation: read
    actorId: paralegal-1
    effect: deny
`,
        'utf8'
      );

      const serverWs = await openServerWorkspace(wsDir, {
        fallbackRoot: repoRoot,
        seedTenants: ['firm-alpha', 'firm-beta'],
      });
      try {
        const ctxAlpha = serverWs.kernel.createContext({ tenantId: 'firm-alpha', actorId: 'partner-1' });
        const ctxBeta = serverWs.kernel.createContext({ tenantId: 'firm-beta', actorId: 'paralegal-1' });

        // Both tenants received policy (when EE policy-engine is present), agentDef, and defectDefinition seeds
        if (hasPolicyEngine) {
          const policy = serverWs.kernel.getPort<PolicyPort>(POLICY_PORT)!;
          assert.equal((await policy.listRules(ctxAlpha, { activeOnly: true })).length, 1);
          assert.equal((await policy.listRules(ctxBeta, { activeOnly: true })).length, 1);
        }

        const executor = serverWs.kernel.getPort<ExecutorPort>(EXECUTOR_PORT)!;
        assert.equal((await executor.getActiveAgentDef!(ctxAlpha, 'counsel'))?.agentDefId, 'counsel@v1');
        assert.equal((await executor.getActiveAgentDef!(ctxBeta, 'counsel'))?.agentDefId, 'counsel@v1');

        const diagnostics = serverWs.kernel.getPort<DiagnosticsPort>(DIAGNOSTICS_PORT)!;
        assert.deepEqual(
          (await diagnostics.listDefectDefinitions!(ctxAlpha)).map((d) => d.id),
          ['missing-governing-law']
        );

        // Runtime guards enforce both seeded ReBAC (when loaded) and declarative rules
        if (hasPolicyEngine) {
          const paralegalDenied = await serverWs.kernel.runGuards(POINT_ACTION_AUTHORIZE, ctxBeta, {
            toolName: 'legal.sign',
            effect: 'read',
            args: { amountUsd: 1000 },
          });
          assert.equal(paralegalDenied.decision, 'deny');
          assert.equal(paralegalDenied.code, 'POLICY_DENY');
        }

        const highValue = await serverWs.kernel.runGuards(POINT_ACTION_AUTHORIZE, ctxAlpha, {
          toolName: 'legal.sign',
          effect: 'read',
          args: { amountUsd: 250000 },
        });
        assert.equal(highValue.decision, 'require_approval');
        assert.equal(highValue.code, 'LEGAL_PARTNER_REQUIRED');

        // Skills filter by query trigger
        const ndaItems = await serverWs.kernel.runContextPipeline(
          POINT_CONTEXT_BUILD,
          ctxAlpha,
          { query: 'Review NDA draft' },
          []
        );
        assert.ok(ndaItems.some((i) => i.id === 'skill:nda-checklist'));

        // Re-seeding an already-seeded tenant is strictly idempotent
        const secondPass = await serverWs.applyDomainSeeds('firm-alpha');
        assert.deepEqual(secondPass, {
          agentDefsRegistered: 0,
          agentDefsActivated: 0,
          defectDefinitionsRegistered: 0,
          policyRulesAdded: 0,
        });

        // Provisioning a brand-new tenant on demand applies all seeds once
        const gammaFirst = await serverWs.applyDomainSeeds('firm-gamma');
        assert.deepEqual(gammaFirst, {
          agentDefsRegistered: 1,
          agentDefsActivated: 1,
          defectDefinitionsRegistered: 1,
          policyRulesAdded: hasPolicyEngine ? 1 : 0,
        });
      } finally {
        await serverWs.close();
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('supports POST /goals, POST /tasks routing (workerRole, agentDefId, procedureInput), YAML webhooks, and parseSeedTenants', async () => {
    assert.deepEqual(
      parseSeedTenants(['--seed-tenant', 't1', '--seed-tenant', 't2'], { NSYM_SEED_TENANTS: 't2, t3' }),
      ['t1', 't2', 't3']
    );

    const tmp = mkdtempSync(join(tmpdir(), 'nsym-server-ergonomics-'));
    try {
      const webhooksYaml = join(tmp, 'webhooks.yaml');
      writeFileSync(
        webhooksYaml,
        `contracts:
  producerToken: tok-hook-1
  secret: sec-hook-1
  workerRole: legal-triage
  agentDefId: counsel@v1
`,
        'utf8'
      );
      const parsedHooks = loadWebhookConfigFile(webhooksYaml, 'firm-a');
      assert.equal(parsedHooks.contracts?.tenantId, 'firm-a');
      assert.equal(parsedHooks.contracts?.workerRole, 'legal-triage');
      assert.equal(parsedHooks.contracts?.agentDefId, 'counsel@v1');

      const wsDir = join(tmp, 'draft-ws');
      mkdirSync(wsDir, { recursive: true });
      writeFileSync(
        join(wsDir, 'workspace.yaml'),
        `level: draft
profile: test
kits:
  - "@nsym/kit-tenancy@0.1.0"
  - "@nsym/kit-injection-guard@0.1.0"
  - "@nsym/kit-tasks@0.1.0"
  - "@nsym/kit-budget@0.1.0"
  - "@nsym/kit-secrets@0.1.0"
  - "@nsym/kit-harness@0.1.0"
  - "@nsym/kit-tool-gateway@0.1.0"
  - "@nsym/kit-goals@0.1.0"
  - "@nsym/kit-artifacts@0.1.0"
  - "@nsym/kit-validators@0.1.0"
  - "@nsym/kit-completion-gate@0.1.0"
grants:
  systemStore:
    - tenancy
kitConfigs:
  tasks:
    allowedCreateRoles:
      - legal-reviewer
`,
        'utf8'
      );

      const ws = await openServerWorkspace(wsDir, { fallbackRoot: repoRoot });
      const srv = createOperatorServer({
        kernel: ws.kernel,
        tokens: {
          'op-tok': { tenantId: 'firm-a', actorId: 'ops-1', roles: ['operator', 'approver', 'client'] },
        },
        clock: ws.clock,
        ids: ws.ids,
      });
      const bound = await srv.listen(0, '127.0.0.1');
      try {
        const goalRes = await fetch(`${bound.url}/goals`, {
          method: 'POST',
          headers: { Authorization: 'Bearer op-tok', 'Content-Type': 'application/json' },
          body: JSON.stringify({
            title: 'Complete Q4 Vendor Diligence',
            kind: 'finite',
            scope: { quarter: 'Q4' },
            requireEvidence: false,
          }),
        });
        assert.equal(goalRes.status, 201);
        const { goal } = (await goalRes.json()) as { goal: { id: string; title: string } };
        assert.equal(goal.title, 'Complete Q4 Vendor Diligence');

        const taskRes = await fetch(`${bound.url}/tasks`, {
          method: 'POST',
          headers: { Authorization: 'Bearer op-tok', 'Content-Type': 'application/json' },
          body: JSON.stringify({
            prompt: 'Analyze vendor MSA',
            goalId: goal.id,
            workerRole: 'legal-reviewer',
            agentDefId: 'counsel@v1',
            procedureInput: { contractId: 'C-99', jurisdiction: 'US-NY' },
          }),
        });
        assert.equal(taskRes.status, 201);
        const { task } = (await taskRes.json()) as {
          task: {
            goalId?: string;
            workerRole?: string;
            agentDefId?: string;
            procedureInput?: Record<string, unknown>;
          };
        };
        assert.equal(task.goalId, goal.id);
        assert.equal(task.workerRole, 'legal-reviewer');
        assert.equal(task.agentDefId, 'counsel@v1');
        assert.deepEqual(task.procedureInput, { contractId: 'C-99', jurisdiction: 'US-NY' });
      } finally {
        await srv.close();
        await ws.close();
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
