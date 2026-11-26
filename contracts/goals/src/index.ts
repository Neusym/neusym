import assert from 'node:assert/strict';
import {
  EVIDENCE_FIELD_PATH_RE,
  readOwnDottedPath,
  type EvidenceFieldCheck,
  type EventContract,
  type PortContract,
  type RuntimeContext,
  type ToolObservationRequirement,
} from '@nsym/sdk';
import contractJson from '../contract.json' with { type: 'json' };

export { EVIDENCE_FIELD_PATH_RE, readOwnDottedPath, type EvidenceFieldCheck, type ToolObservationRequirement };

export const GOALS_PORT = 'goals@1' as const;

export const GOALS_CONTRACT: PortContract = {
  port: GOALS_PORT,
  kind: 'kit',
  capabilities: contractJson.capabilities,
  description: contractJson.description,
};

export const EVENT_GOAL_REVISED = 'goal.revised' as const;

export const GOALS_EVENTS: readonly EventContract[] = contractJson.events as readonly EventContract[];

export type GoalKind = 'finite' | 'continuous';
export type GoalStatus = 'active' | 'achieved' | 'paused' | 'cancelled';

export interface GoalCriterion {
  readonly id: string;
  readonly description: string;
  readonly requiredEvidenceKinds?: readonly string[];
  readonly minEvidenceCount?: number;
  /**
   * Every check must hold in one trusted (`trusted: true`) JSON evidence artifact of the task.
   * This is a structural check on a document the platform vouched for; cryptographic signature
   * verification over external claims belongs to the product layer.
   */
  readonly requiredEvidenceFields?: readonly EvidenceFieldCheck[];
  /** A dotted own-property path that must hold the goal's current `revision`. */
  readonly evidenceGoalRevisionPath?: string;
  /** Tool-observation trace checks enforced against persisted run observations. */
  readonly requiredToolObservations?: readonly ToolObservationRequirement[];
}

export interface GoalRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly title: string;
  readonly description?: string;
  readonly kind: GoalKind;
  readonly status: GoalStatus;
  /** Monotonically increasing revision number (starts at 1). */
  readonly revision: number;
  readonly scope: Readonly<Record<string, unknown>>;
  readonly acceptanceCriteria: readonly GoalCriterion[];
  /** Whether tasks completing under this goal require verified computed evidence (default: true). */
  readonly requireEvidence: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface CreateGoalInput {
  id?: string;
  title: string;
  description?: string;
  kind?: GoalKind;
  scope?: Readonly<Record<string, unknown>>;
  acceptanceCriteria?: readonly GoalCriterion[];
  requireEvidence?: boolean;
}

export interface ReviseGoalInput {
  title?: string;
  description?: string;
  scope?: Readonly<Record<string, unknown>>;
  acceptanceCriteria?: readonly GoalCriterion[];
  requireEvidence?: boolean;
  /** Optional optimistic concurrency guard against stale revisions. */
  expectedRevision?: number;
}

export interface GoalRevisedPayload {
  readonly goalId: string;
  readonly revision: number;
  readonly previousRevision: number;
}

export interface GoalsPort {
  createGoal(ctx: RuntimeContext, input: CreateGoalInput): Promise<GoalRecord>;
  getGoal(ctx: RuntimeContext, goalId: string): Promise<GoalRecord | undefined>;
  listGoals(ctx: RuntimeContext, filter?: { status?: GoalStatus; limit?: number }): Promise<readonly GoalRecord[]>;
  reviseGoal(ctx: RuntimeContext, goalId: string, patch: ReviseGoalInput): Promise<GoalRecord>;
  setGoalStatus(ctx: RuntimeContext, goalId: string, status: GoalStatus): Promise<GoalRecord>;
}

export interface GoalsContractFixture {
  goals: GoalsPort;
  ctx: RuntimeContext;
  otherTenantCtx: RuntimeContext;
  cleanup?: () => Promise<void> | void;
}

export interface GoalsContractCase {
  name: string;
  run(): Promise<void>;
}

export function buildGoalsContractCases(
  createFixture: () => Promise<GoalsContractFixture> | GoalsContractFixture
): readonly GoalsContractCase[] {
  return [
    {
      name: 'creates finite and continuous goals at revision 1 with tenant isolation',
      run: async () => {
        const fixture = await createFixture();
        try {
          const g = await fixture.goals.createGoal(fixture.ctx, {
            title: 'Verify quarterly report',
            kind: 'finite',
            scope: { quarter: 'Q3' },
            acceptanceCriteria: [{ id: 'c1', description: 'Cite verified evidence', minEvidenceCount: 1 }],
          });
          assert.equal(g.revision, 1);
          assert.equal(g.status, 'active');
          assert.equal(g.kind, 'finite');
          assert.equal(g.requireEvidence, true);
          assert.equal(g.tenantId, fixture.ctx.tenantId);

          const loaded = await fixture.goals.getGoal(fixture.ctx, g.id);
          assert.deepEqual(loaded, g);

          // Tenant isolation: another tenant cannot see or revise it
          assert.equal(await fixture.goals.getGoal(fixture.otherTenantCtx, g.id), undefined);
        } finally {
          await fixture.cleanup?.();
        }
      },
    },
    {
      name: 'revises goal with monotonic revision numbers and rejects stale expectedRevision',
      run: async () => {
        const fixture = await createFixture();
        try {
          const created = await fixture.goals.createGoal(fixture.ctx, {
            title: 'Draft release checklist',
            scope: { release: 'v1' },
          });
          const rev2 = await fixture.goals.reviseGoal(fixture.ctx, created.id, {
            scope: { release: 'v2' },
            expectedRevision: 1,
          });
          assert.equal(rev2.revision, 2);
          assert.deepEqual(rev2.scope, { release: 'v2' });

          await assert.rejects(
            () => fixture.goals.reviseGoal(fixture.ctx, created.id, { title: 'stale', expectedRevision: 1 }),
            /revision/i
          );
        } finally {
          await fixture.cleanup?.();
        }
      },
    },
    {
      name: 'transitions goal status and filters listGoals by status',
      run: async () => {
        const fixture = await createFixture();
        try {
          const g1 = await fixture.goals.createGoal(fixture.ctx, { title: 'Active goal' });
          const g2 = await fixture.goals.createGoal(fixture.ctx, { title: 'Continuous monitor', kind: 'continuous' });
          const paused = await fixture.goals.setGoalStatus(fixture.ctx, g1.id, 'paused');
          assert.equal(paused.status, 'paused');

          const activeOnly = await fixture.goals.listGoals(fixture.ctx, { status: 'active' });
          assert.deepEqual(
            activeOnly.map((g) => g.id),
            [g2.id]
          );
          const pausedOnly = await fixture.goals.listGoals(fixture.ctx, { status: 'paused' });
          assert.deepEqual(
            pausedOnly.map((g) => g.id),
            [g1.id]
          );
        } finally {
          await fixture.cleanup?.();
        }
      },
    },
  ];
}
