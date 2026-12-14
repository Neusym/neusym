import assert from 'node:assert/strict';
import type { TaskRecord, TasksPort } from '@neusym/contract-tasks';
import type { ContextItem, EventContract, ExtensionPointContract, JsonSchema, PortContract, RuntimeContext } from '@neusym/sdk';
import contractJson from '../contract.json' with { type: 'json' };

export const DELEGATION_PORT = 'delegation@1' as const;

export const EVENT_DELEGATION_DISPUTE_OPENED = 'delegation.dispute_opened' as const;
export const EVENT_DELEGATION_BARRIER_TIMED_OUT = 'delegation.barrier_timed_out' as const;

export const DELEGATION_EVENTS: readonly EventContract[] = (contractJson.events ?? []) as readonly EventContract[];

export interface DelegationDisputeOpenedPayload {
  readonly disputeId: string;
  readonly taskId: string;
  readonly arbiterId: string;
  readonly positionCount: number;
  readonly expiresAtMs?: number;
}

export interface DelegationBarrierTimedOutPayload {
  readonly kind: string;
  readonly ref: string;
  readonly taskId: string;
  readonly decision: string;
}

export const DELEGATION_CONTRACT: PortContract = {
  port: DELEGATION_PORT,
  kind: 'kit',
  capabilities: contractJson.capabilities,
  description: contractJson.description,
};

/** Guards checked before spawning a delegated sub-task; run by the `delegation@1` provider. */
export const POINT_DELEGATION_SPAWN = 'delegation.spawn' as const;

/** The extension points this contract owns. */
export const DELEGATION_POINTS: readonly ExtensionPointContract[] =
  contractJson.points as readonly ExtensionPointContract[];

/** Signal kind emitted when a delegated child task finishes (`ref` is `DelegationRecord.id`). */
export const DELEGATION_SIGNAL_KIND = 'delegation' as const;
/** Signal kind emitted when a named arbiter resolves a dispute (`ref` is `DisputeRecord.id`). */
export const DISPUTE_SIGNAL_KIND = 'dispute' as const;
/** Optional tool name registered by `delegation@1` when `tools@1` is bound. */
export const DELEGATION_DELEGATE_TOOL = 'delegation.delegate' as const;
export const DELEGATION_START_TOOL = 'delegation.start' as const;
export const DELEGATION_START_MANY_TOOL = 'delegation.start_many' as const;
export const DELEGATION_AWAIT_TOOL = 'delegation.await' as const;
/** Signal kind emitted when a delegation barrier resolves (`ref` is `DelegationBarrierRecord.id`). */
export const DELEGATION_BARRIER_WAIT_KIND = 'delegation_barrier' as const;
/** Halt code applied to non-terminal sibling tasks when an `any` barrier completes first. */
export const HALT_SIBLING_RESOLVED = 'SIBLING_RESOLVED' as const;
/** Refusal when a task attempts to await a delegation it does not own. */
export const CODE_DELEGATION_NOT_OWNED = 'DELEGATION_NOT_OWNED' as const;
/**
 * Halt code of a delegated child task still running when the wait its parent set a deadline on
 * expired (`awaitDelegations` `timeoutMs`, `delegation.await` / `delegation.delegate` `timeoutMs`,
 * or the provider's default wait timeout). Its delegation fails with this code, so the wait ends.
 */
export const HALT_DELEGATION_WAIT_TIMED_OUT = 'DELEGATION_WAIT_TIMED_OUT' as const;
/**
 * Halt code of a delegated child task still running when its parent task was halted, failed or
 * blocked: nobody is left to use its result, so it stops spending the shared budget scope. It
 * applies down the tree (the child's own children are halted the same way).
 */
export const HALT_DELEGATION_PARENT_ENDED = 'DELEGATION_PARENT_ENDED' as const;
/**
 * Refusal when a deadline (a wait `timeoutMs`, a dispute `expiresAtMs`) is asked for but cannot be
 * kept: `scheduler@1` is not bound or would not schedule the timer. Nothing is recorded.
 */
