import assert from 'node:assert/strict';
import {
  EVIDENCE_FIELD_PATH_RE,
  readOwnDottedPath,
  type EvidenceFieldCheck,
  type EventContract,
  type PortContract,
  type RuntimeContext,
  type ToolObservationRequirement,
} from '@neusym/sdk';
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
/** Published by `setGoalStatus` in the same commit as the status change (never for a no-op set). */
export const EVENT_GOAL_STATUS_CHANGED = 'goal.status_changed' as const;

export const GOALS_EVENTS: readonly EventContract[] = contractJson.events as readonly EventContract[];

export type GoalKind = 'finite' | 'continuous';
export type GoalStatus = 'active' | 'achieved' | 'paused' | 'cancelled';

/**
 * The goal status machine every `goals@1` provider implements: from each status, the statuses
 * `setGoalStatus` may move a goal to. `cancelled` is final (a cancelled goal is never revised or
 * revived either); an `achieved` goal may only be reopened to `active` (for example after a revision
 * shows it no longer holds); `active` and `paused` may move to any other status. Setting a goal to
 * the status it already has changes nothing.
 */
export const GOAL_STATUS_TRANSITIONS: Readonly<Record<GoalStatus, readonly GoalStatus[]>> = Object.freeze({
  active: Object.freeze(['paused', 'achieved', 'cancelled'] as const),
  paused: Object.freeze(['active', 'achieved', 'cancelled'] as const),
  achieved: Object.freeze(['active'] as const),
  cancelled: Object.freeze([] as const),
}) as Readonly<Record<GoalStatus, readonly GoalStatus[]>>;

/** Whether `GOAL_STATUS_TRANSITIONS` allows a goal in `from` to move to `to`. */
export function isAllowedGoalStatusTransition(from: GoalStatus, to: GoalStatus): boolean {
  return Object.hasOwn(GOAL_STATUS_TRANSITIONS, from) && GOAL_STATUS_TRANSITIONS[from].includes(to);
}

/** The error code `setGoalStatus` refuses a move `GOAL_STATUS_TRANSITIONS` does not allow with. */
export const CODE_GOAL_STATUS_TRANSITION_FORBIDDEN = 'GOAL_STATUS_TRANSITION_FORBIDDEN' as const;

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
  /** Labels set when the goal was created (see `describeInvalidGoalLabels`); never revised. */
  readonly labels?: Readonly<Record<string, string>>;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** At most this many labels on a goal. */
export const MAX_GOAL_LABELS = 16;
/** A label key: lower case, starting with a letter, at most 32 characters. */
export const GOAL_LABEL_KEY_RE = /^[a-z][a-z0-9_.-]{0,31}$/;
/** A label value: a short token, at most 64 characters. */
export const GOAL_LABEL_VALUE_RE = /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,63}$/;
/** A goal input a provider refuses: a malformed title, kind or labels. */
export const CODE_INVALID_GOAL = 'INVALID_GOAL' as const;

/** Why `labels` is not a valid goal label map, or `undefined` when it is. */
export function describeInvalidGoalLabels(labels: unknown): string | undefined {
  if (labels === null || typeof labels !== 'object' || Array.isArray(labels)) return 'labels must be an object of key: value strings.';
  const entries = Object.entries(labels as Record<string, unknown>);
  if (entries.length > MAX_GOAL_LABELS) return `a goal has at most ${MAX_GOAL_LABELS} labels.`;
  for (const [key, value] of entries) {
    if (!GOAL_LABEL_KEY_RE.test(key)) return `label key "${key}" must match ${GOAL_LABEL_KEY_RE}.`;
    if (typeof value !== 'string' || !GOAL_LABEL_VALUE_RE.test(value)) return `label "${key}" value must match ${GOAL_LABEL_VALUE_RE}.`;
  }
  return undefined;
}

export interface CreateGoalInput {
  id?: string;
  title: string;
  description?: string;
  kind?: GoalKind;
  scope?: Readonly<Record<string, unknown>>;
  acceptanceCriteria?: readonly GoalCriterion[];
  requireEvidence?: boolean;
  /**
   * Labels to find the goal by (`listGoals` `labels`), set once here. Only trusted callers set
   * them: no tool creates goals for a model.
   */
  labels?: Readonly<Record<string, string>>;
}

