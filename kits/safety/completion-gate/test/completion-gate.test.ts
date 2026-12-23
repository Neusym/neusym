import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ARTIFACTS_PORT, type ArtifactRecord, type ArtifactsPort } from '@neusym/contract-artifacts';
import { CONSTRAINTS_PORT, type ConstraintEntry, type ConstraintsPort } from '@neusym/contract-constraints';
import { GOALS_PORT, type GoalRecord, type GoalsPort } from '@neusym/contract-goals';
import { OPERATIONS_PORT, type OperationRecord, type OperationsPort } from '@neusym/contract-operations';
import { COMPLETION_NEEDS_RECONCILIATION, POINT_TASK_COMPLETE } from '@neusym/contract-tasks';
import inprocBusDriver from '@neusym/driver-bus-inproc';
import memoryStoreDriver from '@neusym/driver-store-memory';
import type { DriverDefinition } from '@neusym/sdk';
import { bootKitInIsolation } from '@neusym/testkit';
import completionGateKit, { TASK_CRITERIA_UNMET } from '../src/index.js';

const drivers = (): Map<string, DriverDefinition> =>
  new Map<string, DriverDefinition>([
    ['store', memoryStoreDriver],
    ['bus', inprocBusDriver],
  ]);

function stubGoals(records: Map<string, GoalRecord>): GoalsPort {
  return {
    async createGoal() {
      throw new Error('not used');
    },
    async getGoal(_ctx, goalId) {
      return records.get(goalId);
    },
    async listGoals() {
      return [...records.values()];
    },
    async reviseGoal() {
      throw new Error('not used');
    },
    async setGoalStatus() {
      throw new Error('not used');
    },
  };
}

function stubArtifacts(records: ArtifactRecord[], contents: Map<string, string> = new Map()): ArtifactsPort {
  return {
    async saveArtifact() {
      throw new Error('not used');
    },
    async getArtifact(_ctx, id) {
      return records.find((a) => a.id === id);
    },
    async getArtifactContent(_ctx, id) {
      const artifact = records.find((a) => a.id === id);
      if (!artifact) return undefined;
      const text = contents.get(id) ?? '{}';
      return { artifact, content: new TextEncoder().encode(text), text };
    },
    async getLatestByKey() {
      return undefined;
    },
    async listVersions() {
      return [];
    },
    async listArtifacts(_ctx, filter) {
      return records.filter((a) => {
        if (filter?.taskId !== undefined && a.taskId !== filter.taskId) return false;
        if (filter?.kind !== undefined && a.kind !== filter.kind) return false;
        return true;
      });
    },
  };
}