export const CODE_DELEGATION_TIMEOUT_UNSCHEDULABLE = 'DELEGATION_TIMEOUT_UNSCHEDULABLE' as const;

/**
 * A non-read action refused inside an isolated reader (`SpawnDelegationInput.isolatedReader`), or
 * any task it delegated in turn: a reader reads untrusted content, so it never writes, and the
 * credentials of write tools are never leased for it.
 */
export const CODE_READER_WRITE_FORBIDDEN = 'READER_WRITE_FORBIDDEN' as const;
/** An isolated reader finished without a structured output its extractor's schema accepts. */
export const CODE_READER_OUTPUT_INVALID = 'READER_OUTPUT_INVALID' as const;
/** An isolated reader ended without completing (failed, halted, or cancelled). */
export const CODE_READER_FAILED = 'READER_FAILED' as const;

export interface DelegationSpawnInput {
  readonly taskId?: string;
  readonly goalId?: string;
  readonly scopeId?: string;
  readonly parentTaskId?: string;
  readonly depth?: number;
  readonly assignee?: string;
}

export type DelegationStatus = 'active' | 'completed' | 'failed';

export interface DelegationRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly parentTaskId: string;
  readonly childTaskId: string;
  readonly scopeId: string;
  readonly goalId?: string;
  readonly depth: number;
  readonly assignee?: string;
  readonly arbiterId?: string;
  readonly parentRunId?: string;
  readonly callId?: string;
  readonly status: DelegationStatus;
  readonly output?: string;
  readonly structuredOutput?: unknown;
  readonly haltCode?: string;
  readonly haltReason?: string;
  readonly childTainted?: boolean;
  /** The child is an isolated reader: read-only, whatever it delegates in turn is one too. */
  readonly isolatedReader?: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly completedAt?: string;
}

export interface SpawnDelegationInput {
  readonly parentTaskId: string;
  readonly prompt: string;
  readonly contextItems?: readonly ContextItem[];
  readonly assignee?: string;
  readonly arbiterId?: string;
  readonly outputSchema?: JsonSchema;
  readonly parentRunId?: string;
  readonly callId?: string;
  readonly agentDefId?: string;
  /** The agent the child task asks for by name (resolved when its run starts); not with `agentDefId`. */
  readonly agentDefName?: string;
  readonly workerRole?: string;
  readonly procedureInput?: Readonly<Record<string, unknown>>;
  /**
   * Runs the child as an isolated reader (the Reader/Actor pattern): every `action.authorize` of a
   * non-read call made in it, or in anything it delegates, is refused (`READER_WRITE_FORBIDDEN`),
   * so it can read untrusted content and return only a structured output. Its own run is tainted
   * as usual; what makes its output usable by a clean parent is the extractor's declassification
   * schema, checked by tools@1 when the extractor tool is allowlisted.
   */
  readonly isolatedReader?: boolean;
  /** Optional caller-supplied idempotency key for batching/deduplication. */
  readonly batchKey?: string;
}

export interface SpawnBatchInput {
  readonly parentTaskId: string;
  /** Names the batch for its parent. The same key returns the same batch. Default: a hash of the items. */
  readonly batchKey?: string;
  readonly items: readonly Omit<SpawnDelegationInput, 'parentTaskId' | 'batchKey'>[];
}

export interface DelegationBatchRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly parentTaskId: string;
  readonly batchKey: string;
  readonly delegationIds: readonly string[];
  readonly childTaskIds: readonly string[];
  /** `dispatching` until every child task exists; the items are kept until then so a retry can create them. */
  readonly status: 'dispatching' | 'dispatched';
  readonly items?: readonly Omit<SpawnDelegationInput, 'parentTaskId' | 'batchKey'>[];
  readonly createdAt: string;
}

