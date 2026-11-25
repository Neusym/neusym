import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { MEMORY_PORT, type MemoryClaimRecord, type MemoryPort } from '@nsym/contract-memory';
import { PROPOSALS_PORT, type ProposalRecord } from '@nsym/contract-proposals';
import { RELEASES_PORT, type ReleaseRecord, type ReleasesPort } from '@nsym/contract-releases';
import { TOOLS_PORT, type ToolsPort } from '@nsym/contract-tools';
import { executeCommand, openWorkspace, runCli } from '../src/index.js';

const repoRoot = resolve(import.meta.dirname, '../../../..');
const hasProposalsAndReleases =
  existsSync(join(repoRoot, 'kits/assurance/proposals/src')) &&
  existsSync(join(repoRoot, 'kits/assurance/release-manager/src'));
const hasSimulationKit = existsSync(join(repoRoot, 'kits/tools/simulation/src'));

function createWorkspace(config: Record<string, unknown>): string {
  const dir = mkdtempSync(join(tmpdir(), 'nsym-cli-ext-'));
  writeFileSync(join(dir, 'workspace.json'), JSON.stringify(config, null, 2));
  return dir;
}

describe('@nsym/cli extended commands (proposals, releases, memory, kill-switch, simulate)', () => {
  it('controls tenant kill-switch via status, on, and off', async () => {
    const dir = createWorkspace({
      level: 'review',
      profile: 'test',
      kits: [
        '@nsym/kit-tenancy@0.1.0',
        '@nsym/kit-secrets@0.1.0',
        '@nsym/kit-injection-guard@0.1.0',
        '@nsym/kit-budget@0.1.0',
        '@nsym/kit-tasks@0.1.0',
        '@nsym/kit-intake@0.1.0',
        '@nsym/kit-tool-gateway@0.1.0',
        '@nsym/kit-harness@0.1.0',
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

  it('lists, verifies, exports, and invalidates memory claims via nsym memory', async () => {
    const dir = createWorkspace({
      level: 'review',
      profile: 'test',
      kits: [
        '@nsym/kit-tenancy@0.1.0',
        '@nsym/kit-secrets@0.1.0',
        '@nsym/kit-injection-guard@0.1.0',
        '@nsym/kit-budget@0.1.0',
        '@nsym/kit-tasks@0.1.0',
        '@nsym/kit-intake@0.1.0',
        '@nsym/kit-tool-gateway@0.1.0',
        '@nsym/kit-harness@0.1.0',
        '@nsym/kit-memory@0.1.0',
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
        '@nsym/kit-tenancy@0.1.0',
        '@nsym/kit-secrets@0.1.0',
        '@nsym/kit-injection-guard@0.1.0',
        '@nsym/kit-budget@0.1.0',
        '@nsym/kit-tasks@0.1.0',
        '@nsym/kit-intake@0.1.0',
        '@nsym/kit-tool-gateway@0.1.0',
        '@nsym/kit-harness@0.1.0',
        '@nsym/kit-diagnostics@0.1.0',
        '@nsym/kit-evals@0.1.0',
        '@nsym/kit-release-manager@0.1.0',
        '@nsym/kit-proposals@0.1.0',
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
    } finally {
      await session.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it(
    'rejects an open proposal via nsym proposals reject',
    { skip: !hasProposalsAndReleases && 'EE proposals/release-manager kits not present in OSS checkout' },
    async () => {
    const dir = createWorkspace({
      level: 'review',
      profile: 'test',
      kits: [
        '@nsym/kit-tenancy@0.1.0',
        '@nsym/kit-secrets@0.1.0',
        '@nsym/kit-injection-guard@0.1.0',
        '@nsym/kit-budget@0.1.0',
        '@nsym/kit-tasks@0.1.0',
        '@nsym/kit-intake@0.1.0',
        '@nsym/kit-tool-gateway@0.1.0',
        '@nsym/kit-harness@0.1.0',
        '@nsym/kit-diagnostics@0.1.0',
        '@nsym/kit-evals@0.1.0',
        '@nsym/kit-release-manager@0.1.0',
        '@nsym/kit-proposals@0.1.0',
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
    'runs dry-run candidate simulation from JSON file and fetches recorded simulation via nsym simulate',
    { skip: !hasSimulationKit && 'EE simulation kit not present in OSS checkout' },
    async () => {
    const dir = createWorkspace({
      level: 'draft',
      profile: 'test',
      kits: [
        '@nsym/kit-tenancy@0.1.0',
        '@nsym/kit-secrets@0.1.0',
        '@nsym/kit-injection-guard@0.1.0',
        '@nsym/kit-budget@0.1.0',
        '@nsym/kit-tasks@0.1.0',
        '@nsym/kit-intake@0.1.0',
        '@nsym/kit-tool-gateway@0.1.0',
        '@nsym/kit-harness@0.1.0',
        '@nsym/kit-goals@0.1.0',
        '@nsym/kit-artifacts@0.1.0',
        '@nsym/kit-validators@0.1.0',
        '@nsym/kit-completion-gate@0.1.0',
        '@nsym/kit-simulation@0.1.0',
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

  it('prunes old tasks, feedback, eval recordings, and events per tenant via nsym retention prune while keeping summaries and audit intact', async () => {
    const dir = createWorkspace({
      level: 'commit',
      profile: 'test',
      kits: [
        '@nsym/kit-tenancy@0.1.0',
        '@nsym/kit-secrets@0.1.0',
        '@nsym/kit-injection-guard@0.1.0',
        '@nsym/kit-budget@0.1.0',
        '@nsym/kit-tasks@0.1.0',
        '@nsym/kit-intake@0.1.0',
        '@nsym/kit-tool-gateway@0.1.0',
        '@nsym/kit-harness@0.1.0',
        '@nsym/kit-observability@0.1.0',
        '@nsym/kit-diagnostics@0.1.0',
        '@nsym/kit-evals@0.1.0',
        '@nsym/kit-goals@0.1.0',
        '@nsym/kit-artifacts@0.1.0',
        '@nsym/kit-validators@0.1.0',
        '@nsym/kit-completion-gate@0.1.0',
        '@nsym/kit-action-gate@0.1.0',
        '@nsym/kit-operation-journal@0.1.0',
        '@nsym/kit-audit-ledger@0.1.0',
        '@nsym/kit-approvals@0.1.0',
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
});
