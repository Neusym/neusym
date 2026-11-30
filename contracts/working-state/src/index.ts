import assert from 'node:assert/strict';
import type { PortContract, RuntimeContext } from '@neusym/sdk';
import contractJson from '../contract.json' with { type: 'json' };

export const WORKING_STATE_PORT = 'working-state@1' as const;

export const WORKING_STATE_CONTRACT: PortContract = {
  port: WORKING_STATE_PORT,
  kind: 'kit',
  capabilities: contractJson.capabilities,
  description: contractJson.description,
};

export const WORKING_STATE_READ_TOOL = 'working_state.read' as const;
export const WORKING_STATE_UPDATE_TOOL = 'working_state.update' as const;
export const WORKING_STATE_FRAME_CONTEXT_KIND = 'working_state_frame' as const;
export const WORKING_STATE_CONTEXT_KIND = 'working_state' as const;
export const CODE_WORKING_STATE_INVALID = 'WORKING_STATE_INVALID' as const;
/**
 * `working_state.update` called from a task named a scope that is not the task's own (its goal,
 * its scope or its id): an agent may not write, and so taint, another goal's or task's ledger.
 */
export const CODE_WORKING_STATE_SCOPE_FORBIDDEN = 'WORKING_STATE_SCOPE_FORBIDDEN' as const;
/**
 * `updateState` would add rules to a `never` list already at the provider's entry limit. The
 * update is refused whole: a rule is never dropped, old or new, to make room.
 */
export const CODE_WORKING_STATE_FULL = 'WORKING_STATE_FULL' as const;

export type WorkingAttemptOutcome = 'passed' | 'failed' | 'blocked' | 'abandoned';

export const WORKING_ATTEMPT_OUTCOMES: readonly WorkingAttemptOutcome[] = Object.freeze([
  'passed',
  'failed',
  'blocked',
  'abandoned',
] as const);

export interface WorkingAttempt {
  readonly attempt: number;
  readonly approach: string;
  readonly outcome: WorkingAttemptOutcome;
  readonly sawHash?: string;
  readonly note?: string;
  readonly taskId?: string;
  readonly recordedAt: string;
}