export interface ListGoalsFilter {
  status?: GoalStatus;
  limit?: number;
  /** Only goals holding every one of these labels with that value. */
  labels?: Readonly<Record<string, string>>;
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

export interface GoalStatusChangedPayload {
  readonly goalId: string;
  readonly status: GoalStatus;
  readonly previousStatus: GoalStatus;
  /** The goal's revision at the change (a status change does not bump it). */
  readonly revision: number;
}

export interface GoalsPort {
  createGoal(ctx: RuntimeContext, input: CreateGoalInput): Promise<GoalRecord>;
  getGoal(ctx: RuntimeContext, goalId: string): Promise<GoalRecord | undefined>;
  listGoals(ctx: RuntimeContext, filter?: ListGoalsFilter): Promise<readonly GoalRecord[]>;
  reviseGoal(ctx: RuntimeContext, goalId: string, patch: ReviseGoalInput): Promise<GoalRecord>;
  /**
   * Moves a goal along `GOAL_STATUS_TRANSITIONS`. A move it does not allow (reviving a cancelled
   * goal, pausing an achieved one) is refused with `CODE_GOAL_STATUS_TRANSITION_FORBIDDEN` and the
   * goal is left as it is; setting the status the goal already has returns it unchanged.
   */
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
      name: 'keeps the labels a goal was created with, filters listGoals by them, and refuses malformed ones',
      run: async () => {
        const fixture = await createFixture();
        try {
          const g = await fixture.goals.createGoal(fixture.ctx, { title: 'Labelled', labels: { kind: 'feature', size: 'team' } });
          assert.deepEqual(g.labels, { kind: 'feature', size: 'team' });
          assert.deepEqual((await fixture.goals.getGoal(fixture.ctx, g.id))?.labels, { kind: 'feature', size: 'team' });
          const other = await fixture.goals.createGoal(fixture.ctx, { title: 'Other', labels: { kind: 'fix' } });
          await fixture.goals.createGoal(fixture.ctx, { title: 'Unlabelled' });
          const ids = async (labels: Record<string, string>) =>
            (await fixture.goals.listGoals(fixture.ctx, { labels })).map((x) => x.id).sort();
          assert.deepEqual(await ids({ kind: 'feature' }), [g.id]);
          assert.deepEqual(await ids({ kind: 'feature', size: 'solo' }), []);
          assert.deepEqual(await ids({ kind: 'fix' }), [other.id]);
          assert.equal((await fixture.goals.listGoals(fixture.ctx)).length, 3);
          for (const labels of [
            { Kind: 'x' },
            { kind: 'has space' },
            { kind: 'x'.repeat(65) },
            { kind: 3 as unknown as string },
            Object.fromEntries(Array.from({ length: MAX_GOAL_LABELS + 1 }, (_, i) => [`k${i}`, 'v'])),
          ]) {
            await assert.rejects(
              () => fixture.goals.createGoal(fixture.ctx, { title: 'Bad labels', labels }),
              (err: unknown) => (err as { code?: unknown }).code === CODE_INVALID_GOAL,
              JSON.stringify(labels)
            );
          }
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
    {
      name: 'moves goal status only along GOAL_STATUS_TRANSITIONS: a cancelled goal stays cancelled',
      run: async () => {
        const fixture = await createFixture();
        const refused = (err: unknown) =>
          (err as { code?: unknown } | null)?.code === CODE_GOAL_STATUS_TRANSITION_FORBIDDEN;
        try {
          const cancelled = await fixture.goals.createGoal(fixture.ctx, { title: 'Retired goal' });
          await fixture.goals.setGoalStatus(fixture.ctx, cancelled.id, 'cancelled');
          for (const status of ['active', 'paused', 'achieved'] as const) {
            await assert.rejects(() => fixture.goals.setGoalStatus(fixture.ctx, cancelled.id, status), refused);
          }
          assert.equal((await fixture.goals.getGoal(fixture.ctx, cancelled.id))?.status, 'cancelled');

          // An achieved goal may be reopened, but not paused or cancelled.
          const done = await fixture.goals.createGoal(fixture.ctx, { title: 'Finished goal' });
          await fixture.goals.setGoalStatus(fixture.ctx, done.id, 'achieved');
          await assert.rejects(() => fixture.goals.setGoalStatus(fixture.ctx, done.id, 'paused'), refused);
          await assert.rejects(() => fixture.goals.setGoalStatus(fixture.ctx, done.id, 'cancelled'), refused);
          assert.equal((await fixture.goals.setGoalStatus(fixture.ctx, done.id, 'active')).status, 'active');

          // Setting the status a goal already has changes nothing.
          const paused = await fixture.goals.setGoalStatus(fixture.ctx, done.id, 'paused');
          const again = await fixture.goals.setGoalStatus(fixture.ctx, done.id, 'paused');
          assert.deepEqual(again, paused);
        } finally {
          await fixture.cleanup?.();
        }
      },
    },
  ];
}
