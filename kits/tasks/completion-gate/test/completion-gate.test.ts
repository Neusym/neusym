import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ARTIFACTS_PORT, type ArtifactRecord, type ArtifactsPort } from '@nsym/contract-artifacts';
import { GOALS_PORT, type GoalRecord, type GoalsPort } from '@nsym/contract-goals';
import { OPERATIONS_PORT, type OperationRecord, type OperationsPort } from '@nsym/contract-operations';
import { COMPLETION_NEEDS_RECONCILIATION, POINT_TASK_COMPLETE } from '@nsym/contract-tasks';
import inprocBusEngine from '@nsym/engine-bus-inproc';
import memoryStoreEngine from '@nsym/engine-store-memory';
import type { EngineDefinition } from '@nsym/sdk';
import { bootKitInIsolation } from '@nsym/testkit';
import completionGateKit from '../src/index.js';

const engines = (): Map<string, EngineDefinition> =>
  new Map<string, EngineDefinition>([
    ['store', memoryStoreEngine],
    ['bus', inprocBusEngine],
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

function stubArtifacts(records: ArtifactRecord[]): ArtifactsPort {
  return {
    async saveArtifact() {
      throw new Error('not used');
    },
    async getArtifact(_ctx, id) {
      return records.find((a) => a.id === id);
    },
    async getArtifactContent() {
      return undefined;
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

describe('@nsym/kit-completion-gate (standalone isolation)', () => {
  it('denies completion without evidence and allows when verified evidence is present', async () => {
    const goalsMap = new Map<string, GoalRecord>();
    const h = await bootKitInIsolation(completionGateKit, {
      level: 'draft',
      engineDefinitions: engines(),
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
      engineDefinitions: engines(),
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
      engineDefinitions: engines(),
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
      engineDefinitions: engines(),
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
});
