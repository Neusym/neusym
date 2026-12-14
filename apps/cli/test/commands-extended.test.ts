import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { A2A_DELEGATE_TOOL, A2A_PORT, type A2aPort } from '@neusym/contract-a2a';
import { APPROVALS_PORT, type ApprovalsPort } from '@neusym/contract-approvals';
import { BLACKBOARD_PORT, type BlackboardPort } from '@neusym/contract-blackboard';
import { CHOICES_PORT, type ChoicesPort } from '@neusym/contract-choices';
import { GRANTS_PORT, type GrantsPort } from '@neusym/contract-grants';
import { MEMORY_PORT, type MemoryClaimRecord, type MemoryPort } from '@neusym/contract-memory';
import { PROPOSALS_PORT, type ProposalRecord } from '@neusym/contract-proposals';
import { RELEASES_PORT, type ReleaseRecord, type ReleasesPort } from '@neusym/contract-releases';
import { computeReviewBindingHash } from '@neusym/contract-review';
import { SAGA_PORT, type SagaPort } from '@neusym/contract-saga';
import { TOOLS_PORT, type ToolsPort } from '@neusym/contract-tools';
import { sha256Hex, stableJson } from '@neusym/sdk';
import { executeCommand, openWorkspace, runCli } from '../src/index.js';

const repoRoot = resolve(import.meta.dirname, '../../../..');
const hasProposalsAndReleases =
  existsSync(join(repoRoot, 'kits/assurance/proposals/src')) &&
  existsSync(join(repoRoot, 'kits/assurance/release-manager/src'));
const hasSimulationKit = existsSync(join(repoRoot, 'kits/reasoning/simulation/src'));
const hasSagaKit = existsSync(join(repoRoot, 'kits/runtime/saga/src'));
const hasA2aBridgeKit = existsSync(join(repoRoot, 'kits/collaboration/a2a-bridge/src'));

function createWorkspace(config: Record<string, unknown>): string {
  const dir = mkdtempSync(join(tmpdir(), 'neusym-cli-ext-'));
  writeFileSync(join(dir, 'workspace.json'), JSON.stringify(config, null, 2));
  return dir;
}

