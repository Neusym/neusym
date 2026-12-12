import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { ARTIFACTS_PORT, type ArtifactsPort } from '@neusym/contract-artifacts';
import { BUDGET_PORT, type BudgetPort } from '@neusym/contract-budget';
import { DIAGNOSTICS_PORT, type DiagnosticsPort } from '@neusym/contract-diagnostics';
import { EVALS_PORT, type EvalsPort } from '@neusym/contract-evals';
import { EXECUTOR_PORT, POINT_CONTEXT_BUILD, type ExecutorPort } from '@neusym/contract-executor';
import { GRANTS_PORT, type GrantsPort } from '@neusym/contract-grants';
import { PLATFORM_LEVEL_POLICY } from '@neusym/contract-levels';
import { MODEL_ROUTER_PORT, type ModelRouterPort } from '@neusym/contract-model-router';
import { POLICY_PORT, type PolicyPort } from '@neusym/contract-policy';
import { RULES_PORT, type RulesPort } from '@neusym/contract-rules';
import { SCOPES_PORT, type ScopesPort } from '@neusym/contract-scopes';
import { SKILLS_PORT, type SkillsPort } from '@neusym/contract-skills';
import { POINT_ACTION_AUTHORIZE, TOOLS_PORT, type ToolsPort } from '@neusym/contract-tools';
import type { Kernel } from '@neusym/kernel';
import { computeWorkspaceDigestLock, type ResolvedDomainSeeds } from '@neusym/loader';
import {
  applyDomainSeeds,
  createOperatorServer,
  loadWebhookConfigFile,
  openServerWorkspace,
  parseSeedTenants,
} from '../src/index.js';

const repoRoot = resolve(import.meta.dirname, '../../../..');
const hasPolicyEngine = existsSync(join(repoRoot, 'kits/safety/policy-engine/src'));