describe('@neusym/kit-completion-gate (standalone isolation)', () => {
  it('denies completion without evidence and allows when verified evidence is present', async () => {
    const goalsMap = new Map<string, GoalRecord>();
    const h = await bootKitInIsolation(completionGateKit, {
      level: 'draft',
      driverDefinitions: drivers(),
      stubPorts: { [GOALS_PORT]: stubGoals(goalsMap) },
    });
    try {
      const ctx = h.kernel.createContext({ tenantId: 'tenant-a' });

      const denied = await h.kernel.runGuards(POINT_TASK_COMPLETE, ctx, {
        taskId: 'task-1',
        output: 'Claimed done without evidence',
        evidenceIds: [],
      });
      assert.equal(denied.decision, 'deny');
      assert.equal(denied.code, 'MISSING_COMPUTED_EVIDENCE');

      const allowed = await h.kernel.runGuards(POINT_TASK_COMPLETE, ctx, {
        taskId: 'task-1',
        output: 'Verified summary',
        evidenceIds: ['tc-1'],
      });
      assert.equal(allowed.decision, 'allow');
    } finally {
      await h.stop();
    }
  });

  it('review #50: citing one observation several times counts it once toward minEvidenceCount', async () => {
    const goalsMap = new Map<string, GoalRecord>([
      [
        'goal-3',
        {
          id: 'goal-3',
          tenantId: 'tenant-a',
          title: 'Three sources',
          kind: 'finite',
          status: 'active',
          revision: 1,
          scope: {},
          acceptanceCriteria: [{ id: 'c3', description: 'Three observations', minEvidenceCount: 3 }],
          requireEvidence: true,
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
      ],
    ]);
    const h = await bootKitInIsolation(completionGateKit, {
      level: 'draft',
      driverDefinitions: drivers(),
      stubPorts: { [GOALS_PORT]: stubGoals(goalsMap) },
    });
    try {
      const ctx = h.kernel.createContext({ tenantId: 'tenant-a' });
      const complete = (evidenceIds: string[]) =>
        h.kernel.runGuards(POINT_TASK_COMPLETE, ctx, { taskId: 'task-3', goalId: 'goal-3', output: 'done', evidenceIds });
      const repeated = await complete(['obs-1', 'obs-1', 'obs-1']);
      assert.equal(repeated.decision, 'deny');
      assert.match(repeated.reason ?? '', /found 1/);
      assert.equal((await complete(['obs-1', 'obs-2', 'obs-3'])).decision, 'allow');
    } finally {
      await h.stop();
    }
  });

  it('enforces evidence artifacts, goal status, and acceptance criteria when artifacts@1 is bound', async () => {
    const goalsMap = new Map<string, GoalRecord>([
      [
        'goal-active',
        {
          id: 'goal-active',
          tenantId: 'tenant-a',
          title: 'Verified deliverable',
          kind: 'finite',
          status: 'active',
          revision: 1,
          scope: {},
          acceptanceCriteria: [
            { id: 'c1', description: 'Needs evidence and draft', requiredEvidenceKinds: ['evidence', 'draft'], minEvidenceCount: 1 },
          ],
          requireEvidence: true,
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
      ],
      [
        'goal-paused',
        {
          id: 'goal-paused',
          tenantId: 'tenant-a',
          title: 'Paused goal',
          kind: 'finite',
          status: 'paused',
          revision: 1,
          scope: {},
          acceptanceCriteria: [],
          requireEvidence: false,
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
      ],
    ]);
    const arts: ArtifactRecord[] = [];
    const h = await bootKitInIsolation(completionGateKit, {
      level: 'draft',
      driverDefinitions: drivers(),
      stubPorts: {
        [GOALS_PORT]: stubGoals(goalsMap),
        [ARTIFACTS_PORT]: stubArtifacts(arts),
      },
    });
    try {
      const ctx = h.kernel.createContext({ tenantId: 'tenant-a' });

      // Missing goal
      const missingGoal = await h.kernel.runGuards(POINT_TASK_COMPLETE, ctx, {
        taskId: 't-1',
        goalId: 'no-such-goal',
        output: 'done',
        evidenceIds: ['tc-1'],
      });
      assert.equal(missingGoal.decision, 'deny');
      assert.equal(missingGoal.code, 'GOAL_NOT_FOUND');

      // Paused goal
      const pausedGoal = await h.kernel.runGuards(POINT_TASK_COMPLETE, ctx, {
        taskId: 't-1',
        goalId: 'goal-paused',
        output: 'done',
        evidenceIds: [],
      });
      assert.equal(pausedGoal.decision, 'deny');
      assert.equal(pausedGoal.code, 'GOAL_NOT_ACTIVE');

      // Active goal without evidence artifact (default requireEvidenceArtifacts: true)
      const noArt = await h.kernel.runGuards(POINT_TASK_COMPLETE, ctx, {
        taskId: 't-1',
        goalId: 'goal-active',
        output: 'done',
        evidenceIds: ['tc-1'],
      });
      assert.equal(noArt.decision, 'deny');
      assert.equal(noArt.code, 'MISSING_COMPUTED_EVIDENCE');

      // Only evidence artifact present -> missing required 'draft' kind
      arts.push({
        id: 'art-ev-1',
        key: 'ev/1',
        version: 1,
        tenantId: 'tenant-a',
        kind: 'evidence',
        contentType: 'application/json',
        sha256: 'a'.repeat(64),
        sizeBytes: 10,
        taskId: 't-1',
        createdAt: '2026-01-01T00:00:00.000Z',
      });
      const missingDraftKind = await h.kernel.runGuards(POINT_TASK_COMPLETE, ctx, {
        taskId: 't-1',
        goalId: 'goal-active',
        output: 'done',
        evidenceIds: ['tc-1'],
      });
      assert.equal(missingDraftKind.decision, 'deny');
      assert.equal(missingDraftKind.code, 'GOAL_CRITERIA_UNMET');

      // Both evidence and draft present -> allowed!
      arts.push({
        id: 'art-draft-1',
        key: 'draft/1',
        version: 1,
        tenantId: 'tenant-a',
        kind: 'draft',
        contentType: 'text/markdown',
        sha256: 'b'.repeat(64),
        sizeBytes: 20,
        taskId: 't-1',
        createdAt: '2026-01-01T00:00:00.000Z',
      });
      const ok = await h.kernel.runGuards(POINT_TASK_COMPLETE, ctx, {
        taskId: 't-1',
        goalId: 'goal-active',
        output: 'done',
        evidenceIds: ['tc-1'],
      });
      assert.equal(ok.decision, 'allow');
    } finally {
      await h.stop();
    }
  });

  it('denies with COMPLETION_NEEDS_RECONCILIATION when optional operations@1 reports an UNKNOWN operation', async () => {
    const openOp: OperationRecord = {
      id: 'op-1',
      opKey: 'pay:1',
      tenantId: 'tenant-a',
      toolName: 'bank.pay',
      effect: 'execute',
      paramsHash: 'abc',
      status: 'UNKNOWN',
      taskId: 't-unknown',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    const stubOps: OperationsPort = {
      async getByOpKey() {
        return openOp;
      },
      async listOperations(_ctx, filter) {
        return filter?.taskId === 't-unknown' ? [openOp] : [];
      },
      async reconcileOperation() {
        throw new Error('unused');
      },
    };
    const h = await bootKitInIsolation(completionGateKit, {
      level: 'draft',
      driverDefinitions: drivers(),
      stubPorts: {
        [GOALS_PORT]: stubGoals(new Map()),
        [OPERATIONS_PORT]: stubOps,
      },
    });
    try {
      const ctx = h.kernel.createContext({ tenantId: 'tenant-a' });
      const res = await h.kernel.runGuards(POINT_TASK_COMPLETE, ctx, {
        taskId: 't-unknown',
        output: 'Claimed done',
        evidenceIds: ['tc-1'],
      });
      assert.equal(res.decision, 'deny');
      assert.equal(res.code, COMPLETION_NEEDS_RECONCILIATION);
    } finally {
      await h.stop();
    }
  });

  it('a criterion without the structured evidence fields behaves as before: untrusted, non-JSON evidence counts and no content is read', async () => {
    const goal: GoalRecord = {
      id: 'goal-old',
      tenantId: 'tenant-a',
      title: 'Old-style criterion',
      kind: 'finite',
      status: 'active',
      revision: 7,
      scope: {},
      acceptanceCriteria: [
        { id: 'c-old', description: 'Two pieces of evidence', requiredEvidenceKinds: ['evidence'], minEvidenceCount: 2 },
      ],
      requireEvidence: true,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    // Neither artifact is trusted, and neither holds JSON a structured check could read.
    const arts: ArtifactRecord[] = [];
    const contents = new Map<string, string>();
    const addArt = (id: string, contentType: string, text: string) => {
      arts.push({
        id,
        key: `ev/${id}`,
        version: 1,
        tenantId: 'tenant-a',
        kind: 'evidence',
        contentType,
        sha256: 'c'.repeat(64),
        sizeBytes: text.length,
        taskId: 't-old',
        createdAt: '2026-01-01T00:00:00.000Z',
      });
      contents.set(id, text);
    };
    const base = stubArtifacts(arts, contents);
    let contentReads = 0;
    const spied: ArtifactsPort = {
      ...base,
      async getArtifactContent(ctx, id) {
        contentReads++;
        return base.getArtifactContent(ctx, id);
      },
    };

    const h = await bootKitInIsolation(completionGateKit, {
      level: 'draft',
      driverDefinitions: drivers(),
      stubPorts: { [GOALS_PORT]: stubGoals(new Map([['goal-old', goal]])), [ARTIFACTS_PORT]: spied },
    });
    try {
      const ctx = h.kernel.createContext({ tenantId: 'tenant-a' });
      const check = () =>
        h.kernel.runGuards(POINT_TASK_COMPLETE, ctx, {
          taskId: 't-old',
          goalId: 'goal-old',
          output: 'done',
          evidenceIds: ['tc-1'],
        });

      addArt('art-md', 'text/markdown', '# notes');
      const short = await check();
      assert.equal(short.decision, 'deny');
      assert.equal(short.code, 'GOAL_CRITERIA_UNMET');
      assert.equal(
        short.reason,
        'Goal "goal-old" criterion "c-old" requires at least 2 evidence item(s); found 1.'
      );

      addArt('art-bad-json', 'application/json', '{not json');
      const ok = await check();
      assert.equal(ok.decision, 'allow');
      assert.equal(contentReads, 0, 'a criterion with no field checks never reads artifact content');
    } finally {
      await h.stop();
    }
  });

  it('enforces requiredEvidenceFields and evidenceGoalRevisionPath strictly on trusted JSON evidence artifacts', async () => {
    const goal: GoalRecord = {
      id: 'goal-struct',
      tenantId: 'tenant-a',
      title: 'Verified check',
      kind: 'finite',
      status: 'active',
      revision: 3,
      scope: {},
      acceptanceCriteria: [
        {
          id: 'c-verdict',
          description: 'Trusted claim must have verdict=pass and revision=3',
          requiredEvidenceFields: [
            { path: 'claim.verdict', equals: 'pass' },
            { path: 'claim.count', equals: 2 },
          ],
          evidenceGoalRevisionPath: 'claim.goalRevision',
        },
      ],
      requireEvidence: true,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };

    const goalsMap = new Map<string, GoalRecord>([['goal-struct', goal]]);
    const arts: ArtifactRecord[] = [];
    const contents = new Map<string, string>();
    const addArt = (id: string, body: Record<string, unknown>, opts: { trusted?: true; createdAt?: string } = {}) => {
      const text = JSON.stringify(body);
      arts.push({
        id,
        key: `ev/${id}`,
        version: 1,
        tenantId: 'tenant-a',
        kind: 'evidence',
        contentType: 'application/json',
        sha256: 'a'.repeat(64),
        sizeBytes: text.length,
        taskId: 't-s',
        ...(opts.trusted ? { trusted: true } : {}),
        createdAt: opts.createdAt ?? '2026-01-01T00:00:00.000Z',
      });
      contents.set(id, text);
    };

    const h = await bootKitInIsolation(completionGateKit, {
      level: 'draft',
      driverDefinitions: drivers(),
      stubPorts: {
        [GOALS_PORT]: stubGoals(goalsMap),
        [ARTIFACTS_PORT]: stubArtifacts(arts, contents),
      },
    });
    try {
      const ctx = h.kernel.createContext({ tenantId: 'tenant-a' });
      const check = () =>
        h.kernel.runGuards(POINT_TASK_COMPLETE, ctx, {
          taskId: 't-s',
          goalId: 'goal-struct',
          output: 'done',
          evidenceIds: ['proc:r1'],
        });

      // 1. Untrusted artifact with matching payload -> DENIED
      addArt('art-untrusted', { claim: { verdict: 'pass', count: 2, goalRevision: 3 } });
      const rUntrusted = await check();
      assert.equal(rUntrusted.decision, 'deny');
      assert.equal(rUntrusted.code, 'GOAL_CRITERIA_UNMET');

      // 2. Trusted artifact with wrong verdict -> DENIED
      addArt('art-bad-verdict', { claim: { verdict: 'fail', count: 2, goalRevision: 3 } }, { trusted: true });
      const rBadVerdict = await check();
      assert.equal(rBadVerdict.decision, 'deny');
      assert.equal(rBadVerdict.code, 'GOAL_CRITERIA_UNMET');

      // 3. Trusted artifact with stale goalRevision -> DENIED
      addArt('art-stale-rev', { claim: { verdict: 'pass', count: 2, goalRevision: 2 } }, { trusted: true });
      const rStaleRev = await check();
      assert.equal(rStaleRev.decision, 'deny');
      assert.equal(rStaleRev.code, 'GOAL_CRITERIA_UNMET');

      // 4. Trusted artifact matching all checks AND current revision -> ALLOWED
      addArt(
        'art-good',
        { claim: { verdict: 'pass', count: 2, goalRevision: 3 } },
        { trusted: true, createdAt: '2026-01-01T00:01:00.000Z' }
      );
      const rOk = await check();
      assert.equal(rOk.decision, 'allow');
    } finally {
      await h.stop();
    }
  });

  it("a task's own acceptanceCriteria gate it on top of the goal's: two tasks of one goal can differ", async () => {
    const goal: GoalRecord = {
      id: 'goal-plan',
      tenantId: 'tenant-a',
      title: 'Build and verify',
      kind: 'finite',
      status: 'active',
      revision: 1,
      scope: {},
      acceptanceCriteria: [],
      requireEvidence: false,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    const arts: ArtifactRecord[] = [];
    const contents = new Map<string, string>();
    const addVerdict = (id: string, taskId: string, passed: boolean, trusted: boolean) => {
      const text = JSON.stringify({ passed, exitCode: passed ? 0 : 1 });
      arts.push({
        id,
        key: `verdict/${id}`,
        version: 1,
        tenantId: 'tenant-a',
        kind: 'evidence',
        contentType: 'application/json',
        sha256: 'b'.repeat(64),
        sizeBytes: text.length,
        taskId,
        ...(trusted ? { trusted: true } : {}),
        createdAt: '2026-01-01T00:00:00.000Z',
      });
      contents.set(id, text);
    };
    const h = await bootKitInIsolation(completionGateKit, {
      level: 'draft',
      driverDefinitions: drivers(),
      stubPorts: {
        [GOALS_PORT]: stubGoals(new Map([['goal-plan', goal]])),
        [ARTIFACTS_PORT]: stubArtifacts(arts, contents),
      },
    });
    try {
      const ctx = h.kernel.createContext({ tenantId: 'tenant-a' });
      const criteria = [{ id: 'tests-pass', description: 'tests pass', requiredEvidenceFields: [{ path: 'passed', equals: true }] }];
      const check = (taskId: string, withCriteria: boolean) =>
        h.kernel.runGuards(POINT_TASK_COMPLETE, ctx, {
          taskId,
          goalId: 'goal-plan',
          output: 'done',
          evidenceIds: [],
          ...(withCriteria ? { acceptanceCriteria: criteria } : {}),
        });

      // The build task of the goal has no criteria of its own and completes without a verdict.
      assert.equal((await check('t-build', false)).decision, 'allow');

      // The verification task needs a trusted verdict with passed == true.
      const none = await check('t-verify', true);
      assert.equal(none.decision, 'deny');
      assert.equal(none.code, TASK_CRITERIA_UNMET);
      assert.match(String(none.reason), /Task "t-verify" criterion "tests-pass"/);

      addVerdict('v-untrusted', 't-verify', true, false);
      assert.equal((await check('t-verify', true)).code, TASK_CRITERIA_UNMET, 'an untrusted verdict does not count');
      addVerdict('v-failed', 't-verify', false, true);
      assert.equal((await check('t-verify', true)).code, TASK_CRITERIA_UNMET, 'a trusted failing verdict does not count');
      addVerdict('v-passed', 't-verify', true, true);
      assert.equal((await check('t-verify', true)).decision, 'allow');
    } finally {
      await h.stop();
    }
  });

  it("an operator's required_check is enforced even when the task brings a criterion with the same id", async () => {
    const operatorCheck: ConstraintEntry = {
      id: 'c-tests',
      kind: 'required_check',
      rule: 'Every task ships a trusted passing test verdict.',
      checkSpec: { id: 'tests-pass', description: 'tests pass', requiredEvidenceFields: [{ path: 'passed', equals: true }] },
    };
    const constraints = {
      resolveMatchingConstraints: async () => [operatorCheck],
    } as unknown as ConstraintsPort;
    const h = await bootKitInIsolation(completionGateKit, {
      level: 'draft',
      driverDefinitions: drivers(),
      kitConfig: { requireEvidenceArtifacts: false },
      stubPorts: {
        [GOALS_PORT]: stubGoals(new Map()),
        [ARTIFACTS_PORT]: stubArtifacts([], new Map()),
        [CONSTRAINTS_PORT]: constraints,
      },
    });
    try {
      const ctx = h.kernel.createContext({ tenantId: 'tenant-a' });
      const check = (acceptanceCriteria?: { id: string; description: string }[]) =>
        h.kernel.runGuards(POINT_TASK_COMPLETE, ctx, {
          taskId: 't-1',
          output: 'done',
          evidenceIds: ['obs-1'],
          ...(acceptanceCriteria ? { acceptanceCriteria } : {}),
        });

      const plain = await check();
      assert.equal(plain.code, TASK_CRITERIA_UNMET);

      // A criterion that only reuses the id (and asks for nothing) must not replace the operator's check.
      const shadowed = await check([{ id: 'tests-pass', description: 'trust me' }]);
      assert.equal(shadowed.decision, 'deny');
      assert.equal(shadowed.code, TASK_CRITERIA_UNMET);
      assert.match(String(shadowed.reason), /criterion "tests-pass" was not satisfied by any trusted JSON evidence/);
    } finally {
      await h.stop();
    }
  });

  it('enforces requireTrustedEvidence, aggregates all unmet criteria, and checks requiredToolObservations', async () => {
    const arts: ArtifactRecord[] = [
      {
        id: 'art-untrusted',
        tenantId: 'tenant-a',
        key: 'claim',
        version: 1,
        kind: 'evidence',
        taskId: 't-1',
        contentType: 'application/json',
        sha256: 'a'.repeat(64),
        sizeBytes: 15,
        createdAt: '2026-01-01T00:00:00.000Z',
      },
    ];
    const contents = new Map<string, string>([['art-untrusted', '{"passed":true}']]);
    const h = await bootKitInIsolation(completionGateKit, {
      level: 'draft',
      driverDefinitions: drivers(),
      kitConfig: { requireEvidenceArtifacts: true, requireTrustedEvidence: true },
      stubPorts: {
        [GOALS_PORT]: stubGoals(new Map()),
        [ARTIFACTS_PORT]: stubArtifacts(arts, contents),
      },
    });
    try {
      const ctx = h.kernel.createContext({ tenantId: 'tenant-a' });
      // Untrusted evidence artifact rejected when requireTrustedEvidence: true
      const deniedUntrusted = await h.kernel.runGuards(POINT_TASK_COMPLETE, ctx, {
        taskId: 't-1',
        output: 'done',
        evidenceIds: [],
      });
      assert.equal(deniedUntrusted.decision, 'deny');
      assert.equal(deniedUntrusted.code, 'MISSING_COMPUTED_EVIDENCE');
      assert.match(String(deniedUntrusted.reason), /trusted evidence artifact/);

      // Add a trusted evidence artifact
      arts.push({
        id: 'art-trusted',
        tenantId: 'tenant-a',
        key: 'verify',
        version: 1,
        kind: 'evidence',
        taskId: 't-1',
        contentType: 'application/json',
        sha256: 'b'.repeat(64),
        sizeBytes: 15,
        trusted: true,
        createdAt: '2026-01-01T00:00:01.000Z',
      });
      contents.set('art-trusted', '{"passed":true}');

      // Multiple unmet criteria are all reported in a single refusal (no short-circuit)
      const multi = await h.kernel.runGuards(POINT_TASK_COMPLETE, ctx, {
        taskId: 't-1',
        output: 'done',
        evidenceIds: [],
        observations: [
          { id: 'c1', toolName: 'verifier.run', effect: 'draft', status: 'ok', untrusted: false, step: 0 },
          { id: 'c2', toolName: 'editor.write', effect: 'draft', status: 'ok', untrusted: false, step: 1 },
        ],
        acceptanceCriteria: [
          { id: 'crit-a', description: 'need report kind', requiredEvidenceKinds: ['report'] },
          {
            id: 'crit-b',
            description: 'verify after last edit',
            requiredToolObservations: [{ toolName: 'verifier.run', trustedOnly: true, afterLastMutatingTool: true }],
          },
        ],
      });
      assert.equal(multi.decision, 'deny');
      assert.equal(multi.code, TASK_CRITERIA_UNMET);
      assert.match(String(multi.reason), /crit-a/);
      assert.match(String(multi.reason), /crit-b/);

      // Re-running verifier.run after editor.write satisfies afterLastMutatingTool without invalidating itself
      const ok = await h.kernel.runGuards(POINT_TASK_COMPLETE, ctx, {
        taskId: 't-1',
        output: 'done',
        evidenceIds: [],
        observations: [
          { id: 'c1', toolName: 'verifier.run', effect: 'draft', status: 'ok', untrusted: false, step: 0 },
          { id: 'c2', toolName: 'editor.write', effect: 'draft', status: 'ok', untrusted: false, step: 1 },
          { id: 'c3', toolName: 'verifier.run', effect: 'draft', status: 'ok', untrusted: false, step: 2 },
        ],
        acceptanceCriteria: [
          {
            id: 'crit-b',
            description: 'verify after last edit',
            requiredToolObservations: [{ toolName: 'verifier.run', trustedOnly: true, afterLastMutatingTool: true }],
          },
        ],
      });
      assert.equal(ok.decision, 'allow');

      // A run that passed before the last edit and one that failed after it do not add up to a passed check.
      const verdict = (observations: readonly { toolName: string; passed?: boolean }[]) =>
        h.kernel.runGuards(POINT_TASK_COMPLETE, ctx, {
          taskId: 't-1',
          output: 'done',
          evidenceIds: [],
          observations: observations.map(({ toolName, passed }, step) => ({
            id: `c${step}`,
            toolName,
            effect: 'draft' as const,
            status: 'ok' as const,
            untrusted: false,
            step,
            ...(passed !== undefined ? { evidence: { passed } } : {}),
          })),
          acceptanceCriteria: [
            {
              id: 'fresh-pass',
              description: 'a passing run after the last edit',
              requiredEvidenceFields: [{ path: 'passed', equals: true }],
              requiredToolObservations: [{ toolName: 'verifier.run', trustedOnly: true, afterLastMutatingTool: true }],
            },
          ],
        });
      const passed = { toolName: 'verifier.run', passed: true };
      const failed = { toolName: 'verifier.run', passed: false };
      const edit = { toolName: 'editor.write' };
      const failedLast = await verdict([passed, edit, failed]);
      assert.equal(failedLast.decision, 'deny');
      assert.equal(failedLast.code, TASK_CRITERIA_UNMET);
      assert.match(String(failedLast.reason), /found 0 \(1 more did not report passed = true\)/);
      assert.equal((await verdict([passed, edit, failed, passed])).decision, 'allow');
      // A tool that declares no such field is judged by its status, as before.
      assert.equal((await verdict([edit, { toolName: 'verifier.run' }])).decision, 'allow');
    } finally {
      await h.stop();
    }
  });
});