export interface WorkingStateRecord {
  readonly scopeId: string;
  readonly tenantId: string;
  readonly goalId?: string;
  readonly taskId?: string;
  /** Operator-pinned summary when set via `setFrame`; never overwritten by model tool calls. */
  readonly operatorGoalSummary?: string;
  /** Operator-pinned allowed entity/path fence; never modified by model tool calls. */
  readonly fence?: readonly string[];
  readonly goalSummary: string;
  readonly known: readonly string[];
  readonly tried: readonly WorkingAttempt[];
  readonly next: readonly string[];
  readonly never: readonly string[];
  /**
   * True once any update not vouched for as trusted (`fromModel` not `false`) has touched
   * known/tried/next/never/goalSummary. Sticky: the ledger is untrusted from then on.
   */
  readonly modelWritten: boolean;
  readonly version: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface SetWorkingStateFrameInput {
  readonly scopeId: string;
  readonly goalId?: string;
  readonly taskId?: string;
  readonly goalSummary?: string;
  readonly fence?: readonly string[];
}

export interface UpdateWorkingStateInput {
  readonly scopeId: string;
  readonly goalId?: string;
  readonly taskId?: string;
  readonly goalSummary?: string;
  readonly known?: readonly string[];
  readonly addKnown?: readonly string[];
  readonly next?: readonly string[];
  readonly appendTried?: readonly Omit<WorkingAttempt, 'attempt' | 'recordedAt'>[];
  readonly appendNever?: readonly string[];
  /**
   * Whether the update may carry text no person vouched for: a model's, a tool's, a failed run's.
   * Absent counts as `true`; only a caller relaying an operator's own edit passes `false`, which
   * keeps the ledger trusted (if nothing untrusted touched it before).
   */
  readonly fromModel?: boolean;
}

export interface WorkingStatePort {
  getState(ctx: RuntimeContext, scopeId: string): Promise<WorkingStateRecord | undefined>;
  listStates(ctx: RuntimeContext, filter?: { readonly goalId?: string }): Promise<readonly WorkingStateRecord[]>;
  setFrame(ctx: RuntimeContext, input: SetWorkingStateFrameInput): Promise<WorkingStateRecord>;
  updateState(ctx: RuntimeContext, input: UpdateWorkingStateInput): Promise<WorkingStateRecord>;
}

export interface WorkingStateContractFixture {
  workingState: WorkingStatePort;
  ctx: RuntimeContext;
  otherTenantCtx: RuntimeContext;
  cleanup?: () => Promise<void> | void;
}

export type WorkingStateContractFixtureBuilder = () =>
  | Promise<WorkingStateContractFixture>
  | WorkingStateContractFixture;

export interface WorkingStateContractCase {
  name: string;
  run(): Promise<void>;
}

export function buildWorkingStateContractCases(
  createFixture: WorkingStateContractFixtureBuilder
): readonly WorkingStateContractCase[] {
  const withFixture = async (body: (f: WorkingStateContractFixture) => Promise<void>): Promise<void> => {
    const fixture = await createFixture();
    try {
      await body(fixture);
    } finally {
      await fixture.cleanup?.();
    }
  };

  return [
    {
      name: 'creates working state, preserves operator frame against model overwrites, and enforces tenant isolation',
      run: () =>
        withFixture(async ({ workingState, ctx, otherTenantCtx }) => {
          assert.equal(await workingState.getState(ctx, 'scope-1'), undefined);

          const framed = await workingState.setFrame(ctx, {
            scopeId: 'scope-1',
            goalId: 'goal-1',
            goalSummary: 'Pinned operator objective',
            fence: ['src/core/', 'tests/unit/'],
          });
          assert.equal(framed.operatorGoalSummary, 'Pinned operator objective');
          assert.deepEqual(framed.fence, ['src/core/', 'tests/unit/']);
          assert.equal(framed.modelWritten, false);
          assert.equal(framed.version, 1);

          // Model update cannot alter operatorGoalSummary or fence and flips modelWritten -> true
          const updated = await workingState.updateState(ctx, {
            scopeId: 'scope-1',
            goalSummary: 'Model working note',
            addKnown: ['baseline verified'],
            next: ['apply fix'],
            fromModel: true,
          });
          assert.equal(updated.operatorGoalSummary, 'Pinned operator objective');
          assert.deepEqual(updated.fence, ['src/core/', 'tests/unit/']);
          assert.equal(updated.goalSummary, 'Model working note');
          assert.equal(updated.modelWritten, true);
          assert.equal(updated.version, 2);

          // Tenant isolation
          assert.equal(await workingState.getState(otherTenantCtx, 'scope-1'), undefined);
          assert.deepEqual(await workingState.listStates(otherTenantCtx), []);
        }),
    },
    {
      name: 'maintains monotonic append-only tried and deduplicated never lists',
      run: () =>
        withFixture(async ({ workingState, ctx }) => {
          const s1 = await workingState.updateState(ctx, {
            scopeId: 'scope-mono',
            appendTried: [{ approach: 'first-approach', outcome: 'failed', note: 'timed out' }],
            appendNever: ['Do not disable checks', 'do not disable checks'],
            addKnown: ['fact-1', 'fact-1'],
          });
          assert.equal(s1.tried.length, 1);
          assert.equal(s1.tried[0]!.attempt, 1);
          assert.deepEqual(s1.never, ['Do not disable checks']);
          assert.deepEqual(s1.known, ['fact-1']);

          const s2 = await workingState.updateState(ctx, {
            scopeId: 'scope-mono',
            appendTried: [{ approach: 'second-approach', outcome: 'passed' }],
            appendNever: ['Do not disable checks', 'Never edit generated files'],
          });
          assert.equal(s2.tried.length, 2);
          assert.equal(s2.tried[0]!.approach, 'first-approach');
          assert.equal(s2.tried[1]!.attempt, 2);
          assert.deepEqual(s2.never, ['Do not disable checks', 'Never edit generated files']);
        }),
    },
    {
      name: 'an update counts as untrusted unless the caller passes fromModel: false',
      run: () =>
        withFixture(async ({ workingState, ctx }) => {
          const vouched = await workingState.updateState(ctx, { scopeId: 'scope-trust', addKnown: ['operator fact'], fromModel: false });
          assert.equal(vouched.modelWritten, false);
          const unsaid = await workingState.updateState(ctx, { scopeId: 'scope-trust', addKnown: ['relayed text'] });
          assert.equal(unsaid.modelWritten, true);
          // Sticky: a later vouched edit does not make the ledger trusted again.
          const later = await workingState.updateState(ctx, { scopeId: 'scope-trust', addKnown: ['another fact'], fromModel: false });
          assert.equal(later.modelWritten, true);
        }),
    },
  ];
}