describe('@neusym/server declarative YAML domain packs', () => {
  it('boots a pure-YAML domain workspace with multi-tenant idempotent seeding', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'neusym-server-legal-pack-'));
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
  - "@neusym/kit-intake@0.1.0"
  - "@neusym/kit-tasks@0.1.0"
  - "@neusym/kit-harness@0.1.0"
  - "@neusym/kit-tool-gateway@0.1.0"
  - "@neusym/kit-secrets@0.1.0"
  - "@neusym/kit-budget@0.1.0"
  - "@neusym/kit-tenancy@0.1.0"
  - "@neusym/kit-injection-guard@0.1.0"
  - "@neusym/kit-diagnostics@0.1.0"
${hasPolicyEngine ? '  - "@neusym/kit-policy-engine@0.1.0"\n' : ''}  - "@neusym/kit-rules@0.1.0"
  - "@neusym/kit-skills@0.1.0"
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
effort: xhigh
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
        // The effort in the Markdown header is the definition's own (and re-seeding below registers nothing).
        assert.equal((await executor.getAgentDef!(ctxAlpha, 'counsel@v1'))?.effort, 'xhigh');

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
          versionedSkillsRegistered: 0,
          versionedSkillsActivated: 0,
          versionedRuleTablesRegistered: 0,
          versionedRuleTablesActivated: 0,
          versionedModelRoutesRegistered: 0,
          versionedModelRoutesActivated: 0,
          versionedConstraintSetsRegistered: 0,
          versionedConstraintSetsActivated: 0,
          reversibilityPoliciesCreated: 0,
          budgetScopesCreated: 0,
          standingSealsIssued: 0,
          grantsIssued: 0,
          actorScopesGranted: 0,
          credentialRefsRegistered: 0,
          trialSuitesConfigured: 0,
          trialCasesCreated: 0,
          trialCasesSkippedLocked: 0,
        });

        // Provisioning a brand-new tenant on demand applies all seeds once
        const gammaFirst = await serverWs.applyDomainSeeds('firm-gamma');
        assert.deepEqual(gammaFirst, {
          agentDefsRegistered: 1,
          agentDefsActivated: 1,
          defectDefinitionsRegistered: 1,
          policyRulesAdded: hasPolicyEngine ? 1 : 0,
          versionedSkillsRegistered: 0,
          versionedSkillsActivated: 0,
          versionedRuleTablesRegistered: 0,
          versionedRuleTablesActivated: 0,
          versionedModelRoutesRegistered: 0,
          versionedModelRoutesActivated: 0,
          versionedConstraintSetsRegistered: 0,
          versionedConstraintSetsActivated: 0,
          reversibilityPoliciesCreated: 0,
          budgetScopesCreated: 0,
          standingSealsIssued: 0,
          grantsIssued: 0,
          actorScopesGranted: 0,
          credentialRefsRegistered: 0,
          trialSuitesConfigured: 0,
          trialCasesCreated: 0,
          trialCasesSkippedLocked: 0,
        });

        // A tenant the server first meets on a request (an OIDC tenant) is migrated and seeded
        // before that request runs, from the seeds of the kernel the request runs on.
        const ctxDelta = serverWs.kernel.createContext({ tenantId: 'firm-delta', actorId: 'partner-9' });
        assert.equal(await executor.getActiveAgentDef!(ctxDelta, 'counsel'), undefined);
        const srv = createOperatorServer({
          kernel: serverWs.kernel,
          domainSeeds: (kernel) => (kernel === serverWs.kernel ? serverWs.seeds : undefined),
          tokens: { 'tok-delta': { tenantId: 'firm-delta', actorId: 'partner-9', roles: ['operator'] } },
        });
        try {
          const { url } = await srv.listen(0, '127.0.0.1');
          const res = await fetch(`${url}/tasks`, { headers: { authorization: 'Bearer tok-delta' } });
          assert.equal(res.status, 200);
          assert.equal((await executor.getActiveAgentDef!(ctxDelta, 'counsel'))?.agentDefId, 'counsel@v1');
          assert.deepEqual(
            (await diagnostics.listDefectDefinitions!(ctxDelta)).map((d) => d.id),
            ['missing-governing-law']
          );
        } finally {
          await srv.close();
        }
      } finally {
        await serverWs.close();
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('answers 503 KERNEL_STOPPED to a request whose kernel can no longer onboard its tenant', async () => {
    const stopping = {
      getPort: () => undefined,
      createContext: (c: { tenantId: string }) => c,
      migrateTenant: async () => {
        throw Object.assign(new Error('This kernel is stopping or stopped; it migrates no more tenants.'), {
          code: 'KERNEL_STOPPED',
        });
      },
    } as unknown as Kernel;
    const srv = createOperatorServer({
      kernel: stopping,
      tokens: { 'tok-a': { tenantId: 'tenant-a', actorId: 'a', roles: ['operator'] } },
    });
    try {
      const { url } = await srv.listen(0, '127.0.0.1');
      const res = await fetch(`${url}/tasks`, { headers: { authorization: 'Bearer tok-a' } });
      assert.equal(res.status, 503);
      assert.equal(res.headers.get('retry-after'), '1');
      assert.equal(((await res.json()) as { error: string }).error, 'KERNEL_STOPPED');
    } finally {
      await srv.close();
    }
  });

  it('supports POST /goals, POST /tasks routing (workerRole, agentDefId, procedureInput), YAML webhooks, and parseSeedTenants', async () => {
    assert.deepEqual(
      parseSeedTenants(['--seed-tenant', 't1', '--seed-tenant', 't2'], { NEUSYM_SEED_TENANTS: 't2, t3' }),
      ['t1', 't2', 't3']
    );

    const tmp = mkdtempSync(join(tmpdir(), 'neusym-server-ergonomics-'));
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
  - "@neusym/kit-tenancy@0.1.0"
  - "@neusym/kit-injection-guard@0.1.0"
  - "@neusym/kit-tasks@0.1.0"
  - "@neusym/kit-budget@0.1.0"
  - "@neusym/kit-secrets@0.1.0"
  - "@neusym/kit-harness@0.1.0"
  - "@neusym/kit-tool-gateway@0.1.0"
  - "@neusym/kit-goals@0.1.0"
  - "@neusym/kit-artifacts@0.1.0"
  - "@neusym/kit-validators@0.1.0"
  - "@neusym/kit-completion-gate@0.1.0"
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

  it('seeds versioned skills/rules/routes, budget scopes, standing seals, grants, and actor scopes idempotently and refuses commit seals', async () => {
    const hasModelRouter = existsSync(join(repoRoot, 'kits/model/model-router/src'));
    const tmp = mkdtempSync(join(tmpdir(), 'neusym-f61-seeds-'));
    try {
      // 1. Standing seal with commit effect fails closed during loader validation.
      const badWsDir = join(tmp, 'bad-seal-ws');
      mkdirSync(badWsDir, { recursive: true });
      writeFileSync(
        join(badWsDir, 'workspace.yaml'),
        `level: execute
profile: test
kits:
  - "@neusym/kit-tenancy@0.1.0"
  - "@neusym/kit-action-gate@0.1.0"
  - "@neusym/kit-tool-gateway@0.1.0"
grants:
  systemStore:
    - tenancy
domain:
  seeds:
    standingSeals:
      - id: seal-bad
        workKind: ops
        tools: [ops.commit]
        effects: [commit]
`,
        'utf8'
      );
      await assert.rejects(
        () => openServerWorkspace(badWsDir, { fallbackRoot: repoRoot, seedTenants: ['t1'] }),
        /STANDING_SEAL_COMMIT_FORBIDDEN|cannot cover "commit"/
      );

      // 1b. A configured commit grant would be a standing commit authorization: refused the same way.
      writeFileSync(
        join(badWsDir, 'workspace.yaml'),
        `level: execute
profile: test
kits:
  - "@neusym/kit-tenancy@0.1.0"
  - "@neusym/kit-action-gate@0.1.0"
  - "@neusym/kit-tool-gateway@0.1.0"
grants:
  systemStore:
    - tenancy
domain:
  seeds:
    grants:
      - id: grant-commit
        tools: ['*']
        effects: [commit]
`,
        'utf8'
      );
      await assert.rejects(
        () => openServerWorkspace(badWsDir, { fallbackRoot: repoRoot, seedTenants: ['t1'] }),
        /grant "grant-commit" cannot cover "commit"/
      );

      // 2. Full idempotent F6.1 seed workspace with external seed files pinned by computeWorkspaceDigestLock.
      const wsDir = join(tmp, 'seeded-ws');
      mkdirSync(join(wsDir, 'seeds'), { recursive: true });
      writeFileSync(
        join(wsDir, 'seeds', 'playbook.md'),
        `---
name: triage-playbook
workKind: triage
title: Triage Playbook v1
triggers:
  - triage
  - " triage "
---
Check severity before routing.
`,
        'utf8'
      );
      writeFileSync(
        join(wsDir, 'seeds', 'rules.yaml'),
        `versionedRuleTables:
  - name: triage-controls
    domain: ops
    rules:
      - id: r-esc
        point: action.authorize
        decision: require_approval
        code: TRIAGE_ESC
        reason: Escalate priority 1 items.
        when:
          toolName: ops.escalate
`,
        'utf8'
      );
      writeFileSync(
        join(wsDir, 'seeds', 'budgets.yaml'),
        `budgetScopes:
  - scopeId: scope-ops
    maxCostUsd: 25
    maxTokens: 50000
    maxSteps: 20
`,
        'utf8'
      );

      writeFileSync(
        join(wsDir, 'workspace.yaml'),
        `level: execute
profile: test
kits:
  - "@neusym/kit-tenancy@0.1.0"
  - "@neusym/kit-secrets@0.1.0"
  - "@neusym/kit-injection-guard@0.1.0"
  - "@neusym/kit-budget@0.1.0"
  - "@neusym/kit-tasks@0.1.0"
  - "@neusym/kit-intake@0.1.0"
  - "@neusym/kit-tool-gateway@0.1.0"
  - "@neusym/kit-harness@0.1.0"
  - "@neusym/kit-skills@0.1.0"
  - "@neusym/kit-rules@0.1.0"
${hasModelRouter ? '  - "@neusym/kit-model-router@0.1.0"\n' : ''}  - "@neusym/kit-action-gate@0.1.0"
  - "@neusym/kit-operation-journal@0.1.0"
  - "@neusym/kit-audit-ledger@0.1.0"
  - "@neusym/kit-goals@0.1.0"
  - "@neusym/kit-artifacts@0.1.0"
  - "@neusym/kit-validators@0.1.0"
  - "@neusym/kit-completion-gate@0.1.0"
grants:
  systemStore:
    - tenancy
domain:
  seeds:
    versionedSkillFiles:
      - ./seeds/playbook.md
    versionedRuleTableFiles:
      - ./seeds/rules.yaml
    budgetScopeFiles:
      - ./seeds/budgets.yaml
${
  hasModelRouter
    ? `    versionedModelRoutes:
      - name: default
        candidates:
          - openai/gpt-4o-mini
          - openai/gpt-4o-mini
`
    : ''
}    standingSeals:
      - id: seal-ops-exec
        workKind: triage-ops
        tools:
          - ops.update
        effects:
          - execute
    grants:
      - id: grant-ops-1
        tools:
          - ops.notify
        effects:
          - execute
        maxUses: 10
    actorScopes:
      - id: scope-hook-1
        actorId: hook-actor
        allowedProducers:
          - ops-webhook
`,
        'utf8'
      );

      const lock = computeWorkspaceDigestLock({
        workspaceDir: wsDir,
        levelPolicy: PLATFORM_LEVEL_POLICY,
        fallbackDirs: [repoRoot],
      });
      assert.ok(lock.domainFiles?.['seeds/playbook.md'], 'neusym lock must pin versionedSkillFiles');
      assert.ok(lock.domainFiles?.['seeds/rules.yaml'], 'neusym lock must pin versionedRuleTableFiles');
      assert.ok(lock.domainFiles?.['seeds/budgets.yaml'], 'neusym lock must pin budgetScopeFiles');

      const booted = await openServerWorkspace(wsDir, {
        fallbackRoot: repoRoot,
        seedTenants: ['tenant-seed'],
      });
      try {
        const ctx = booted.kernel.createContext({ tenantId: 'tenant-seed', actorId: 'admin-1' });
        const skills = booted.kernel.requirePort<SkillsPort>(SKILLS_PORT);
        const rules = booted.kernel.requirePort<RulesPort>(RULES_PORT);
        const budget = booted.kernel.requirePort<BudgetPort>(BUDGET_PORT);
        const grants = booted.kernel.requirePort<GrantsPort>(GRANTS_PORT);
        const scopes = booted.kernel.requirePort<ScopesPort>(SCOPES_PORT);

        assert.equal((await skills.getActiveSkill(ctx, 'triage-playbook'))?.version, 1);
        assert.equal((await rules.getActiveRuleTable(ctx, 'triage-controls'))?.version, 1);
        assert.equal((await budget.getScopeBudget(ctx, 'scope-ops'))?.limits.maxCostUsd, 25);
        assert.equal((await grants.getStandingSeal!(ctx, 'seal-ops-exec'))?.active, true);
        assert.equal((await grants.getGrant(ctx, 'grant-ops-1'))?.status, 'active');
        assert.equal((await scopes.listActorScopes(ctx, 'hook-actor'))[0]?.revoked, false);

        if (hasModelRouter) {
          const router = booted.kernel.requirePort<ModelRouterPort>(MODEL_ROUTER_PORT);
          assert.equal((await router.getActiveRouteVersion!(ctx, 'default'))?.version, 1);
        }

        // Mutate live state: promote skill@v2, spend budget, revoke standing seal & actor scope.
        const v2 = await skills.registerSkill(ctx, {
          name: 'triage-playbook',
          workKind: 'triage',
          title: 'Triage Playbook v2',
          instructions: 'Updated instructions v2.',
        });
        await skills.setActiveSkill(ctx, { skillVersionId: v2.id, releaseId: 'rel-v2' });
        await budget.recordModelUsage(ctx, 'scope-ops', { inputTokens: 100, outputTokens: 50, costUsd: 0.5 }, 'u-1');
        await grants.revokeStandingSeal(ctx, 'seal-ops-exec');
        await scopes.revokeScope(ctx, 'scope-hook-1');

        // Re-applying seeds must NOT overwrite promoted v2, reset budget usage, or un-revoke seal/scope!
        const reapplied = await booted.applyDomainSeeds('tenant-seed');
        // Unchanged seeds (whose duplicate triggers/candidates the kits normalize) never add a version.
        assert.equal(reapplied.versionedSkillsRegistered, 0);
        assert.equal(reapplied.versionedSkillsActivated, 0);
        assert.equal(reapplied.versionedRuleTablesRegistered, 0);
        assert.equal(reapplied.versionedRuleTablesActivated, 0);
        assert.equal(reapplied.versionedModelRoutesRegistered, 0);
        assert.equal(reapplied.versionedModelRoutesActivated, 0);
        assert.equal((await skills.listSkills(ctx, 'triage-playbook')).length, 2, 'v1 seed + v2 promoted, nothing more');
        assert.equal(reapplied.budgetScopesCreated, 0);
        assert.equal(reapplied.standingSealsIssued, 0);
        assert.equal(reapplied.grantsIssued, 0);
        assert.equal(reapplied.actorScopesGranted, 0);

        assert.equal((await skills.getActiveSkill(ctx, 'triage-playbook'))?.skillVersionId, v2.id);
        assert.equal((await budget.getScopeBudget(ctx, 'scope-ops'))?.usedTokens, 150);
        assert.equal((await grants.getStandingSeal!(ctx, 'seal-ops-exec'))?.active, false);
        assert.equal((await scopes.listActorScopes(ctx, 'hook-actor'))[0]?.revoked, true);
      } finally {
        await booted.close();
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('seeds trial suites and their cases from a pack once, never rewrites a stored case, and leaves a locked suite alone', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'neusym-trial-suite-seeds-'));
    const reviewKits = `kits:
  - "@neusym/kit-intake@0.1.0"
  - "@neusym/kit-tasks@0.1.0"
  - "@neusym/kit-harness@0.1.0"
  - "@neusym/kit-tool-gateway@0.1.0"
  - "@neusym/kit-secrets@0.1.0"
  - "@neusym/kit-budget@0.1.0"
  - "@neusym/kit-tenancy@0.1.0"
  - "@neusym/kit-injection-guard@0.1.0"
`;
    try {
      // 1. Trial suites are applied through evals@1: without a provider, seeding fails closed.
      const noEvalsDir = join(tmp, 'no-evals-ws');
      mkdirSync(noEvalsDir, { recursive: true });
      writeFileSync(
        join(noEvalsDir, 'workspace.yaml'),
        `level: review
profile: test
${reviewKits}grants:
  systemStore:
    - tenancy
domain:
  seeds:
    trialSuites:
      - suite: basics
        cases:
          - name: one
            input:
              prompt: Say done.
            check:
              expect:
                status: completed
`,
        'utf8'
      );
      await assert.rejects(
        () => openServerWorkspace(noEvalsDir, { fallbackRoot: repoRoot, seedTenants: ['t1'] }),
        /domain\.seeds\.trialSuites requires an "evals@1" provider/
      );

      // 2. A pack declares its suite in a file; the lock pins it and boot creates the cases in order.
      const wsDir = join(tmp, 'env-ws');
      const packDir = join(wsDir, 'packs', 'env-pack');
      mkdirSync(join(packDir, 'trials'), { recursive: true });
      writeFileSync(
        join(wsDir, 'workspace.yaml'),
        `level: review
profile: test
packs:
  - ./packs/env-pack/pack.yaml
${reviewKits}  - "@neusym/kit-evals@0.1.0"
grants:
  systemStore:
    - tenancy
`,
        'utf8'
      );
      writeFileSync(
        join(packDir, 'pack.yaml'),
        `id: env-pack
version: 0.1.0
minLevel: review
needsPorts:
  - tasks@1
  - evals@1
domain:
  seeds:
    trialSuiteFiles:
      - ./trials/basics.yaml
`,
        'utf8'
      );
      writeFileSync(
        join(packDir, 'trials', 'basics.yaml'),
        `suite: basics
description: Starting cases
cases:
  - name: totals-match
    input:
      prompt: Add the three figures and report the total.
      procedureInput:
        world: ledger-small
    check:
      expect:
        status: completed
  - name: names-the-period
    input:
      prompt: Say which period is open.
    check:
      expect:
        status: completed
        outputIncludes:
          - March
`,
        'utf8'
      );

      const lock = computeWorkspaceDigestLock({
        workspaceDir: wsDir,
        levelPolicy: PLATFORM_LEVEL_POLICY,
        fallbackDirs: [repoRoot],
      });
      assert.ok(
        lock.domainFiles?.['packs/env-pack/trials/basics.yaml'],
        'neusym lock must pin trialSuiteFiles'
      );

      const booted = await openServerWorkspace(wsDir, { fallbackRoot: repoRoot, seedTenants: ['tenant-env'] });
      try {
        const ctx = booted.kernel.createContext({ tenantId: 'tenant-env', actorId: 'admin-1' });
        const evals = booted.kernel.requirePort<EvalsPort>(EVALS_PORT);

        const suite = (await evals.listSuites(ctx)).find((s) => s.suite === 'basics');
        assert.equal(suite?.kind, 'trial');
        assert.equal(suite?.cases, 2);
        assert.equal(suite?.description, 'Starting cases');
        const cases = await evals.listTrialCases!(ctx, 'basics');
        assert.deepEqual(
          cases.map((c) => [c.id, c.name]),
          [
            ['tcase:basics:1', 'totals-match'],
            ['tcase:basics:2', 'names-the-period'],
          ]
        );
        assert.deepEqual(cases[0]!.input.procedureInput, { world: 'ledger-small' });
        assert.deepEqual(cases[1]!.check.expect, { status: 'completed', outputIncludes: ['March'] });

        // Applying the same seeds again creates nothing.
        const again = await booted.applyDomainSeeds('tenant-env');
        assert.equal(again.trialSuitesConfigured, 0);
        assert.equal(again.trialCasesCreated, 0);
        assert.equal(again.trialCasesSkippedLocked, 0);
        assert.equal((await evals.listTrialCases!(ctx, 'basics')).length, 2);

        // Another tenant gets its own copy of the suite.
        const other = await booted.applyDomainSeeds('tenant-other');
        assert.equal(other.trialSuitesConfigured, 1);
        assert.equal(other.trialCasesCreated, 2);

        const seedCtx = booted.kernel.createContext({ tenantId: 'tenant-env', actorId: 'loader' });
        const noSeeds: ResolvedDomainSeeds = {
          agentDefs: [],
          defectDefinitions: [],
          policyRules: [],
          versionedSkills: [],
          versionedRuleTables: [],
          versionedModelRoutes: [],
          versionedConstraintSets: [],
          reversibilityPolicies: [],
          budgetScopes: [],
          standingSeals: [],
          grants: [],
          actorScopes: [],
          credentialRefs: [],
          trialSuites: [],
        };
        const check = { expect: { status: 'completed' } };

        // A later pack version changes a stored case's prompt and adds a case: the stored case
        // stays as it was (results across runs compare the same case), and only the new one is created.
        const grown = await applyDomainSeeds(booted.kernel, seedCtx, {
          ...noSeeds,
          trialSuites: [
            {
              suite: 'basics',
              cases: [
                { name: 'totals-match', input: { prompt: 'A rewritten prompt.' }, check },
                { name: 'third', input: { prompt: 'Report the closing balance.' }, check },
              ],
            },
          ],
        });
        assert.equal(grown.trialSuitesConfigured, 0);
        assert.equal(grown.trialCasesCreated, 1);
        const afterGrowth = await evals.listTrialCases!(ctx, 'basics');
        assert.deepEqual(
          afterGrowth.map((c) => c.name),
          ['totals-match', 'names-the-period', 'third']
        );
        assert.equal(afterGrowth[0]!.input.prompt, 'Add the three figures and report the total.');

        // An operator locks the suite: a case declared later is left out and counted, not forced in.
        await evals.configureSuite!(ctx, 'basics', { locked: true });
        const locked = await applyDomainSeeds(booted.kernel, seedCtx, {
          ...noSeeds,
          trialSuites: [
            {
              suite: 'basics',
              cases: [
                { name: 'third', input: { prompt: 'Report the closing balance.' }, check },
                { name: 'fourth', input: { prompt: 'List open items.' }, check },
              ],
            },
          ],
        });
        assert.equal(locked.trialCasesCreated, 0);
        assert.equal(locked.trialCasesSkippedLocked, 1);
        assert.equal((await evals.listTrialCases!(ctx, 'basics')).length, 3);

        // A suite that already holds recorded (replay) cases cannot be taken over by a seed.
        await evals.configureSuite!(ctx, 'recorded', { kind: 'replay' });
        await assert.rejects(
          () =>
            applyDomainSeeds(booted.kernel, seedCtx, {
              ...noSeeds,
              trialSuites: [{ suite: 'recorded', cases: [{ name: 'one', input: { prompt: 'p' }, check }] }],
            }),
          /already exists as a replay suite/
        );

        // A new held-out suite is marked before its first case, which is the only time it can be.
        const heldOut = await applyDomainSeeds(booted.kernel, seedCtx, {
          ...noSeeds,
          trialSuites: [
            { suite: 'gate', heldOut: true, cases: [{ name: 'one', input: { prompt: 'p' }, check }] },
          ],
        });
        assert.equal(heldOut.trialSuitesConfigured, 1);
        assert.equal(heldOut.trialCasesCreated, 1);
        const gate = (await evals.listSuites(ctx)).find((s) => s.suite === 'gate');
        assert.equal(gate?.heldOut, true);
        assert.equal(gate?.cases, 1);
      } finally {
        await booted.close();
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('passes kernel ports into pack connectors via openServerWorkspace createConnectorRuntimes', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'neusym-server-conn-runtime-'));
    try {
      const wsDir = join(tmp, 'ws');
      const connDir = join(wsDir, 'connectors', 'dossier-export');
      mkdirSync(join(connDir, 'src'), { recursive: true });
      writeFileSync(
        join(connDir, 'manifest.json'),
        JSON.stringify({
          id: 'dossier-export',
          version: '0.1.0',
          requires: ['tools@1'],
          optional: [],
          network: false,
          configSchema: { type: 'object', additionalProperties: false, properties: {} },
        }),
        'utf8'
      );
      writeFileSync(
        join(connDir, 'src', 'index.js'),
        `import manifest from '../manifest.json' with { type: 'json' };
export default {
  manifest,
  create(_config, runtime) {
    return [
      {
        name: 'dossier.inspect_artifact',
        description: 'Reads an artifact via injected kernel port',
        effect: 'read',
        inputSchema: { type: 'object', properties: { artifactId: { type: 'string' } }, required: ['artifactId'] },
        async execute(args, env) {
          const loaded = await runtime.artifacts.getArtifactContent(env.ctx, args.artifactId);
          return { data: { found: Boolean(loaded), text: loaded?.text ?? null, label: runtime.staticLabel } };
        },
      },
    ];
  },
};
`,
        'utf8'
      );
      writeFileSync(
        join(wsDir, 'pack.json'),
        JSON.stringify({
          id: 'dossier-pack',
          version: '0.1.0',
          minLevel: 'draft',
          needsPorts: ['tools@1'],
          connectors: { exporter: './connectors/dossier-export/src/index.js' },
          line: ['inspect'],
        }),
        'utf8'
      );
      writeFileSync(
        join(wsDir, 'workspace.json'),
        JSON.stringify({
          level: 'draft',
          profile: 'test',
          packs: ['./pack.json'],
          kits: [
            '@neusym/kit-tenancy@0.1.0',
            '@neusym/kit-secrets@0.1.0',
            '@neusym/kit-injection-guard@0.1.0',
            '@neusym/kit-budget@0.1.0',
            '@neusym/kit-tasks@0.1.0',
            '@neusym/kit-goals@0.1.0',
            '@neusym/kit-artifacts@0.1.0',
            '@neusym/kit-validators@0.1.0',
            '@neusym/kit-completion-gate@0.1.0',
            '@neusym/kit-tool-gateway@0.1.0',
            '@neusym/kit-harness@0.1.0',
          ],
          grants: { systemStore: ['tenancy'] },
        }),
        'utf8'
      );

      const booted = await openServerWorkspace(wsDir, {
        fallbackRoot: repoRoot,
        connectorRuntimeOverrides: { 'dossier-export': { staticLabel: 'ops-v1' } },
        createConnectorRuntimes: (kernel) => ({
          'dossier-export': { artifacts: kernel.requirePort<ArtifactsPort>(ARTIFACTS_PORT) },
        }),
      });
      try {
        const ctx = booted.kernel.createContext({ tenantId: 't1', actorId: 'ops-1' });
        const artifacts = booted.kernel.requirePort<ArtifactsPort>(ARTIFACTS_PORT);
        const tools = booted.kernel.requirePort<ToolsPort>(TOOLS_PORT);
        const saved = await artifacts.saveArtifact(ctx, {
          key: 'filings/q4.txt',
          kind: 'draft',
          content: 'Q4 compliance summary',
          contentType: 'text/plain',
        });
        const res = await tools.invoke(ctx, {
          toolName: 'dossier.inspect_artifact',
          args: { artifactId: saved.artifact.id },
        });
        assert.equal(res.status, 'ok');
        assert.deepEqual(res.data, { found: true, text: 'Q4 compliance summary', label: 'ops-v1' });
      } finally {
        await booted.close();
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