export type DelegationBarrierOutcome = 'all_settled' | 'first_completed' | 'none_completed';

export interface DelegationBarrierRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly parentTaskId: string;
  readonly mode: 'all' | 'any';
  readonly delegationIds: readonly string[];
  readonly status: 'waiting' | 'resolved';
  readonly outcome?: DelegationBarrierOutcome;
  readonly createdAt: string;
  readonly resolvedAt?: string;
  /** When the wait gives up (ms): children still running then are halted with `HALT_DELEGATION_WAIT_TIMED_OUT`. */
  readonly expiresAtMs?: number;
  /** Set once the deadline passed with children still running (`delegation.barrier_timed_out` was emitted). */
  readonly timedOut?: boolean;
}

export interface ListDelegationsOptions {
  readonly limit?: number;
  readonly afterId?: string;
}

export type SpawnDelegationResult =
  | {
      readonly admitted: true;
      readonly delegation: DelegationRecord;
      readonly childTask: TaskRecord;
    }
  | {
      readonly admitted: false;
      readonly code: string;
      readonly reason?: string;
      readonly decidedBy?: string;
    };

export interface DelegationPosition {
  readonly agentId: string;
  readonly proposal: string;
  readonly rationale?: string;
  readonly evidenceIds?: readonly string[];
}

export type DisputeStatus = 'open' | 'resolved';

export interface DisputeRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly taskId: string;
  readonly topic: string;
  readonly positions: readonly DelegationPosition[];
  readonly arbiterId: string;
  readonly status: DisputeStatus;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly resolvedAt?: string;
  readonly resolvedBy?: string;
  readonly chosenAgentId?: string;
  readonly decision?: string;
  readonly rationale?: string;
  readonly expiresAtMs?: number;
  readonly timeoutDecision?: string;
  readonly timedOut?: boolean;
}

export interface RaiseDisputeInput {
  readonly taskId: string;
  readonly topic: string;
  readonly positions: readonly DelegationPosition[];
  readonly arbiterId?: string;
  /** When true, parks the running task waiting on `{ kind: 'dispute', ref: dispute.id }`. */
  readonly parkTask?: boolean;
  /** Optional wall-clock expiry timestamp (ms): the dispute then resolves with `timeoutDecision`. Needs `scheduler@1`; a deadline that cannot be scheduled refuses the dispute with `CODE_DELEGATION_TIMEOUT_UNSCHEDULABLE` and nothing is recorded. */
  readonly expiresAtMs?: number;
  /** Decision text used if the dispute times out (default `'timeout'`). */
  readonly timeoutDecision?: string;
}

export interface ResolveDisputeInput {
  readonly disputeId: string;
  readonly decision: string;
  readonly chosenAgentId?: string;
  readonly rationale?: string;
}

export interface DelegationPort {
  spawn(ctx: RuntimeContext, input: SpawnDelegationInput): Promise<SpawnDelegationResult>;
  spawnBatch?(
    ctx: RuntimeContext,
    input: SpawnBatchInput
  ): Promise<{ readonly batch: DelegationBatchRecord; readonly delegations: readonly DelegationRecord[] }>;
  /**
   * Records (or finds) the parent's barrier over `delegationIds`. With `timeoutMs` (or the
   * provider's default wait timeout), a new barrier gets `expiresAtMs`; children still running then
   * are halted (`HALT_DELEGATION_WAIT_TIMED_OUT`), which settles the barrier and wakes the parent.
   * A deadline that cannot be scheduled is refused with `CODE_DELEGATION_TIMEOUT_UNSCHEDULABLE`.
   */
  awaitDelegations?(
    ctx: RuntimeContext,
    input: { readonly delegationIds: readonly string[]; readonly mode: 'all' | 'any'; readonly timeoutMs?: number }
  ): Promise<{ readonly barrier: DelegationBarrierRecord; readonly delegations: readonly DelegationRecord[] }>;
  getDelegation(ctx: RuntimeContext, delegationId: string): Promise<DelegationRecord | undefined>;
  listForParent(
    ctx: RuntimeContext,
    parentTaskId: string,
    options?: ListDelegationsOptions
  ): Promise<readonly DelegationRecord[]>;
  getByChildTask(ctx: RuntimeContext, childTaskId: string): Promise<DelegationRecord | undefined>;
  raiseDispute(ctx: RuntimeContext, input: RaiseDisputeInput): Promise<DisputeRecord>;
  getDispute(ctx: RuntimeContext, disputeId: string): Promise<DisputeRecord | undefined>;
  listDisputes(
    ctx: RuntimeContext,
    filter?: { readonly taskId?: string; readonly status?: DisputeStatus }
  ): Promise<readonly DisputeRecord[]>;
  resolveDispute(ctx: RuntimeContext, input: ResolveDisputeInput): Promise<DisputeRecord>;
}

