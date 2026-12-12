import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { DIAGNOSTICS_PORT, type DiagnosticsPort } from '@neusym/contract-diagnostics';
import { EXECUTOR_PORT, POINT_CONTEXT_BUILD, type ExecutorPort } from '@neusym/contract-executor';
import { PLATFORM_LEVEL_POLICY } from '@neusym/contract-levels';
import { POINT_MEMORY_ADMIT } from '@neusym/contract-memory';
import { POINT_ACTION_AUTHORIZE } from '@neusym/contract-tools';
import { computeWorkspaceDigestLock } from '@neusym/loader';
import { openWorkspace, planWorkspaceDir, runCli } from '../src/index.js';

const repoRoot = resolve(import.meta.dirname, '../../../..');
const hasPolicyEngine = existsSync(join(repoRoot, 'kits/safety/policy-engine/src'));

function createLegalYamlWorkspace(rootDir: string): string {
  const wsDir = join(rootDir, 'legal-workspace');
  const packDir = join(wsDir, 'packs', 'legal-review');
  mkdirSync(join(packDir, 'rules'), { recursive: true });
  mkdirSync(join(packDir, 'skills'), { recursive: true });
  mkdirSync(join(packDir, 'triggers'), { recursive: true });
  mkdirSync(join(packDir, 'agents'), { recursive: true });
  mkdirSync(join(packDir, 'defects'), { recursive: true });
  mkdirSync(join(packDir, 'policies'), { recursive: true });

  writeFileSync(
    join(wsDir, 'workspace.yaml'),
    `level: review
profile: test
packs:
  - ./packs/legal-review/pack.yaml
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
${hasPolicyEngine ? '  - "@neusym/kit-policy-engine@0.1.0"\n' : ''}  - "@neusym/kit-ontology@0.1.0"
  - "@neusym/kit-rules@0.1.0"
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
    `id: legal-contract-review
version: 0.1.0
minLevel: review
needsPorts:
  - tools@1
  - executor@1
connectors: {}
line:
  - intake
  - review
  - approve
domain:
  ontologyFiles:
    - ./ontology.yaml
  ruleFiles:
    - ./rules/controls.yaml
  skillFiles:
    - ./skills/nda-review.md
    - ./skills/litigation-hold.md
  triggerFiles:
    - ./triggers/intake.yaml
  seeds:
    agentDefFiles:
      - ./agents/legal-analyst.md
    defectDefinitionFiles:
      - ./defects/legal-defects.yaml
${hasPolicyEngine ? '    policyRuleFiles:\n      - ./policies/legal-rebac.yaml\n' : ''}`,
    'utf8'
  );

  writeFileSync(
    join(packDir, 'ontology.yaml'),
    `strictEntityTypes: true
terms:
  - canonical: Contract
    description: Binding commercial agreement under legal review.
    aliases: [MSA, NDA]
    requiredFields: [contractId, jurisdiction, valueUsd]
    fieldTypes:
      contractId: string
      jurisdiction: string
      valueUsd: number
    allowedStatuses: [draft, redlined, executed]
    allowedRelations: [PARTY_TO, AMENDS]
`,
    'utf8'
  );

  writeFileSync(
    join(packDir, 'rules', 'controls.yaml'),
    `id: legal-controls
domain: law
rules:
  - id: require-partner-for-high-value-or-foreign-law
    point: action.authorize
    decision: require_approval
    code: LEGAL_PARTNER_REQUIRED
    reason: Contracts >= $50,000 or outside approved jurisdictions require partner sign-off.
    when:
      toolName: legal.approve_redline
      any:
        - argGte:
            contract.valueUsd: 50000
        - argNotIn:
            contract.jurisdiction: [US-DE, US-NY, UK]
`,
    'utf8'
  );

  writeFileSync(
    join(packDir, 'skills', 'nda-review.md'),
    `---
id: nda-review
workKind: legal
title: Mutual NDA Review Playbook
triggers:
  - nda
  - non-disclosure
---
1. Confirm mutual confidentiality obligations.
2. Check survival period is between 2 and 5 years.
`,
    'utf8'
  );

  writeFileSync(
    join(packDir, 'skills', 'litigation-hold.md'),
    `---
id: litigation-hold
workKind: legal
title: Litigation Hold Playbook
triggers:
  - subpoena
  - litigation
---
Preserve all custodian communications immediately.
`,
    'utf8'
  );

  writeFileSync(
    join(packDir, 'triggers', 'intake.yaml'),
    `triggers:
  - id: review-new-contract
    on: contract.uploaded
    prompt: "Review uploaded contract event {{id}} from {{source}}."
`,
    'utf8'
  );

  writeFileSync(
    join(packDir, 'agents', 'legal-analyst.md'),
    `---
name: legal-analyst
maxSteps: 6
effort: high
activate: true
---
You are a legal contract analyst. Never give ungrounded legal conclusions; cite exact clauses.
`,
    'utf8'
  );

  writeFileSync(
    join(packDir, 'defects', 'legal-defects.yaml'),
    `defectDefinitions:
  - id: missed-indemnity-cap
    title: Missed uncapped indemnification clause
    severity: high
    remediationTarget: legal-analyst
`,
    'utf8'
  );

  writeFileSync(
    join(packDir, 'policies', 'legal-rebac.yaml'),
    `policyRules:
  - id: deny-intern-redline-approval
    resourceType: tool
    resource: legal.approve_redline
    relation: read
    actorId: intern-1
    effect: deny
`,
    'utf8'
  );

  return wsDir;
}

describe('@neusym/cli declarative YAML domain packs', () => {
  it('plans, digest-locks, and boots a pure-YAML Legal Contract Review workspace with zero custom kits', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'neusym-cli-legal-pack-'));
    try {
      const wsDir = createLegalYamlWorkspace(tmp);

      const planned = await planWorkspaceDir(wsDir, repoRoot);
      assert.equal(planned.level, 'review');
      assert.ok(planned.kits.includes('ontology'));
      assert.ok(planned.kits.includes('rules'));
      assert.ok(planned.kits.includes('skills'));

      const cliPlan = await runCli(['plan', wsDir], repoRoot);
      assert.equal(cliPlan.exitCode, 0, cliPlan.stdout);

      const lock = computeWorkspaceDigestLock({
        workspaceDir: wsDir,
        levelPolicy: PLATFORM_LEVEL_POLICY,
        fallbackDirs: [repoRoot],
      });
      assert.ok(Object.keys(lock.packages).some((k) => k.startsWith('@neusym/kit-ontology@')));

      const session = await openWorkspace(wsDir, { fallbackRoot: repoRoot, tenantId: 'law-firm-a' });
      try {
        const ctx = session.newContext({ actorId: 'counsel-1' });

        // Skills: NDA query loads only nda-review, never litigation-hold
        const ndaCtx = await session.kernel.runContextPipeline(
          POINT_CONTEXT_BUILD,
          ctx,
          { query: 'Review this mutual NDA for Acme Corp' },
          []
        );
        const skillIds = ndaCtx.filter((i) => i.kind === 'skill_playbook').map((i) => i.id);
        assert.deepEqual(skillIds, ['skill:nda-review']);
        assert.ok(ndaCtx.some((i) => i.kind === 'ontology_glossary'));

        // Ontology: enforces Contract fieldTypes + allowedStatuses
        const badFact = await session.kernel.runGuards(POINT_MEMORY_ADMIT, ctx, {
          claimId: 'c1',
          source: 'review',
          content: {
            entityType: 'NDA',
            contractId: 'C-10',
            jurisdiction: 'US-NY',
            valueUsd: 'fifty-k',
            status: 'draft',
          },
        });
        assert.equal(badFact.code, 'ONTOLOGY_INVALID_FIELD_TYPE');

        const goodFact = await session.kernel.runGuards(POINT_MEMORY_ADMIT, ctx, {
          claimId: 'c2',
          source: 'review',
          content: {
            entityType: 'NDA',
            contractId: 'C-10',
            jurisdiction: 'US-NY',
            valueUsd: 25000,
            status: 'draft',
          },
        });
        assert.equal(goodFact.decision, 'allow');

        // Rules: dotted path valueUsd >= 50000 or non-standard jurisdiction requires partner approval
        const foreignLaw = await session.kernel.runGuards(POINT_ACTION_AUTHORIZE, ctx, {
          toolName: 'legal.approve_redline',
          effect: 'read',
          args: { contract: { jurisdiction: 'DE-BY', valueUsd: 10000 } },
        });
        assert.equal(foreignLaw.decision, 'require_approval');
        assert.equal(foreignLaw.code, 'LEGAL_PARTNER_REQUIRED');

        // Seeded ReBAC policy denies intern-1 (when Enterprise policy-engine kit is present)
        if (hasPolicyEngine) {
          const internCtx = session.newContext({ actorId: 'intern-1' });
          const internDecision = await session.kernel.runGuards(POINT_ACTION_AUTHORIZE, internCtx, {
            toolName: 'legal.approve_redline',
            effect: 'read',
            args: { contract: { jurisdiction: 'US-DE', valueUsd: 5000 } },
          });
          assert.equal(internDecision.decision, 'deny');
          assert.equal(internDecision.code, 'POLICY_DENY');
        }

        // Seeded agentDef (from Markdown frontmatter) and defectDefinitions are active
        const executor = session.port<ExecutorPort>(EXECUTOR_PORT)!;
        const activeAgent = await executor.getActiveAgentDef!(ctx, 'legal-analyst');
        assert.equal(activeAgent?.agentDefId, 'legal-analyst@v1');
        const def = await executor.getAgentDef!(ctx, 'legal-analyst@v1');
        assert.match(def?.instructions ?? '', /legal contract analyst/i);
        assert.equal(def?.effort, 'high');

        const diagnostics = session.port<DiagnosticsPort>(DIAGNOSTICS_PORT)!;
        const defects = await diagnostics.listDefectDefinitions!(ctx);
        assert.deepEqual(
          defects.map((d) => d.id),
          ['missed-indemnity-cap']
        );
      } finally {
        await session.close();
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('supports YAML --model-turns scripts and --agent-def / --role / --goal routing with runCli', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'neusym-cli-yaml-turns-'));
    try {
      const wsDir = createLegalYamlWorkspace(tmp);
      const turnsFile = join(tmp, 'turns.yaml');
      writeFileSync(
        turnsFile,
        `- text: "NDA review complete: mutual obligations verified."
`,
        'utf8'
      );

      const res = await runCli(
        [
          'run',
          wsDir,
          'Review this mutual NDA',
          '--agent-def',
          'legal-analyst@v1',
          '--role',
          'legal-reviewer',
          '--goal',
          'goal-q4',
          '--model-turns',
          turnsFile,
          '--json',
        ],
        repoRoot
      );
      assert.equal(res.exitCode, 0, res.stdout);
      const parsed = JSON.parse(res.stdout) as { task?: { agentDefId?: string; workerRole?: string; goalId?: string; output?: string } };
      assert.equal(parsed.task?.agentDefId, 'legal-analyst@v1');
      assert.equal(parsed.task?.workerRole, 'legal-reviewer');
      assert.equal(parsed.task?.goalId, 'goal-q4');
      assert.match(parsed.task?.output ?? '', /NDA review complete/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