describe('@neusym/cli extended commands (proposals, releases, memory, kill-switch, simulate)', () => {
  it('controls tenant kill-switch via status, on, and off', async () => {
    const dir = createWorkspace({
      level: 'review',
      profile: 'test',
      kits: [
        '@neusym/kit-tenancy@0.1.0',
        '@neusym/kit-secrets@0.1.0',
        '@neusym/kit-injection-guard@0.1.0',
        '@neusym/kit-budget@0.1.0',
        '@neusym/kit-tasks@0.1.0',
        '@neusym/kit-intake@0.1.0',
        '@neusym/kit-tool-gateway@0.1.0',
        '@neusym/kit-harness@0.1.0',
      ],
      grants: { systemStore: ['tenancy'] },
    });
    const session = await openWorkspace(dir, { fallbackRoot: repoRoot, env: {}, runtimeOverrides: { model: { turns: [] } } });
    try {
      const initial = JSON.parse((await executeCommand(session, 'kill-switch', ['--json'], 'status')).stdout) as {
        enabled: boolean;
      };
      assert.equal(initial.enabled, false);

      await assert.rejects(() => executeCommand(session, 'kill-switch', [], 'on'), /--as <actorId>/);

      const enabled = await executeCommand(session, 'kill-switch', ['--as', 'ops-1', '--reason', 'spend spike'], 'on');
      assert.match(enabled.stdout, /ENABLED/);
      assert.match(enabled.stdout, /spend spike/);

      const afterOn = JSON.parse((await executeCommand(session, 'kill-switch', ['--json'], 'status')).stdout) as {
        enabled: boolean;
      };
      assert.equal(afterOn.enabled, true);

      const disabled = await executeCommand(session, 'kill-switch', ['--as', 'ops-1', '--reason', 'cleared'], 'off');
      assert.match(disabled.stdout, /disabled/);

      const cliRes = await runCli(['kill-switch', 'status', dir, '--json'], repoRoot);
      assert.equal(cliRes.exitCode, 0);
      assert.equal((JSON.parse(cliRes.stdout) as { enabled: boolean }).enabled, false);
    } finally {
      await session.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('lists, verifies, exports, and invalidates memory claims via neusym memory', async () => {
    const dir = createWorkspace({
      level: 'review',
      profile: 'test',
      kits: [
        '@neusym/kit-tenancy@0.1.0',
        '@neusym/kit-secrets@0.1.0',
        '@neusym/kit-injection-guard@0.1.0',
        '@neusym/kit-budget@0.1.0',
        '@neusym/kit-tasks@0.1.0',
        '@neusym/kit-intake@0.1.0',
        '@neusym/kit-tool-gateway@0.1.0',
        '@neusym/kit-harness@0.1.0',
        '@neusym/kit-memory@0.1.0',
      ],
      grants: { systemStore: ['tenancy'] },
    });
    const session = await openWorkspace(dir, { fallbackRoot: repoRoot, env: {}, runtimeOverrides: { model: { turns: [] } } });
    try {
      const memory = session.port<MemoryPort>(MEMORY_PORT)!;
      const ctx = session.newContext({ actorId: 'reviewer-1' });
      const admitted = await memory.admitClaim(ctx, {
        id: 'claim-1',
        kind: 'fact',
        title: 'Rollout policy',
        content: { rule: 'Always verify held-out suites before promotion.' },
        source: 'manual:note',
      });
      assert.equal(admitted.admitted, true);

      const listed = JSON.parse(
        (await executeCommand(session, 'memory', ['--status', 'candidate', '--kind', 'fact', '--json'], 'claims')).stdout
      ) as MemoryClaimRecord[];
      assert.deepEqual(
        listed.map((c) => c.id),
        ['claim-1']
      );

      await assert.rejects(() => executeCommand(session, 'memory', ['claim-1'], 'verify'), /--as <actorId>/);

      const verified = JSON.parse(
        (await executeCommand(session, 'memory', ['claim-1', '--as', 'reviewer-1', '--json'], 'verify')).stdout
      ) as { claim: MemoryClaimRecord };
      assert.equal(verified.claim.status, 'verified');

      const md = await executeCommand(session, 'memory', ['--as', 'reviewer-1'], 'export');
      assert.match(md.stdout, /claim-1/);
      assert.match(md.stdout, /\[verified\]/);

      const invalidated = JSON.parse(
        (
          await executeCommand(
            session,
            'memory',
            ['claim-1', '--as', 'reviewer-1', '--reason', 'superseded', '--json'],
            'invalidate'
          )
        ).stdout
      ) as { claim: MemoryClaimRecord };
      assert.equal(invalidated.claim.status, 'invalidated');
    } finally {
      await session.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it(
    'drafts, lists, inspects, and rejects proposals and evaluates, promotes, and rolls back releases',
    { skip: !hasProposalsAndReleases && 'EE proposals/release-manager kits not present in OSS checkout' },
    async () => {
    const dir = createWorkspace({
      level: 'review',
      profile: 'test',
      kits: [
        '@neusym/kit-tenancy@0.1.0',
        '@neusym/kit-secrets@0.1.0',
        '@neusym/kit-injection-guard@0.1.0',
        '@neusym/kit-budget@0.1.0',
        '@neusym/kit-tasks@0.1.0',
        '@neusym/kit-intake@0.1.0',
        '@neusym/kit-tool-gateway@0.1.0',
        '@neusym/kit-harness@0.1.0',
        '@neusym/kit-diagnostics@0.1.0',
        '@neusym/kit-evals@0.1.0',
        '@neusym/kit-release-manager@0.1.0',
        '@neusym/kit-proposals@0.1.0',
      ],
      grants: { systemStore: ['tenancy'] },
      kitConfigs: {
        proposals: { heldOutSuite: 'held-gate' },
      },
    });
    const draftTurn = (instructions: string) => (request: { messages: { content: string }[] }) => {
      const data = JSON.parse(request.messages[1]!.content) as { corrections: { sourceId: string }[] };
      return {
        modelId: 'scripted-v1',
        structured: {
          instructions,
          addressed: data.corrections.map((c) => ({ sourceId: c.sourceId, rationale: 'Added explicit status rule.' })),
        },
        toolCalls: [],
        usage: { inputTokens: 120, outputTokens: 40, costUsd: 0.001 },
        finishReason: 'stop',
      };
    };
    const session = await openWorkspace(dir, {
      fallbackRoot: repoRoot,
      env: {},
      runtimeOverrides: {
        model: {
          turns: [
            // Turn 1: live baseline run (rated down with correction)
            { text: 'Missing status details.' },
            // Turn 2: live run captured into held-out suite
            { text: 'Status: healthy.' },
            // Turn 3: proposals draft call
            draftTurn('Answer clearly and always include the exact status.'),
            // Turn 4: held-out eval replay during proposals draft
            { text: 'Status: healthy.' },
            // Turn 5: explicit releases evaluate call
            { text: 'Status: healthy.' },
            // Turn 6: evaluation of the canary candidate
            { text: 'Status: healthy.' },
          ],
        },
      },
    });
    try {
      // Seed active definition + bootstrap release
      const releases = session.port<ReleasesPort>(RELEASES_PORT)!;
      assert.ok(session.port(PROPOSALS_PORT));
      const executor = session.kernel.requirePort<{
        registerAgentDef: (
          ctx: ReturnType<typeof session.newContext>,
          input: { name: string; instructions: string; activate?: boolean }
        ) => Promise<{ id: string }>;
        setActiveAgentDef: (
          ctx: ReturnType<typeof session.newContext>,
          input: { name: string; agentDefId: string }
        ) => Promise<unknown>;
      }>('executor@1');
      const setupCtx = session.newContext({ actorId: 'ops-1' });
      const baseDef = await executor.registerAgentDef(setupCtx, {
        name: 'assistant',
        instructions: 'Answer questions concisely.',
        activate: true,
      });
      await executor.setActiveAgentDef(setupCtx, { name: 'assistant', agentDefId: baseDef.id });
      const baseRelease = await releases.createCandidate(setupCtx, {
        name: 'assistant',
        agentDefId: baseDef.id,
      });
      await executeCommand(session, 'releases', [baseRelease.id, '--as', 'ops-1', '--bootstrap'], 'promote');

      // Run 1: rated down with correction
      const badRun = JSON.parse((await executeCommand(session, 'run', ['Check service status', '--json'])).stdout) as {
        runId: string;
      };
      await executeCommand(session, 'feedback', [
        badRun.runId,
        'down',
        '--correction',
        'Always include the exact status.',
      ]);

      // Run 2: captured into held-out suite
      const goodRun = JSON.parse((await executeCommand(session, 'run', ['Verify health', '--json'])).stdout) as {
        runId: string;
      };
      await executeCommand(
        session,
        'eval',
        ['--suite', 'held-gate', '--run', goodRun.runId, '--held-out', '--expect-includes', 'healthy'],
        'capture'
      );

      // Draft a proposal via CLI
      const drafted = JSON.parse(
        (await executeCommand(session, 'proposals', ['assistant', '--as', 'ops-1', '--json'], 'draft')).stdout
      ) as { proposal: ProposalRecord };
      assert.equal(drafted.proposal.state, 'evaluated');
      assert.ok(drafted.proposal.releaseId);

      // List & inspect proposals via CLI
      const listedProposals = await executeCommand(session, 'proposals', ['--agent-def', 'assistant'], 'list');
      assert.match(listedProposals.stdout, new RegExp(drafted.proposal.id));
      const gotProposal = await executeCommand(session, 'proposals', [drafted.proposal.id], 'get');
      assert.match(gotProposal.stdout, /diff \(\d+ line\(s\)\):/);

      // Evaluate, promote, and roll back the candidate release via CLI
      const evaluated = JSON.parse(
        (
          await executeCommand(
            session,
            'releases',
            [drafted.proposal.releaseId, '--suite', 'held-gate', '--json'],
            'evaluate'
          )
        ).stdout
      ) as { release: ReleaseRecord };
      assert.equal(evaluated.release.gate?.passed, true);

      const promoted = JSON.parse(
        (await executeCommand(session, 'releases', [drafted.proposal.releaseId, '--as', 'ops-1', '--json'], 'promote'))
          .stdout
      ) as { release: ReleaseRecord };
      assert.equal(promoted.release.state, 'active');

      const rolled = JSON.parse(
        (
          await executeCommand(
            session,
            'releases',
            ['--as', 'ops-1', '--name', 'assistant', '--reason', 'canary check', '--json'],
            'rollback'
          )
        ).stdout
      ) as { release: ReleaseRecord };
      assert.equal(rolled.release.id, baseRelease.id);
      assert.equal(rolled.release.state, 'active');

      const listedReleases = await executeCommand(session, 'releases', ['--name', 'assistant'], 'list');
      assert.match(listedReleases.stdout, new RegExp(baseRelease.id));

      // A canary through the CLI: started on an evaluated candidate, inspected and stopped by name.
      const canaryDef = await executor.registerAgentDef(setupCtx, { name: 'assistant', instructions: 'Answer with the exact status.' });
      const canaryCandidate = await releases.createCandidate(setupCtx, { name: 'assistant', agentDefId: canaryDef.id });
      await executeCommand(session, 'releases', [canaryCandidate.id, '--suite', 'held-gate'], 'evaluate');
      await assert.rejects(() => executeCommand(session, 'releases', ['start', canaryCandidate.id], 'canary'), /--as <actorId>/);
      const started = JSON.parse(
        (
          await executeCommand(
            session,
            'releases',
            ['start', canaryCandidate.id, '--as', 'ops-1', '--stages', '10,100', '--min-samples', '5', '--json'],
            'canary'
          )
        ).stdout
      ) as { release: ReleaseRecord };
      assert.deepEqual([started.release.state, started.release.canary?.currentStagePercent], ['canary', 10]);
      assert.match((await executeCommand(session, 'releases', ['status', 'assistant'], 'canary')).stdout, /canary stage 1: 10%/);
      const stopped = JSON.parse(
        (await executeCommand(session, 'releases', ['abort', 'assistant', '--as', 'ops-1', '--reason', 'error budget', '--json'], 'canary'))
          .stdout
      ) as { release: ReleaseRecord };
      assert.equal(stopped.release.state, 'rolled_back');
      await assert.rejects(() => executeCommand(session, 'releases', ['status', 'assistant'], 'canary'), /no release in canary/);
    } finally {
      await session.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it(
    'rejects an open proposal via neusym proposals reject',
    { skip: !hasProposalsAndReleases && 'EE proposals/release-manager kits not present in OSS checkout' },
    async () => {
    const dir = createWorkspace({
      level: 'review',
      profile: 'test',
      kits: [
        '@neusym/kit-tenancy@0.1.0',
        '@neusym/kit-secrets@0.1.0',
        '@neusym/kit-injection-guard@0.1.0',
        '@neusym/kit-budget@0.1.0',
        '@neusym/kit-tasks@0.1.0',
        '@neusym/kit-intake@0.1.0',
        '@neusym/kit-tool-gateway@0.1.0',
        '@neusym/kit-harness@0.1.0',
        '@neusym/kit-diagnostics@0.1.0',
        '@neusym/kit-evals@0.1.0',
        '@neusym/kit-release-manager@0.1.0',
        '@neusym/kit-proposals@0.1.0',
      ],
      grants: { systemStore: ['tenancy'] },
      kitConfigs: {
        proposals: { heldOutSuite: 'held-gate' },
      },
    });
    const session = await openWorkspace(dir, {
      fallbackRoot: repoRoot,
      env: {},
      runtimeOverrides: {
        model: {
          turns: [
            { text: 'Weak answer.' },
            { text: 'Good answer.' },
            (request: { messages: { content: string }[] }) => {
              const data = JSON.parse(request.messages[1]!.content) as { corrections: { sourceId: string }[] };
              return {
                modelId: 'scripted-v1',
                structured: {
                  instructions: 'Give detailed answers with citations.',
                  addressed: data.corrections.map((c) => ({ sourceId: c.sourceId, rationale: 'Added citations rule.' })),
                },
                toolCalls: [],
                usage: { inputTokens: 100, outputTokens: 30, costUsd: 0.001 },
                finishReason: 'stop',
              };
            },
            { text: 'Good answer.' },
          ],
        },
      },
    });
    try {
      const executor = session.kernel.requirePort<{
        registerAgentDef: (
          ctx: ReturnType<typeof session.newContext>,
          input: { name: string; instructions: string; activate?: boolean }
        ) => Promise<{ id: string }>;
        setActiveAgentDef: (
          ctx: ReturnType<typeof session.newContext>,
          input: { name: string; agentDefId: string }
        ) => Promise<unknown>;
      }>('executor@1');
      const setupCtx = session.newContext({ actorId: 'ops-1' });
      const def = await executor.registerAgentDef(setupCtx, {
        name: 'assistant',
        instructions: 'Give short answers.',
        activate: true,
      });
      await executor.setActiveAgentDef(setupCtx, { name: 'assistant', agentDefId: def.id });
      const r1 = JSON.parse((await executeCommand(session, 'run', ['Prompt 1', '--json'])).stdout) as { runId: string };
      await executeCommand(session, 'feedback', [r1.runId, 'down', '--correction', 'Add citations.']);
      const r2 = JSON.parse((await executeCommand(session, 'run', ['Prompt 2', '--json'])).stdout) as { runId: string };
      await executeCommand(
        session,
        'eval',
        ['--suite', 'held-gate', '--run', r2.runId, '--held-out', '--expect-includes', 'Good'],
        'capture'
      );

      const drafted = JSON.parse(
        (await executeCommand(session, 'proposals', ['assistant', '--as', 'ops-1', '--json'], 'draft')).stdout
      ) as { proposal: ProposalRecord };

      const rejected = JSON.parse(
        (
          await executeCommand(
            session,
            'proposals',
            [drafted.proposal.id, '--as', 'reviewer-2', '--reason', 'too verbose', '--json'],
            'reject'
          )
        ).stdout
      ) as { proposal: ProposalRecord };
      assert.equal(rejected.proposal.state, 'rejected');
      assert.equal(rejected.proposal.decidedBy, 'reviewer-2');
    } finally {
      await session.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it(
    'runs dry-run candidate simulation from JSON file and fetches recorded simulation via neusym simulate',
    { skip: !hasSimulationKit && 'EE simulation kit not present in OSS checkout' },
    async () => {
    const dir = createWorkspace({
      level: 'draft',
      profile: 'test',
      kits: [
        '@neusym/kit-tenancy@0.1.0',
        '@neusym/kit-secrets@0.1.0',
        '@neusym/kit-injection-guard@0.1.0',
        '@neusym/kit-budget@0.1.0',
        '@neusym/kit-tasks@0.1.0',
        '@neusym/kit-intake@0.1.0',
        '@neusym/kit-tool-gateway@0.1.0',
        '@neusym/kit-harness@0.1.0',
        '@neusym/kit-goals@0.1.0',
        '@neusym/kit-artifacts@0.1.0',
        '@neusym/kit-validators@0.1.0',
        '@neusym/kit-completion-gate@0.1.0',
        '@neusym/kit-simulation@0.1.0',
      ],
      grants: { systemStore: ['tenancy'] },
    });
    const session = await openWorkspace(dir, { fallbackRoot: repoRoot, env: {}, runtimeOverrides: { model: { turns: [] } } });
    try {
      const tools = session.port<ToolsPort>(TOOLS_PORT)!;
      let liveWrites = 0;
      tools.registerTool({
        name: 'draft.write_note',
        description: 'Writes a draft note',
        effect: 'draft',
        inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
        execute() {
          liveWrites++;
          return { data: { ok: true } };
        },
      });

      const candidatesPath = join(dir, 'candidates.json');
      writeFileSync(
        candidatesPath,
        JSON.stringify([
          {
            id: 'cand-safe',
            label: 'Dry-run draft note',
            actions: [{ toolName: 'draft.write_note', args: { text: 'hello' } }],
          },
        ])
      );

      const res = await executeCommand(session, 'simulate', ['--file', candidatesPath, '--id', 'sim-cli-1', '--as', 'ops-1']);
      assert.equal(res.exitCode, 0);
      assert.match(res.stdout, /simulation sim-cli-1: recommended=cand-safe/);
      assert.equal(liveWrites, 0, 'simulation must never execute live writes');

      const fetched = JSON.parse((await executeCommand(session, 'simulate', ['--get', 'sim-cli-1', '--json'])).stdout) as {
        id: string;
        liveSideEffectsExecuted: number;
      };
      assert.equal(fetched.id, 'sim-cli-1');
      assert.equal(fetched.liveSideEffectsExecuted, 0);
    } finally {
      await session.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('prunes old tasks, feedback, eval recordings, and events per tenant via neusym retention prune while keeping summaries and audit intact', async () => {
    const dir = createWorkspace({
      level: 'commit',
      profile: 'test',
      kits: [
        '@neusym/kit-tenancy@0.1.0',
        '@neusym/kit-secrets@0.1.0',
        '@neusym/kit-injection-guard@0.1.0',
        '@neusym/kit-budget@0.1.0',
        '@neusym/kit-tasks@0.1.0',
        '@neusym/kit-intake@0.1.0',
        '@neusym/kit-tool-gateway@0.1.0',
        '@neusym/kit-harness@0.1.0',
        '@neusym/kit-observability@0.1.0',
        '@neusym/kit-diagnostics@0.1.0',
        '@neusym/kit-evals@0.1.0',
        '@neusym/kit-goals@0.1.0',
        '@neusym/kit-artifacts@0.1.0',
        '@neusym/kit-validators@0.1.0',
        '@neusym/kit-completion-gate@0.1.0',
        '@neusym/kit-action-gate@0.1.0',
        '@neusym/kit-operation-journal@0.1.0',
        '@neusym/kit-audit-ledger@0.1.0',
        '@neusym/kit-approvals@0.1.0',
      ],
      grants: { systemStore: ['tenancy'] },
    });
    let nowMs = Date.parse('2026-01-01T00:00:00.000Z');
    const clock = { nowMs: () => nowMs, nowIso: () => new Date(nowMs).toISOString() };
    const session = await openWorkspace(dir, {
      fallbackRoot: repoRoot,
      env: {},
      clock,
      runtimeOverrides: {
        model: {
          turns: [{ text: 'First answer.' }, { text: 'Recent answer.' }],
        },
      },
    });
    try {
      const first = JSON.parse((await executeCommand(session, 'run', ['Old task prompt', '--json'])).stdout) as {
        taskId: string;
        runId: string;
      };
      await executeCommand(session, 'feedback', [first.runId, 'down', '--comment', 'old note']);
      await session.flushEvents();

      const auditBefore = JSON.parse((await executeCommand(session, 'audit', ['--json'], 'verify')).stdout) as {
        verification: { valid: boolean; count: number };
      };
      assert.equal(auditBefore.verification.valid, true);
      assert.ok(auditBefore.verification.count > 0);

      // Advance 20 days and run a recent task
      nowMs += 20 * 24 * 60 * 60 * 1000;
      const recent = JSON.parse((await executeCommand(session, 'run', ['Recent task prompt', '--json'])).stdout) as {
        taskId: string;
        runId: string;
      };
      await executeCommand(session, 'feedback', [recent.runId, 'up', '--comment', 'fresh note']);
      await session.flushEvents();

      const pruned = JSON.parse(
        (await executeCommand(session, 'retention', ['--days', '10', '--json'], 'prune')).stdout
      ) as {
        tenantId: string;
        tasks: { removedTasks: number; removedRuns: number; keptTasks: number };
        feedback: { removed: number; kept: number };
        evals: { removed: number; kept: number };
        events: { removed: number; kept: number };
      };
      assert.equal(pruned.tasks.removedTasks, 1);
      assert.equal(pruned.tasks.removedRuns, 1);
      assert.equal(pruned.tasks.keptTasks, 1);
      assert.equal(pruned.feedback.removed, 1);
      assert.equal(pruned.feedback.kept, 1);
      assert.ok(pruned.events.removed > 0, 'expected old events to be pruned');
      assert.ok(pruned.events.kept > 0, 'expected recent events to remain');

      // Run summaries and audit-ledger chain remain intact after pruning
      const runsAfter = JSON.parse((await executeCommand(session, 'runs', ['--json'])).stdout) as { runId: string }[];
      assert.ok(
        runsAfter.some((r) => r.runId === first.runId),
        'diagnostics summary for pruned task must stay intact'
      );
      const auditAfter = JSON.parse((await executeCommand(session, 'audit', ['--json'], 'verify')).stdout) as {
        verification: { valid: boolean; count: number };
      };
      assert.equal(auditAfter.verification.valid, true);
      assert.ok(auditAfter.verification.count >= auditBefore.verification.count);
    } finally {
      await session.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('F6.3: supports run --procedure-input, defects, grants, budget, blackboard, goals, plans, and eval trial subcommands', async () => {
    const dir = createWorkspace({
      level: 'execute',
      profile: 'test',
      kits: [
        '@neusym/kit-tenancy@0.1.0',
        '@neusym/kit-secrets@0.1.0',
        '@neusym/kit-injection-guard@0.1.0',
        '@neusym/kit-budget@0.1.0',
        '@neusym/kit-tasks@0.1.0',
        '@neusym/kit-intake@0.1.0',
        '@neusym/kit-goals@0.1.0',
        '@neusym/kit-artifacts@0.1.0',
        '@neusym/kit-validators@0.1.0',
        '@neusym/kit-completion-gate@0.1.0',
        '@neusym/kit-scheduler@0.1.0',
        '@neusym/kit-planner@0.1.0',
        '@neusym/kit-blackboard@0.1.0',
        '@neusym/kit-tool-gateway@0.1.0',
        '@neusym/kit-harness@0.1.0',
        '@neusym/kit-skills@0.1.0',
        '@neusym/kit-diagnostics@0.1.0',
        '@neusym/kit-evals@0.1.0',
        '@neusym/kit-action-gate@0.1.0',
        '@neusym/kit-operation-journal@0.1.0',
        '@neusym/kit-audit-ledger@0.1.0',
      ],
      grants: { systemStore: ['tenancy'], contextIssuer: ['scheduler'] },
      kitConfigs: {
        tasks: { allowedCreateRoles: ['default', 'eval-worker'] },
        evals: { trialRole: 'eval-worker' },
      },
    });

    const procFile = join(dir, 'proc-input.yaml');
    writeFileSync(procFile, 'shardId: s-42\npaths:\n  - src/core\n', 'utf8');

    const planFile = join(dir, 'plan.yaml');
    writeFileSync(
      planFile,
      `steps:
  - id: step-1
    title: Prepare shard
    prompt: Run shard prep
    procedureInput:
      shardId: s-99
`,
      'utf8'
    );

    const session = await openWorkspace(dir, {
      fallbackRoot: repoRoot,
      env: {},
      runtimeOverrides: {
        model: {
          turns: [{ text: 'Handled inline procedure input.' }, { text: 'Handled YAML file procedure input.' }],
        },
      },
    });

    try {
      // 1. neusym run --procedure-input (inline JSON & @path.yaml)
      const inlineRun = JSON.parse(
        (
          await executeCommand(session, 'run', [
            'Execute with inline input',
            '--procedure-input',
            '{"batch":7}',
            '--json',
          ])
        ).stdout
      ) as { task: { id: string; procedureInput?: Record<string, unknown> }; runId: string };
      assert.deepEqual(inlineRun.task.procedureInput, { batch: 7 });

      const fileRun = JSON.parse(
        (
          await executeCommand(session, 'run', [
            'Execute with file input',
            '--procedure-input',
            `@${procFile}`,
            '--json',
          ])
        ).stdout
      ) as { task: { procedureInput?: Record<string, unknown> } };
      assert.deepEqual(fileRun.task.procedureInput, { shardId: 's-42', paths: ['src/core'] });

      // 2. neusym defects define | tag | list
      const defRes = JSON.parse(
        (
          await executeCommand(
            session,
            'defects',
            ['missing-check', '--title', 'Missing boundary check', '--severity', 'high', '--json'],
            'define'
          )
        ).stdout
      ) as { id: string };
      assert.equal(defRes.id, 'missing-check');

      const tagRes = JSON.parse(
        (
          await executeCommand(
            session,
            'defects',
            [inlineRun.runId, 'missing-check', '--source', 'verifier', '--summary', 'Skipped check', '--json'],
            'tag'
          )
        ).stdout
      ) as { defectId: string };
      assert.equal(tagRes.defectId, 'missing-check');

      const listedDefs = JSON.parse(
        (await executeCommand(session, 'defects', ['--definitions', '--json'], 'list')).stdout
      ) as { id: string }[];
      assert.deepEqual(listedDefs.map((d) => d.id), ['missing-check']);

      const listedTags = JSON.parse(
        (await executeCommand(session, 'defects', ['--run', inlineRun.runId, '--json'], 'list')).stdout
      ) as { defectId: string }[];
      assert.equal(listedTags.length, 1);

      // 3. neusym grants issue | seal | list | revoke | unseal
      const issuedGrant = JSON.parse(
        (
          await executeCommand(
            session,
            'grants',
            ['--id', 'g-cli-1', '--tool', 'ops.write', '--effect', 'execute', '--json'],
            'issue'
          )
        ).stdout
      ) as { id: string; status: string };
      assert.equal(issuedGrant.id, 'g-cli-1');
      assert.equal(issuedGrant.status, 'active');

      const issuedSeal = JSON.parse(
        (
          await executeCommand(
            session,
            'grants',
            ['--id', 's-cli-1', '--work-kind', 'sync', '--tool', 'ops.sync', '--effect', 'execute', '--json'],
            'seal'
          )
        ).stdout
      ) as { id: string; active: boolean };
      assert.equal(issuedSeal.active, true);

      const grantsAndSeals = JSON.parse(
        (await executeCommand(session, 'grants', ['--seals', '--json'], 'list')).stdout
      ) as { grants: unknown[]; standingSeals: unknown[] };
      assert.equal(grantsAndSeals.grants.length, 1);
      assert.equal(grantsAndSeals.standingSeals.length, 1);

      await executeCommand(session, 'grants', ['g-cli-1', '--as', 'ops-1'], 'revoke');
      await executeCommand(session, 'grants', ['s-cli-1', '--as', 'ops-1'], 'unseal');

      // 4. neusym budget set | status
      const setLedger = JSON.parse(
        (
          await executeCommand(
            session,
            'budget',
            ['--scope', 'scope-cli-1', '--max-cost', '12.5', '--max-tokens', '5000', '--max-steps', '10', '--json'],
            'set'
          )
        ).stdout
      ) as { limits: { maxCostUsd: number; maxTokens: number } };
      assert.equal(setLedger.limits.maxCostUsd, 12.5);
      // With no limit flag the scope would become unlimited: refused.
      await assert.rejects(
        () => executeCommand(session, 'budget', ['--scope', 'scope-cli-1'], 'set'),
        /at least one of --max-cost/
      );

      const statusLedger = JSON.parse(
        (await executeCommand(session, 'budget', ['--scope', 'scope-cli-1', '--json'], 'status')).stdout
      ) as { scopeId: string };
      assert.equal(statusLedger.scopeId, 'scope-cli-1');

      // 5. neusym blackboard leases
      const bbLeases = JSON.parse(
        (await executeCommand(session, 'blackboard', ['--scope', 'ws:main', '--json'], 'leases')).stdout
      ) as unknown[];
      assert.equal(bbLeases.length, 0);

      // 6. neusym goals create | list | get & neusym plans create | list | get | status
      const createdGoal = JSON.parse(
        (
          await executeCommand(
            session,
            'goals',
            ['--title', 'Ship CLI Plan', '--kind', 'finite', '--no-evidence', '--label', 'kind=feature', '--label', 'size=team', '--json'],
            'create'
          )
        ).stdout
      ) as { id: string; labels?: Record<string, string> };
      assert.deepEqual(createdGoal.labels, { kind: 'feature', size: 'team' });
      assert.equal(
        (JSON.parse((await executeCommand(session, 'goals', ['--json'], 'list')).stdout) as unknown[]).length,
        1
      );
      assert.equal((JSON.parse((await executeCommand(session, 'goals', ['--label', 'kind=fix', '--json'], 'list')).stdout) as unknown[]).length, 0);
      assert.match((await executeCommand(session, 'goals', ['--label', 'kind=feature'], 'list')).stdout, /\{kind=feature size=team\}/);
      await assert.rejects(() => executeCommand(session, 'goals', ['--title', 'Bad', '--label', 'Kind=x'], 'create'), /label key/);
      await assert.rejects(() => executeCommand(session, 'goals', ['--label', 'nokey'], 'list'), /key=value/);
      assert.equal(
        (JSON.parse((await executeCommand(session, 'goals', [createdGoal.id, '--json'], 'get')).stdout) as { id: string })
          .id,
        createdGoal.id
      );

      const createdPlan = JSON.parse(
        (
          await executeCommand(
            session,
            'plans',
            ['--file', planFile, '--goal', createdGoal.id, '--continue-on-step-failure', '--json'],
            'create'
          )
        ).stdout
      ) as { id: string; continueOnStepFailure?: boolean; activeTaskId?: string; steps: { procedureInput?: Record<string, unknown> }[] };
      assert.deepEqual(createdPlan.steps[0]?.procedureInput, { shardId: 's-99' });
      assert.equal(createdPlan.continueOnStepFailure, true);

      // neusym cancel halts an active/queued task with TASK_CANCELLED and refuses already-terminal tasks.
      assert.ok(createdPlan.activeTaskId);
      const cancelledTask = JSON.parse(
        (
          await executeCommand(session, 'cancel', [
            createdPlan.activeTaskId,
            '--reason',
            'Superseded by new filing',
            '--as',
            'ops-1',
            '--json',
          ])
        ).stdout
      ) as { status: string; haltCode?: string; haltReason?: string };
      assert.equal(cancelledTask.status, 'halted');
      assert.equal(cancelledTask.haltCode, 'TASK_CANCELLED');
      assert.equal(cancelledTask.haltReason, 'Superseded by new filing');
      await assert.rejects(
        () => executeCommand(session, 'cancel', [createdPlan.activeTaskId!]),
        /already in terminal status/
      );

      // neusym tasks lists tasks filtered by status and goal.
      const listedHalted = JSON.parse(
        (await executeCommand(session, 'tasks', ['--status', 'halted', '--goal', createdGoal.id, '--json'])).stdout
      ) as Array<{ id: string; status: string }>;
      assert.deepEqual(
        listedHalted.map((t) => [t.id, t.status]),
        [[createdPlan.activeTaskId, 'halted']]
      );
      assert.equal(
        (JSON.parse((await executeCommand(session, 'plans', ['--goal', createdGoal.id, '--json'], 'list')).stdout) as unknown[])
          .length,
        1
      );
      assert.equal(
        (JSON.parse((await executeCommand(session, 'plans', [createdPlan.id, '--json'], 'get')).stdout) as { id: string })
          .id,
        createdPlan.id
      );
      const pausedPlan = JSON.parse(
        (await executeCommand(session, 'plans', [createdPlan.id, 'paused', '--json'], 'status')).stdout
      ) as { status: string };
      assert.equal(pausedPlan.status, 'paused');

      // 7. neusym eval configure | trial-add | trial-start | trial-status | trial-cancel
      const skillsPort = session.kernel.requirePort<{
        registerSkill: (
          ctx: ReturnType<typeof session.newContext>,
          input: { name: string; workKind: string; title: string; instructions: string }
        ) => Promise<{ id: string }>;
      }>('skills@1');
      const skillV1 = await skillsPort.registerSkill(session.newContext(), {
        name: 'eval-skill',
        workKind: 'ops',
        title: 'Eval Skill',
        instructions: 'Follow eval steps.',
      });

      const cfgSuite = JSON.parse(
        (
          await executeCommand(
            session,
            'eval',
            ['cli-trials', '--kind', 'trial', '--held-out', '--json'],
            'configure'
          )
        ).stdout
      ) as { kind: string; heldOut: boolean; locked: boolean };
      assert.equal(cfgSuite.kind, 'trial');
      assert.equal(cfgSuite.heldOut, true);
      assert.notEqual(cfgSuite.locked, true);

      const addedCase = JSON.parse(
        (
          await executeCommand(
            session,
            'eval',
            [
              '--suite',
              'cli-trials',
              '--name',
              'Basic trial case',
              '--prompt',
              'Verify system state',
              '--expect-status',
              'completed',
              '--json',
            ],
            'trial-add'
          )
        ).stdout
      ) as { id: string };
      assert.ok(addedCase.id);
      // A case with no expectation would check nothing: refused.
      await assert.rejects(
        () =>
          executeCommand(
            session,
            'eval',
            ['--suite', 'cli-trials', '--name', 'Unchecked', '--prompt', 'Do something'],
            'trial-add'
          ),
        /at least one of --expect-status/
      );

      const lockedSuite = JSON.parse(
        (await executeCommand(session, 'eval', ['cli-trials', '--lock', '--json'], 'configure')).stdout
      ) as { locked: boolean };
      assert.equal(lockedSuite.locked, true);
    } finally {
      await session.close();
    }

    // Start trial run from a draft-level workspace (since live trials enforce level <= draft)
    writeFileSync(
      join(dir, 'workspace.json'),
      JSON.stringify({
        level: 'draft',
        profile: 'test',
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
          '@neusym/kit-skills@0.1.0',
          '@neusym/kit-diagnostics@0.1.0',
          '@neusym/kit-evals@0.1.0',
        ],
        grants: { systemStore: ['tenancy'] },
        kitConfigs: {
          tasks: { allowedCreateRoles: ['default', 'eval-worker'] },
          evals: { trialRole: 'eval-worker' },
        },
      })
    );
    const draftSession = await openWorkspace(dir, { fallbackRoot: repoRoot, env: {} });
    try {
      const skillsPort = draftSession.kernel.requirePort<{
        registerSkill: (
          ctx: ReturnType<typeof draftSession.newContext>,
          input: { name: string; workKind: string; title: string; instructions: string }
        ) => Promise<{ id: string }>;
      }>('skills@1');
      const candSkill = await skillsPort.registerSkill(draftSession.newContext(), {
        name: 'eval-skill',
        workKind: 'ops',
        title: 'Eval Skill',
        instructions: 'Follow eval steps.',
      });
      await executeCommand(draftSession, 'eval', ['cli-trials-draft', '--kind', 'trial', '--held-out'], 'configure');
      await executeCommand(
        draftSession,
        'eval',
        ['--suite', 'cli-trials-draft', '--name', 'Draft case', '--prompt', 'Run check', '--expect-status', 'completed'],
        'trial-add'
      );

      const started = JSON.parse(
        (
          await executeCommand(
            draftSession,
            'eval',
            [
              'cli-trials-draft',
              '--max-cost',
              '1.5',
              '--target-kind',
              'skill',
              '--target-id',
              candSkill.id,
              '--json',
            ],
            'trial-start'
          )
        ).stdout
      ) as { id: string; state: string };
      assert.equal(started.state, 'running');

      const status = JSON.parse(
        (await executeCommand(draftSession, 'eval', [started.id, '--json'], 'trial-status')).stdout
      ) as { id: string; state: string };
      assert.equal(status.state, 'running');

      const cancelled = JSON.parse(
        (await executeCommand(draftSession, 'eval', [started.id, '--json'], 'trial-cancel')).stdout
      ) as { state: string };
      assert.equal(cancelled.state, 'cancelled');
    } finally {
      await draftSession.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('supports reviews, constraints, convergence, reversibility, budget --max-duration-ms, defects --owner-layer, and report --by capability_gap', async () => {
    const dir = createWorkspace({
      level: 'execute',
      profile: 'test',
      kits: [
        '@neusym/kit-tenancy@0.1.0',
        '@neusym/kit-secrets@0.1.0',
        '@neusym/kit-injection-guard@0.1.0',
        '@neusym/kit-budget@0.1.0',
        '@neusym/kit-tasks@0.1.0',
        '@neusym/kit-intake@0.1.0',
        '@neusym/kit-tool-gateway@0.1.0',
        '@neusym/kit-harness@0.1.0',
        '@neusym/kit-observability@0.1.0',
        '@neusym/kit-diagnostics@0.1.0',
        '@neusym/kit-goals@0.1.0',
        '@neusym/kit-artifacts@0.1.0',
        '@neusym/kit-validators@0.1.0',
        '@neusym/kit-completion-gate@0.1.0',
        '@neusym/kit-action-gate@0.1.0',
        '@neusym/kit-operation-journal@0.1.0',
        '@neusym/kit-audit-ledger@0.1.0',
        '@neusym/kit-working-state@0.1.0',
        '@neusym/kit-convergence@0.1.0',
        '@neusym/kit-independent-review@0.1.0',
        '@neusym/kit-reversibility-gate@0.1.0',
        '@neusym/kit-constraints@0.1.0',
      ],
      grants: { systemStore: ['tenancy'] },
    });
    const session = await openWorkspace(dir, { fallbackRoot: repoRoot, env: {}, runtimeOverrides: { model: { turns: [] } } });
    try {
      // budget set with --max-duration-ms
      const bud = JSON.parse(
        (
          await executeCommand(
            session,
            'budget',
            ['--scope', 'dur-scope', '--max-duration-ms', '30000', '--json'],
            'set'
          )
        ).stdout
      ) as { limits: { maxDurationMs?: number } };
      assert.equal(bud.limits.maxDurationMs, 30000);

      // defects define with --owner-layer
      const def = JSON.parse(
        (
          await executeCommand(
            session,
            'defects',
            ['missing_tool', '--title', 'Missing connector tool', '--severity', 'high', '--owner-layer', 'harness_tool', '--json'],
            'define'
          )
        ).stdout
      ) as { id: string; ownerLayer?: string };
      assert.equal(def.ownerLayer, 'harness_tool');

      // report --by capability_gap
      const rep = JSON.parse(
        (await executeCommand(session, 'report', ['--by', 'capability_gap', '--json'])).stdout
      ) as { groupBy: string; rows: unknown[] };
      assert.equal(rep.groupBy, 'capability_gap');

      // constraints register + activate + list
      const cFile = join(dir, 'constraints.json');
      writeFileSync(
        cFile,
        JSON.stringify({
          name: 'cli-core',
          entries: [{ id: 'c1', kind: 'never', rule: 'Never bypass checks.' }],
        })
      );
      const reg = JSON.parse(
        (await executeCommand(session, 'constraints', ['--file', cFile, '--json'], 'register')).stdout
      ) as { constraintSet: { id: string } };
      assert.equal(reg.constraintSet.id, 'cli-core@v1');
      const act = JSON.parse(
        (await executeCommand(session, 'constraints', [reg.constraintSet.id, '--json'], 'activate')).stdout
      ) as { constraintSetVersionId: string };
      assert.equal(act.constraintSetVersionId, 'cli-core@v1');
      const cList = JSON.parse(
        (await executeCommand(session, 'constraints', ['--name', 'cli-core', '--json'], 'list')).stdout
      ) as { constraintSets: unknown[]; active: { constraintSetVersionId: string } };
      assert.equal(cList.constraintSets.length, 1);
      assert.equal(cList.active.constraintSetVersionId, 'cli-core@v1');

      // reversibility upsert + list
      const rFile = join(dir, 'rev-policy.json');
      writeFileSync(
        rFile,
        JSON.stringify({
          name: 'default',
          rules: [{ id: 'r1', tier: 'no_undo', toolNames: ['wire_transfer'] }],
        })
      );
      const pol = JSON.parse(
        (await executeCommand(session, 'reversibility', ['--file', rFile, '--json'], 'upsert')).stdout
      ) as { name: string; active: boolean };
      assert.equal(pol.name, 'default');
      assert.equal(pol.active, true);
      const polList = JSON.parse(
        (await executeCommand(session, 'reversibility', ['--active-only', '--json'], 'list')).stdout
      ) as unknown[];
      assert.equal(polList.length, 1);

      // reviews request + list
      const rev = JSON.parse(
        (
          await executeCommand(
            session,
            'reviews',
            ['--subject-kind', 'task', '--subject-id', 'task-1', '--reviewers', '1', '--arbiter', 'human-1', '--json'],
            'request'
          )
        ).stdout
      ) as { id: string; arbiterId?: string };
      assert.equal(rev.arbiterId, 'human-1');
      const revList = JSON.parse(
        (await executeCommand(session, 'reviews', ['--status', 'pending', '--json'], 'list')).stdout
      ) as unknown[];
      assert.equal(revList.length, 1);

      // convergence show (missing -> exitCode 1)
      const convMiss = await executeCommand(session, 'convergence', ['no-such-scope'], 'show');
      assert.equal(convMiss.exitCode, 1);
    } finally {
      await session.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it(
    'refuses to switch a constraint set live directly while release-manager is loaded',
    { skip: !hasProposalsAndReleases && 'EE release-manager kit not present in OSS checkout' },
    async () => {
      const dir = createWorkspace({
        level: 'review',
        profile: 'test',
        kits: [
          '@neusym/kit-tenancy@0.1.0',
          '@neusym/kit-secrets@0.1.0',
          '@neusym/kit-injection-guard@0.1.0',
          '@neusym/kit-budget@0.1.0',
          '@neusym/kit-tasks@0.1.0',
          '@neusym/kit-intake@0.1.0',
          '@neusym/kit-tool-gateway@0.1.0',
          '@neusym/kit-harness@0.1.0',
          '@neusym/kit-diagnostics@0.1.0',
          '@neusym/kit-evals@0.1.0',
          '@neusym/kit-release-manager@0.1.0',
          '@neusym/kit-constraints@0.1.0',
        ],
        grants: { systemStore: ['tenancy'] },
      });
      const session = await openWorkspace(dir, { fallbackRoot: repoRoot, env: {} });
      try {
        const cFile = join(dir, 'constraints.json');
        writeFileSync(cFile, JSON.stringify({ name: 'gated', entries: [{ id: 'c1', kind: 'never', rule: 'Never skip review.' }] }));
        const gated = (err: unknown) =>
          (err as { code?: unknown }).code === 'RELEASE_GATE_REQUIRED' &&
          (err as Error).message ===
            'Direct activation of a constraint set is blocked while releases@1 is loaded; create a release candidate and promote it (`neusym releases promote`).';
        // register --activate is refused before anything is recorded.
        await assert.rejects(executeCommand(session, 'constraints', ['--file', cFile, '--activate', '--json'], 'register'), gated);
        const none = JSON.parse((await executeCommand(session, 'constraints', ['--name', 'gated', '--json'], 'list')).stdout) as {
          constraintSets: unknown[];
        };
        assert.equal(none.constraintSets.length, 0);

        // Registering is fine; switching the version live is the release manager's job.
        const reg = JSON.parse((await executeCommand(session, 'constraints', ['--file', cFile, '--json'], 'register')).stdout) as {
          constraintSet: { id: string };
        };
        await assert.rejects(executeCommand(session, 'constraints', [reg.constraintSet.id, '--json'], 'activate'), gated);
        const after = JSON.parse((await executeCommand(session, 'constraints', ['--name', 'gated', '--json'], 'list')).stdout) as {
          active: unknown;
        };
        assert.equal(after.active, null);
      } finally {
        await session.close();
        rmSync(dir, { recursive: true, force: true });
      }
    }
  );

  it('supports blackboard contracts/notes, sagas list/get/compensate, and a2a card/exchanges', async () => {
    const dir = createWorkspace({
      level: 'execute',
      profile: 'test',
      kits: [
        '@neusym/kit-tenancy@0.1.0',
        '@neusym/kit-secrets@0.1.0',
        '@neusym/kit-injection-guard@0.1.0',
        '@neusym/kit-budget@0.1.0',
        '@neusym/kit-tasks@0.1.0',
        '@neusym/kit-intake@0.1.0',
        '@neusym/kit-goals@0.1.0',
        '@neusym/kit-artifacts@0.1.0',
        '@neusym/kit-validators@0.1.0',
        '@neusym/kit-completion-gate@0.1.0',
        '@neusym/kit-blackboard@0.1.0',
        '@neusym/kit-tool-gateway@0.1.0',
        '@neusym/kit-harness@0.1.0',
        '@neusym/kit-action-gate@0.1.0',
        '@neusym/kit-operation-journal@0.1.0',
        '@neusym/kit-audit-ledger@0.1.0',
        ...(hasSagaKit ? ['@neusym/kit-saga@0.1.0'] : []),
      ],
      grants: { systemStore: ['tenancy'] },
    });

    const session = await openWorkspace(dir, {
      fallbackRoot: repoRoot,
      env: {},
      runtimeOverrides: { model: { turns: [] } },
    });

    try {
      const ctx = session.newContext({ actorId: 'ops-cli' });
      const blackboard = session.kernel.requirePort<BlackboardPort>(BLACKBOARD_PORT);
      await blackboard.publishContract(ctx, {
        resourceScope: 'ws:billing',
        contractKey: 'billing.types',
        boundPaths: ['src/types.ts'],
        summary: 'Shared billing schema',
        schemaOrSignature: { exports: ['Invoice'] },
        freeze: true,
        authorKind: 'system',
      });
      await blackboard.putNote(ctx, {
        resourceScope: 'ws:billing',
        key: 'symbol-map',
        kind: 'symbol_map',
        data: { file: 'src/types.ts', symbols: ['Invoice'] },
      });

      const contractsJson = JSON.parse(
        (
          await executeCommand(
            session,
            'blackboard',
            ['--scope', 'ws:billing', '--frozen-only', '--json'],
            'contracts'
          )
        ).stdout
      ) as Array<{ contractKey: string; frozen: boolean }>;
      assert.equal(contractsJson.length, 1);
      assert.equal(contractsJson[0]?.contractKey, 'billing.types');
      assert.equal(contractsJson[0]?.frozen, true);

      const contractsText = await executeCommand(session, 'blackboard', ['--scope', 'ws:billing'], 'contracts');
      assert.match(contractsText.stdout, /billing\.types/);
      assert.match(contractsText.stdout, /frozen/);

      const notesJson = JSON.parse(
        (
          await executeCommand(
            session,
            'blackboard',
            ['--scope', 'ws:billing', '--kind', 'symbol_map', '--json'],
            'notes'
          )
        ).stdout
      ) as Array<{ key: string; kind: string }>;
      assert.equal(notesJson.length, 1);
      assert.equal(notesJson[0]?.key, 'symbol-map');

      await assert.rejects(
        () => executeCommand(session, 'blackboard', ['--kind', 'bogus'], 'notes'),
        /--kind must be one of/
      );

      // Register a forward + compensation tool on tool-gateway and test sagas list|get|compensate when EE kit-saga is present
      if (hasSagaKit) {
        const tools = session.kernel.requirePort<ToolsPort>(TOOLS_PORT);
        const grants = session.kernel.requirePort<GrantsPort>(GRANTS_PORT);
        await grants.issueGrant(ctx, { id: 'g-ext-apply', tools: ['ext.apply'], effects: ['execute'] });
        await grants.issueGrant(ctx, { id: 'g-ext-revert', tools: ['ext.revert'], effects: ['execute'] });
        const rolledBack: string[] = [];
        tools.registerTool({
          name: 'ext.apply',
          description: 'Apply external change',
          effect: 'execute',
          inputSchema: {
            type: 'object',
            required: ['item'],
            additionalProperties: false,
            properties: { item: { type: 'string' } },
          },
          execute: async (args) => ({ untrusted: false, data: { ok: true, item: args.item } }),
        });
        tools.registerTool({
          name: 'ext.revert',
          description: 'Revert external change',
          effect: 'execute',
          inputSchema: {
            type: 'object',
            required: ['item'],
            additionalProperties: false,
            properties: { item: { type: 'string' } },
          },
          execute: async (args) => {
            rolledBack.push(String(args.item));
            return { untrusted: false, data: { reverted: args.item } };
          },
        });

        const saga = session.kernel.requirePort<SagaPort>(SAGA_PORT);
        const createdSaga = await saga.beginSaga(ctx, { sagaKey: 'cli-saga-1' });
        await saga.registerStep(ctx, createdSaga.id, {
          stepKey: 's1',
          order: 1,
          forwardOpKey: 'fwd-cli-1',
          forwardToolName: 'ext.apply',
          compensateToolName: 'ext.revert',
          compensateArgs: { item: 'res-1' },
        });
        const fwdRes = await tools.invoke(ctx, { toolName: 'ext.apply', args: { item: 'res-1' }, opKey: 'fwd-cli-1' });
        assert.equal(fwdRes.status, 'ok');
        await session.flushEvents();

        const sagaList = JSON.parse(
          (await executeCommand(session, 'sagas', ['--status', 'active', '--json'], 'list')).stdout
        ) as Array<{ id: string; status: string }>;
        assert.equal(sagaList.length, 1);
        assert.equal(sagaList[0]?.id, createdSaga.id);

        const sagaDetail = JSON.parse(
          (await executeCommand(session, 'sagas', [createdSaga.id, '--json'], 'get')).stdout
        ) as { saga: { id: string }; steps: Array<{ stepKey: string }> };
        assert.equal(sagaDetail.saga.id, createdSaga.id);
        assert.equal(sagaDetail.steps[0]?.stepKey, 's1');

        const missingSaga = await executeCommand(session, 'sagas', ['no-such-saga'], 'get');
        assert.equal(missingSaga.exitCode, 1);

        const compRes = JSON.parse(
          (
            await executeCommand(
              session,
              'sagas',
              [createdSaga.id, '--reason', 'manual abort', '--as', 'ops-cli', '--json'],
              'compensate'
            )
          ).stdout
        ) as { saga: { status: string }; compensatedStepKeys: string[] };
        assert.equal(compRes.saga.status, 'compensated');
        assert.deepEqual(compRes.compensatedStepKeys, ['s1']);
        assert.deepEqual(rolledBack, ['res-1']);
      }

      // Verify a2a card & exchanges when EE kit-a2a-bridge is present
      if (hasA2aBridgeKit) {
        // Outbound delegation is an execute action (it goes through tools@1 even when called on
        // the port), so the workspace that makes one is at execute level, with a grant for it.
        const a2aDir = createWorkspace({
          level: 'execute',
          profile: 'test',
          kits: [
            '@neusym/kit-tenancy@0.1.0',
            '@neusym/kit-secrets@0.1.0',
            '@neusym/kit-injection-guard@0.1.0',
            '@neusym/kit-budget@0.1.0',
            '@neusym/kit-tasks@0.1.0',
            '@neusym/kit-intake@0.1.0',
            '@neusym/kit-goals@0.1.0',
            '@neusym/kit-artifacts@0.1.0',
            '@neusym/kit-validators@0.1.0',
            '@neusym/kit-completion-gate@0.1.0',
            '@neusym/kit-tool-gateway@0.1.0',
            '@neusym/kit-harness@0.1.0',
            '@neusym/kit-action-gate@0.1.0',
            '@neusym/kit-operation-journal@0.1.0',
            '@neusym/kit-audit-ledger@0.1.0',
            '@neusym/kit-a2a-bridge@0.1.0',
          ],
          drivers: {
            'a2a-transport': { package: '@neusym/driver-a2a-transport-scripted@0.1.0' },
          },
          grants: { systemStore: ['tenancy'] },
          kitConfigs: {
            'a2a-bridge': {
              allowInbound: true,
              agentCard: { name: 'CLI Test Agent', description: 'CLI verification card', url: 'https://agent.local/a2a' },
              peers: { 'peer-a': {} },
            },
          },
        });
        const a2aSession = await openWorkspace(a2aDir, {
          fallbackRoot: repoRoot,
          env: {},
          runtimeOverrides: {
            model: { turns: [] },
            'a2a-transport': {
              peers: {
                'peer-a': {
                  card: {
                    name: 'Peer A',
                    description: 'Remote peer',
                    url: 'https://peer-a.local/a2a',
                    version: '1.0.0',
                    protocolVersion: '1.0',
                    skills: [{ id: 'check', name: 'Check' }],
                  },
                  onSendTask: ({ taskId }: { taskId: string }) => ({
                    id: taskId,
                    status: { state: 'completed' },
                  }),
                },
              },
            },
          },
        });
        try {
          const a2aPort = a2aSession.kernel.requirePort<A2aPort>(A2A_PORT);
          await a2aPort.admitInboundTask(a2aSession.newContext({ actorId: 'caller-1' }), {
            externalTaskId: 'ext-cli-in-1',
            message: { role: 'user', parts: [{ kind: 'text', text: 'Inspect status' }] },
          });
          await a2aSession.kernel
            .requirePort<GrantsPort>(GRANTS_PORT)
            .issueGrant(a2aSession.newContext({ actorId: 'ops-1' }), { actorId: 'caller-1', tools: [A2A_DELEGATE_TOOL], effects: ['execute'] });
          await a2aPort.delegateOutboundTask(a2aSession.newContext({ actorId: 'caller-1' }), {
            peerId: 'peer-a',
            idempotencyKey: 'cli-out-1',
            prompt: 'Run check',
          });

          const card = JSON.parse(
            (await executeCommand(a2aSession, 'a2a', ['--json'], 'card')).stdout
          ) as { name: string; protocolVersion: string };
          assert.equal(card.name, 'CLI Test Agent');
          assert.equal(card.protocolVersion, '1.0');

          const allEx = JSON.parse(
            (await executeCommand(a2aSession, 'a2a', ['--json'], 'exchanges')).stdout
          ) as Array<{ direction: string }>;
          assert.equal(allEx.length, 2);

          const inboundEx = JSON.parse(
            (await executeCommand(a2aSession, 'a2a', ['--direction', 'inbound', '--json'], 'exchanges')).stdout
          ) as Array<{ direction: string; externalTaskId: string }>;
          assert.equal(inboundEx.length, 1);
          assert.equal(inboundEx[0]?.externalTaskId, 'ext-cli-in-1');

          const textEx = await executeCommand(a2aSession, 'a2a', ['--direction', 'outbound'], 'exchanges');
          assert.match(textEx.stdout, /outbound/);
          assert.match(textEx.stdout, /peer-a/);

          await assert.rejects(
            () => executeCommand(a2aSession, 'a2a', ['--direction', 'sideways'], 'exchanges'),
            /--direction must be one of/
          );
        } finally {
          await a2aSession.close();
          rmSync(a2aDir, { recursive: true, force: true });
        }
      }
    } finally {
      await session.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('@neusym/cli choices', () => {
  it('lists, shows and answers a choice as the --as actor, and refuses the asker and an unknown option', async () => {
    const dir = createWorkspace({
      level: 'draft',
      profile: 'test',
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
        '@neusym/kit-choices@0.1.0',
      ],
      grants: { systemStore: ['tenancy'] },
    });
    const session = await openWorkspace(dir, { fallbackRoot: repoRoot, env: {}, runtimeOverrides: { model: { turns: [] } } });
    try {
      const choices = session.kernel.requirePort<ChoicesPort>(CHOICES_PORT);
      const asked = await choices.requestChoice(session.newContext({ actorId: 'agent-1' }), {
        question: 'Which store?',
        options: [
          { id: 'pg', label: 'PostgreSQL', description: 'Many writers.' },
          { id: 'sqlite', label: 'SQLite' },
        ],
        recommendedOptionId: 'pg',
      });
      const listed = JSON.parse((await executeCommand(session, 'choices', ['--status', 'pending', '--json'], 'list')).stdout) as { id: string }[];
      assert.deepEqual(listed.map((c) => c.id), [asked.id]);
      const shown = (await executeCommand(session, 'choices', [asked.id], 'show')).stdout;
      assert.match(shown, /Which store\?/);
      assert.match(shown, /pg: PostgreSQL {2}\(recommended\)/);

      await assert.rejects(() => executeCommand(session, 'choices', [asked.id, '--option', 'pg', '--as', 'agent-1'], 'answer'), /cannot answer/);
      await assert.rejects(() => executeCommand(session, 'choices', [asked.id, '--option', 'mongo', '--as', 'alice'], 'answer'), /no option "mongo"/);
      await assert.rejects(() => executeCommand(session, 'choices', [asked.id, '--option', 'pg'], 'answer'), /--as/);
      const answered = JSON.parse(
        (await executeCommand(session, 'choices', [asked.id, '--option', 'sqlite', '--as', 'alice', '--note', 'small data', '--json'], 'answer')).stdout
      ) as { status: string; chosenOptionId: string; answeredBy: string };
      assert.deepEqual([answered.status, answered.chosenOptionId, answered.answeredBy], ['answered', 'sqlite', 'alice']);
      assert.match((await executeCommand(session, 'choices', [asked.id], 'show')).stdout, /answer: sqlite by alice/);
    } finally {
      await session.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('@neusym/cli governance command regressions', () => {
  it('supports reconcile --sweep --limit, grants list --status spent|expired, reviews request --args/--args-hash, and resume hint without worker-pool', async () => {
    const dir = createWorkspace({
      level: 'commit',
      profile: 'test',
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
        '@neusym/kit-action-gate@0.1.0',
        '@neusym/kit-operation-journal@0.1.0',
        '@neusym/kit-audit-ledger@0.1.0',
        '@neusym/kit-approvals@0.1.0',
        '@neusym/kit-independent-review@0.1.0',
        '@neusym/kit-tool-gateway@0.1.0',
        '@neusym/kit-harness@0.1.0',
      ],
      grants: { systemStore: ['tenancy'] },
    });
    const session = await openWorkspace(dir, {
      fallbackRoot: repoRoot,
      env: {},
      runtimeOverrides: { model: { turns: [] } },
    });
    try {
      // 1. reconcile --sweep --limit is accepted by COMMAND_FLAGS and executes sweepUnknown
      const swept = JSON.parse(
        (await executeCommand(session, 'reconcile', ['--sweep', '--limit', '5', '--as', 'ops-1', '--json'])).stdout
      ) as { scanned: number; confirmed: number; rejected: number };
      assert.equal(swept.scanned, 0);

      // 2. grants list --status spent and --status expired are accepted
      const tools = session.kernel.requirePort<ToolsPort>(TOOLS_PORT);
      tools.registerTool({
        name: 'demo.write',
        description: 'Single-use write tool',
        effect: 'execute',
        inputSchema: { type: 'object', additionalProperties: false, properties: {} },
        execute: () => ({ data: { ok: true } }),
      });
      const grants = session.kernel.requirePort<GrantsPort>(GRANTS_PORT);
      const issued = await grants.issueGrant(session.newContext({ actorId: 'ops-1' }), {
        tools: ['demo.write'],
        effects: ['execute'],
        maxUses: 1,
      });
      const invokeRes = await tools.invoke(session.newContext({ actorId: 'agent-1' }), {
        toolName: 'demo.write',
        args: {},
      });
      assert.equal(invokeRes.status, 'ok');
      const spentList = JSON.parse(
        (await executeCommand(session, 'grants', ['--status', 'spent', '--json'], 'list')).stdout
      ) as { id: string; status: string }[];
      assert.deepEqual(
        spentList.map((g) => g.id),
        [issued.id]
      );
      const expiredList = JSON.parse(
        (await executeCommand(session, 'grants', ['--status', 'expired', '--json'], 'list')).stdout
      ) as unknown[];
      assert.deepEqual(expiredList, []);

      // 3. reviews request --args and --args-hash bind action reviews to the call's arguments
      const callArgs = { amount: 42, target: 'acct-1' };
      const expectedArgsHash = sha256Hex(stableJson(callArgs));
      const revFromArgs = JSON.parse(
        (
          await executeCommand(
            session,
            'reviews',
            ['--subject-kind', 'action', '--subject-id', 'demo.write', '--args', JSON.stringify(callArgs), '--json'],
            'request'
          )
        ).stdout
      ) as { argsHash?: string; bindingHash: string };
      assert.equal(revFromArgs.argsHash, expectedArgsHash);
      assert.equal(
        revFromArgs.bindingHash,
        computeReviewBindingHash({
          subjectKind: 'action',
          subjectId: 'demo.write',
          artifactDigests: [],
          argsHash: expectedArgsHash,
        })
      );
      const revFromHash = JSON.parse(
        (
          await executeCommand(
            session,
            'reviews',
            ['--subject-kind', 'action', '--subject-id', 'demo.write', '--args-hash', expectedArgsHash, '--json'],
            'request'
          )
        ).stdout
      ) as { argsHash?: string; bindingHash: string };
      assert.equal(revFromHash.bindingHash, revFromArgs.bindingHash);
      await assert.rejects(
        () =>
          executeCommand(
            session,
            'reviews',
            ['--subject-kind', 'action', '--subject-id', 'demo.write', '--args', 'not-json'],
            'request'
          ),
        /--args must be a valid JSON object/
      );

      // 4. approve without worker-pool suggests `neusym run <dir> --resume <taskId>`, not `neusym work`
      const approvals = session.kernel.requirePort<ApprovalsPort>(APPROVALS_PORT);
      const pending = await approvals.requestApproval(session.newContext({ actorId: 'agent-1' }), {
        toolName: 'demo.write',
        effect: 'commit',
        args: { id: 1 },
        taskId: 'task-42',
      });
      const approvedOut = (
        await executeCommand(session, 'approve', [pending.id, '--as', 'approver-1'])
      ).stdout;
      assert.match(approvedOut, /neusym run <dir> --resume task-42/);
      assert.doesNotMatch(approvedOut, /neusym work <dir>/);
    } finally {
      await session.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  if (hasProposalsAndReleases) {
    it('creates a baseline active release for seeded agent definitions so the first rollback has a target', async () => {
      const dir = createWorkspace({
        level: 'review',
        profile: 'test',
        kits: [
          '@neusym/kit-tenancy@0.1.0',
          '@neusym/kit-secrets@0.1.0',
          '@neusym/kit-injection-guard@0.1.0',
          '@neusym/kit-budget@0.1.0',
          '@neusym/kit-tasks@0.1.0',
          '@neusym/kit-tool-gateway@0.1.0',
          '@neusym/kit-harness@0.1.0',
          '@neusym/kit-diagnostics@0.1.0',
          '@neusym/kit-evals@0.1.0',
          '@neusym/kit-release-manager@0.1.0',
        ],
        grants: { systemStore: ['tenancy'] },
        domain: {
          seeds: {
            agentDefs: [{ name: 'default', instructions: 'Seeded v1 instructions.' }],
          },
        },
      });
      const session = await openWorkspace(dir, {
        fallbackRoot: repoRoot,
        env: {},
        runtimeOverrides: { model: { turns: [] } },
      });
      try {
        const releases = session.kernel.requirePort<ReleasesPort>(RELEASES_PORT);
        const baseline = await releases.getActiveRelease(session.newContext(), 'default');
        assert.ok(baseline, 'seeded agentDef must have an active baseline release');
        assert.equal(baseline.id, 'rel:default:v1');
        assert.equal(baseline.agentDefId, 'default@v1');
        assert.equal(baseline.state, 'active');

        const listed = JSON.parse(
          (await executeCommand(session, 'releases', ['--name', 'default', '--json'], 'list')).stdout
        ) as ReleaseRecord[];
        assert.deepEqual(
          listed.map((r) => [r.id, r.state]),
          [['rel:default:v1', 'active']]
        );
      } finally {
        await session.close();
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }
});