export interface DelegationContractFixture {
  delegation: DelegationPort;
  tasks: TasksPort;
  ctx: RuntimeContext;
  arbiterCtx: RuntimeContext;
  otherActorCtx: RuntimeContext;
  otherTenantCtx: RuntimeContext;
  drainEvents: (tenantId: string) => Promise<unknown>;
  cleanup?: () => Promise<void> | void;
}

export type DelegationContractFixtureBuilder = () =>
  | Promise<DelegationContractFixture>
  | DelegationContractFixture;

export interface DelegationContractCase {
  name: string;
  run(): Promise<void>;
}

export function buildDelegationContractCases(
  createFixture: DelegationContractFixtureBuilder
): readonly DelegationContractCase[] {
  const withFixture = async (body: (f: DelegationContractFixture) => Promise<void>): Promise<void> => {
    const fixture = await createFixture();
    try {
      await body(fixture);
    } finally {
      await fixture.cleanup?.();
    }
  };

  return [
    {
      name: 'spawns child tasks inheriting the parent\'s scope and goal, enforces maxDepth, and isolates tenants',
      run: () =>
        withFixture(async ({ delegation, tasks, ctx, arbiterCtx, otherTenantCtx }) => {
          // contract review #26: a child works toward its parent's goal and is charged to it; a parent
          // with no goal has a child with none.
          const goalParent = await tasks.createTask(ctx, { prompt: 'Parent with a goal', goalId: 'goal-delegation-suite' });
          const goalChild = await delegation.spawn(ctx, {
            parentTaskId: goalParent.id,
            prompt: 'Sub-task of a goal',
            assignee: 'agent-a',
            arbiterId: arbiterCtx.actorId,
          });
          assert.equal(goalChild.admitted, true);
          assert.equal(goalChild.childTask.goalId, 'goal-delegation-suite');

          const parent = await tasks.createTask(ctx, { prompt: 'Parent objective' });
          const s1 = await delegation.spawn(ctx, {
            parentTaskId: parent.id,
            prompt: 'Sub-task depth 1',
            assignee: 'agent-a',
            arbiterId: arbiterCtx.actorId,
          });
          assert.equal(s1.admitted, true);
          assert.equal(s1.childTask.goalId, undefined);
          assert.equal(s1.childTask.scopeId, parent.id);
          assert.equal(s1.delegation.scopeId, parent.id);
          assert.equal(s1.delegation.depth, 1);
          assert.equal(s1.delegation.status, 'active');

          assert.equal((await delegation.getDelegation(ctx, s1.delegation.id))?.childTaskId, s1.childTask.id);
          assert.equal((await delegation.getByChildTask(ctx, s1.childTask.id))?.id, s1.delegation.id);
          assert.equal((await delegation.listForParent(ctx, parent.id)).length, 1);

          // Second level (depth 2) succeeds and preserves root parent scopeId
          const s2 = await delegation.spawn(ctx, {
            parentTaskId: s1.childTask.id,
            prompt: 'Sub-task depth 2',
            assignee: 'agent-b',
          });
          assert.equal(s2.admitted, true);
          assert.equal(s2.childTask.scopeId, parent.id);
          assert.equal(s2.delegation.scopeId, parent.id);
          assert.equal(s2.delegation.depth, 2);

          // Third level (depth 3) exceeds default maxDepth (2)
          const s3 = await delegation.spawn(ctx, {
            parentTaskId: s2.childTask.id,
            prompt: 'Sub-task depth 3',
          });
          assert.equal(s3.admitted, false);
          assert.equal(s3.code, 'MAX_DELEGATION_DEPTH_EXCEEDED');

          const dispute = await delegation.raiseDispute(ctx, {
            taskId: parent.id,
            topic: 'Implementation choice',
            positions: [
              { agentId: 'agent-a', proposal: 'Option 1' },
              { agentId: 'agent-b', proposal: 'Option 2' },
            ],
            arbiterId: arbiterCtx.actorId,
          });

          // Cross-tenant reads cannot see the first tenant's delegation or dispute
          assert.equal(await delegation.getDelegation(otherTenantCtx, s1.delegation.id), undefined);
          assert.equal(await delegation.getByChildTask(otherTenantCtx, s1.childTask.id), undefined);
          assert.deepEqual(await delegation.listForParent(otherTenantCtx, parent.id), []);
          assert.equal(await delegation.getDispute(otherTenantCtx, dispute.id), undefined);
          assert.deepEqual(await delegation.listDisputes(otherTenantCtx, { taskId: parent.id }), []);
        }),
    },
    {
      name: 'completes delegation record on terminal child task and emits signal.resolved to wake waiting parent',
      run: () =>
        withFixture(async ({ delegation, tasks, ctx, drainEvents }) => {
          const parent = await tasks.createTask(ctx, { prompt: 'Parent waiting for child' });
          const spawned = await delegation.spawn(ctx, {
            parentTaskId: parent.id,
            prompt: 'Child deliverable',
            assignee: 'agent-a',
          });
          assert.equal(spawned.admitted, true);

          let parentResumed = false;
          tasks.registerExecutor(async (runCtx, task) => {
            if (task.id === parent.id) {
              if (!parentResumed) {
                parentResumed = true;
                return tasks.transitionTask(runCtx, task.id, 'waiting', {
                  waitingFor: { kind: DELEGATION_SIGNAL_KIND, ref: spawned.delegation.id },
                });
              }
              const done = await tasks.completeTask(runCtx, task.id, { output: 'parent done' });
              assert.equal(done.completed, true);
              return done.task;
            }
            const done = await tasks.completeTask(runCtx, task.id, { output: 'child deliverable output' });
            assert.equal(done.completed, true);
            return done.task;
          });

          const parked = await tasks.runTask(ctx, parent.id);
          assert.equal(parked.status, 'waiting');
          assert.deepEqual(parked.waitingFor, { kind: DELEGATION_SIGNAL_KIND, ref: spawned.delegation.id });

          const childDone = await tasks.runTask(ctx, spawned.childTask.id);
          assert.equal(childDone.status, 'completed');
          await drainEvents(ctx.tenantId);

          const rec = await delegation.getDelegation(ctx, spawned.delegation.id);
          assert.equal(rec?.status, 'completed');
          assert.equal(rec?.output, 'child deliverable output');

          const woken = await tasks.getTask(ctx, parent.id);
          assert.equal(woken?.status, 'queued');
          assert.equal(woken?.signal?.kind, DELEGATION_SIGNAL_KIND);
          assert.equal(woken?.signal?.ref, spawned.delegation.id);
        }),
    },
    {
      name: 'enforces named arbiter authority on disputes, prevents double resolution, and wakes parked tasks',
      run: () =>
        withFixture(async ({ delegation, tasks, ctx, arbiterCtx, otherActorCtx, drainEvents }) => {
          assert.ok(arbiterCtx.actorId, 'fixture arbiterCtx must carry actorId');
          const task = await tasks.createTask(ctx, { prompt: 'Conflicting proposals' });

          // Rejects fewer than 2 distinct competing agents or missing arbiter (when no default configured)
          await assert.rejects(
            () =>
              delegation.raiseDispute(ctx, {
                taskId: task.id,
                topic: 'Solo position',
                positions: [
                  { agentId: 'agent-a', proposal: 'A1' },
                  { agentId: 'agent-a', proposal: 'A2' },
                ],
                arbiterId: arbiterCtx.actorId,
              }),
            /distinct/i
          );
          await assert.rejects(
            () =>
              delegation.raiseDispute(ctx, {
                taskId: task.id,
                topic: 'Missing arbiter',
                positions: [
                  { agentId: 'agent-a', proposal: 'A' },
                  { agentId: 'agent-b', proposal: 'B' },
                ],
              }),
            /arbiter/i
          );

          let disputeId = '';
          let resumed = false;
          tasks.registerExecutor(async (runCtx, current) => {
            if (!resumed) {
              resumed = true;
              const raised = await delegation.raiseDispute(runCtx, {
                taskId: current.id,
                topic: 'Which plan to follow',
                positions: [
                  { agentId: 'agent-a', proposal: 'Plan A' },
                  { agentId: 'agent-b', proposal: 'Plan B' },
                ],
                arbiterId: arbiterCtx.actorId,
                parkTask: true,
              });
              disputeId = raised.id;
              return (await tasks.getTask(runCtx, current.id))!;
            }
            const done = await tasks.completeTask(runCtx, current.id, { output: 'executed decision' });
            assert.equal(done.completed, true);
            return done.task;
          });

          const parked = await tasks.runTask(ctx, task.id);
          assert.equal(parked.status, 'waiting');
          assert.deepEqual(parked.waitingFor, { kind: DISPUTE_SIGNAL_KIND, ref: disputeId });

          // Non-arbiter cannot resolve
          await assert.rejects(
            () =>
              delegation.resolveDispute(otherActorCtx, {
                disputeId,
                chosenAgentId: 'agent-a',
                decision: 'Pick Plan A',
              }),
            (err: { code?: string }) => err.code === 'ARBITER_MISMATCH'
          );

          // Invalid chosenAgentId is refused
          await assert.rejects(
            () =>
              delegation.resolveDispute(arbiterCtx, {
                disputeId,
                chosenAgentId: 'unknown-agent',
                decision: 'Invalid choice',
              }),
            /chosenAgentId|position/i
          );

          // Named arbiter resolves once
          const resolved = await delegation.resolveDispute(arbiterCtx, {
            disputeId,
            chosenAgentId: 'agent-a',
            decision: 'Use Plan A',
            rationale: 'Lower risk',
          });
          assert.equal(resolved.status, 'resolved');
          assert.equal(resolved.resolvedBy, arbiterCtx.actorId);
          assert.equal(resolved.chosenAgentId, 'agent-a');

          // Second resolution fails
          await assert.rejects(
            () =>
              delegation.resolveDispute(arbiterCtx, {
                disputeId,
                decision: 'Change mind to Plan B',
              }),
            (err: { code?: string }) => err.code === 'DISPUTE_ALREADY_RESOLVED'
          );

          await drainEvents(ctx.tenantId);
          const woken = await tasks.getTask(ctx, task.id);
          assert.equal(woken?.status, 'queued');
          assert.equal(woken?.signal?.kind, DISPUTE_SIGNAL_KIND);
          assert.equal(woken?.signal?.ref, disputeId);
          assert.equal(woken?.signal?.resolvedBy, arbiterCtx.actorId);
        }),
    },
  ];
}
