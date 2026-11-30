import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { POINT_CONTEXT_BUILD } from '@neusym/contract-executor';
import { PLATFORM_LEVEL_POLICY, PLATFORM_LEVEL_RULES } from '@neusym/contract-levels';
import { POINT_MEMORY_ADMIT } from '@neusym/contract-memory';
import { POINT_ACTION_AUTHORIZE } from '@neusym/contract-tools';
import { createProcessRunnerEngine } from '@neusym/engine-runner-process';
import { bootKernel } from '@neusym/kernel';
import { checkGroundedNumbers } from '@neusym/kit-evals';
import {
  computeWorkspaceDigestLock,
  loadEnginesFromProfile,
  loadKitDefinition,
  loadProfileBySpec,
  loadWorkspaceConfig,
  loadWorkspacePackManifests,
  resolveWorkspaceDomain,
} from '@neusym/loader';
import { FakeClock, SeqIdGenerator } from '@neusym/testkit';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');

describe('Declarative multi-domain YAML packs & domain-neutral runtime', () => {
  it('loads and boots a pure-YAML Legal Contract Review workspace directly via @neusym/loader + @neusym/kernel', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'neusym-legal-scenario-'));
    try {
      const wsDir = join(tmp, 'legal-workspace');
      const packDir = join(wsDir, 'packs', 'legal-review');
      mkdirSync(join(packDir, 'rules'), { recursive: true });
      mkdirSync(join(packDir, 'skills'), { recursive: true });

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
  - "@neusym/kit-ontology@0.1.0"
  - "@neusym/kit-rules@0.1.0"
  - "@neusym/kit-skills@0.1.0"
grants:
  systemStore:
    - tenancy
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
`,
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

      const lock = computeWorkspaceDigestLock({
        workspaceDir: wsDir,
        levelPolicy: PLATFORM_LEVEL_POLICY,
        fallbackDirs: [REPO_ROOT],
      });
      assert.ok(Object.keys(lock.packages).some((k) => k.startsWith('@neusym/kit-ontology@')));

      const workspace = loadWorkspaceConfig(wsDir);
      const profile = loadProfileBySpec(workspace.profile, wsDir, [REPO_ROOT]);
      const kits = await Promise.all(
        workspace.kits.map((spec) => loadKitDefinition(spec, wsDir, [REPO_ROOT]))
      );
      const packs = loadWorkspacePackManifests(wsDir, workspace.packs);
      const resolvedDomain = resolveWorkspaceDomain({
        workspaceDir: wsDir,
        workspace,
        packs,
        loadedKitIds: new Set(kits.map((k) => k.manifest.id)),
      });
      const clock = new FakeClock();
      const ids = new SeqIdGenerator();
      const loaded = await loadEnginesFromProfile({
        profile,
        level: workspace.level,
        levelPolicy: PLATFORM_LEVEL_POLICY,
        kits: kits.map((k) => k.manifest),
        fromDir: wsDir,
        fallbackDirs: [REPO_ROOT],
        clock,
        ids,
      });

      const kernel = await bootKernel({
        level: workspace.level,
        profile,
        levelRules: PLATFORM_LEVEL_RULES,
        kits,
        engines: loaded.engines,
        engineOrder: loaded.orderedPorts,
        clock,
        ids,
        kitConfigs: resolvedDomain.kitConfigs,
        grants: workspace.grants,
      });

      try {
        const ctx = kernel.createContext({ tenantId: 'law-firm-a', actorId: 'counsel-1' });

        // Skills: NDA query loads only nda-review, never litigation-hold
        const ndaCtx = await kernel.runContextPipeline(
          POINT_CONTEXT_BUILD,
          ctx,
          { query: 'Review this mutual NDA for Acme Corp' },
          []
        );
        const skillIds = ndaCtx.filter((i) => i.kind === 'skill_playbook').map((i) => i.id);
        assert.deepEqual(skillIds, ['skill:nda-review']);
        assert.ok(ndaCtx.some((i) => i.kind === 'ontology_glossary'));

        // Ontology: enforces Contract fieldTypes + allowedStatuses
        const badFact = await kernel.runGuards(POINT_MEMORY_ADMIT, ctx, {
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

        const goodFact = await kernel.runGuards(POINT_MEMORY_ADMIT, ctx, {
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
        const foreignLaw = await kernel.runGuards(POINT_ACTION_AUTHORIZE, ctx, {
          toolName: 'legal.approve_redline',
          effect: 'read',
          args: { contract: { jurisdiction: 'DE-BY', valueUsd: 10000 } },
        });
        assert.equal(foreignLaw.decision, 'require_approval');
        assert.equal(foreignLaw.code, 'LEGAL_PARTNER_REQUIRED');
      } finally {
        await kernel.stop();
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('lets non-coding runner workspaces preserve target/ and dist/ folders and exclude custom confidential patterns', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'neusym-ma-runner-'));
    try {
      const dataRoom = join(tmp, 'ma-dataroom');
      mkdirSync(join(dataRoom, 'target'), { recursive: true });
      mkdirSync(join(dataRoom, 'dist'), { recursive: true });
      writeFileSync(join(dataRoom, 'target', 'balance-sheet.txt'), 'assets=10M\n', 'utf8');
      writeFileSync(join(dataRoom, 'dist', 'waterfall.txt'), 'tier1=60%\n', 'utf8');
      writeFileSync(join(dataRoom, 'privileged-memo.txt'), 'ATTORNEY-CLIENT PRIVILEGED\n', 'utf8');

      const runner = createProcessRunnerEngine({
        testOnly: true,
        allowedMountRoots: [tmp],
        defaultExcludeDirs: [],
        defaultPatchIgnoreDirs: [],
        extraSecretFilePatterns: ['privileged-*.txt'],
        workspaces: {
          'ma-room': { baseDir: dataRoom },
        },
      });

      const res = await runner.exec({
        workspace: 'ma-room',
        command: process.execPath,
        args: [
          '-e',
          [
            "const fs = require('node:fs');",
            "const privExists = fs.existsSync('privileged-memo.txt');",
            "fs.writeFileSync('target/findings.txt', 'ok');",
            "fs.writeFileSync('dist/summary.txt', 'ready');",
            'console.log(JSON.stringify({ privExists }));',
          ].join(' '),
        ],
        extractPatch: true,
      });
      assert.equal(res.exitCode, 0, res.stderr);
      assert.deepEqual(JSON.parse(res.stdout.trim()), { privExists: false });
      const paths = (res.patches ?? []).map((p) => p.path).sort();
      assert.deepEqual(paths, ['dist/summary.txt', 'target/findings.txt']);

      // Persistent sessions also preserve target/ and dist/ when defaultPatchIgnoreDirs is []
      const session = await runner.openSession!({
        tenantId: 'deal-team',
        sessionKey: 'dd-1',
        claimEpoch: 1,
        workspace: 'ma-room',
      });
      const sessExec = await runner.execInSession!({
        tenantId: 'deal-team',
        sessionId: session.sessionId,
        claimEpoch: 1,
        command: process.execPath,
        args: ['-e', "require('node:fs').writeFileSync('target/memo.txt', 'diligence-pass');"],
      });
      assert.equal(sessExec.exitCode, 0, sessExec.stderr);
      const archive = await runner.exportSessionArchive!({
        tenantId: 'deal-team',
        sessionId: session.sessionId,
        claimEpoch: 1,
      });
      assert.ok(archive.entries.some((e) => e.path === 'target/memo.txt' && e.kind === 'file'));
      await runner.closeSession!({ tenantId: 'deal-team', sessionId: session.sessionId, claimEpoch: 1 });
      await runner.close?.();
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('grounds multi-currency figures (€, £, ¥, ₺, $) in eval turn checks', () => {
    const res = checkGroundedNumbers(
      'Contract cap is €1.25M (approx £1.05M) with deposit ₺250K.',
      [{ capEur: 1250000, capGbp: 1050000, depositTry: 250000 }]
    );
    assert.equal(res.status, 'pass', res.note);
  });
});
