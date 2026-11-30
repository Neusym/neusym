import assert from 'node:assert/strict';
import type { OperationsPort } from '@neusym/contract-operations';
import type { EventContract, PortContract, RuntimeContext } from '@neusym/sdk';
import contractJson from '../contract.json' with { type: 'json' };

export const SAGA_PORT = 'saga@1' as const;

export const SAGA_CONTRACT: PortContract = {
  port: SAGA_PORT,
  kind: 'kit',
  capabilities: contractJson.capabilities,
  description: contractJson.description,
};

export const EVENT_SAGA_CHANGED = 'saga.changed' as const;
export const EVENT_SAGA_COMPENSATION_FAILED = 'saga.compensation_failed' as const;

export const SAGA_EVENTS: readonly EventContract[] = contractJson.events as readonly EventContract[];

export const SAGA_REGISTER_STEP_TOOL = 'saga.register_step' as const;
export const SAGA_GET_TOOL = 'saga.get' as const;

export const CODE_SAGA_NOT_FOUND = 'SAGA_NOT_FOUND' as const;
export const CODE_SAGA_NOT_ACTIVE = 'SAGA_NOT_ACTIVE' as const;
export const CODE_SAGA_ALREADY_COMPLETED = 'SAGA_ALREADY_COMPLETED' as const;
export const CODE_SAGA_STEP_LIMIT = 'SAGA_STEP_LIMIT' as const;
export const CODE_SAGA_INVALID = 'SAGA_INVALID' as const;
export const CODE_SAGA_BUDGET_BLOCKED = 'SAGA_BUDGET_BLOCKED' as const;

export type SagaStatus =
  | 'active'
  | 'completed'
  | 'compensating'
  | 'compensated'
  | 'needs_reconciliation'
  | 'compensation_failed';

export type SagaStepStatus =
  | 'registered'
  | 'confirmed'
  | 'rejected'
  | 'compensating'
  | 'compensated'
  | 'skipped'
  | 'failed';

export type SagaFailurePolicy = 'compensate_all' | 'manual';

export interface SagaRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly sagaKey: string;
  readonly rootTaskId?: string;
  readonly goalId?: string;
  readonly failurePolicy: SagaFailurePolicy;
  readonly status: SagaStatus;
  readonly reason?: string;
  readonly blockedStepKey?: string;
  readonly blockedOpKey?: string;
  /** Lease expiration (epoch ms) guarding concurrent `compensateSaga` / sweeper takeovers. */
  readonly compensationLeaseExpiresAtMs?: number;
  /**
   * Passes claimed in the current compensation run. Taking over a pass that did not finish (it
   * crashed, stalled past its lease, or was superseded) adds one; a run that starts, or resumes from
   * `needs_reconciliation` or `compensation_failed`, starts again at 1. Past `maxCompensationAttempts`
   * the saga ends `compensation_failed`.
   */
  readonly compensationAttempts?: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface SagaStepRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly sagaId: string;
  readonly stepKey: string;
  readonly order: number;
  readonly branchId?: string;
  readonly branchTaskId?: string;
  readonly forwardOpKey: string;
  readonly forwardToolName: string;
  readonly compensateToolName: string;
  readonly compensateArgs: Readonly<Record<string, unknown>>;
  readonly compensationOpKey: string;
  readonly status: SagaStepStatus;
  readonly errorCode?: string;
  readonly errorMessage?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface BeginSagaInput {
  readonly sagaKey: string;
  readonly rootTaskId?: string;
  readonly goalId?: string;
  readonly failurePolicy?: SagaFailurePolicy;
}

export interface RegisterSagaStepInput {
  readonly stepKey: string;
  readonly order?: number;
  readonly branchId?: string;
  readonly branchTaskId?: string;
  readonly forwardOpKey: string;
  readonly forwardToolName: string;
  readonly compensateToolName: string;
  readonly compensateArgs: Readonly<Record<string, unknown>>;
}

export interface ListSagasFilter {
  readonly status?: SagaStatus;
  readonly rootTaskId?: string;
}

export interface CompensateSagaInput {
  readonly reason?: string;
}

export interface CompensateSagaResult {
  readonly saga: SagaRecord;
  readonly steps: readonly SagaStepRecord[];
  readonly compensatedStepKeys: readonly string[];
  readonly skippedStepKeys: readonly string[];
  readonly blockedStepKey?: string;
  readonly failedStepKey?: string;
}

export interface ResumeStalledSagasOptions {
  readonly limit?: number;
}

export interface ResumeStalledSagasResult {
  readonly scanned: number;
  readonly compensated: number;
  readonly needsReconciliation: number;
  readonly failed: number;
}

export interface SagaChangedPayload {
  readonly sagaId: string;
  readonly sagaKey: string;
  readonly status: SagaStatus;
  readonly previousStatus?: SagaStatus;
  readonly rootTaskId?: string;
}

export interface SagaCompensationFailedPayload {
  readonly sagaId: string;
  readonly sagaKey: string;
  readonly stepKey: string;
  readonly compensateToolName: string;
  readonly errorCode?: string;
}

export interface SagaPort {
  beginSaga(ctx: RuntimeContext, input: BeginSagaInput): Promise<SagaRecord>;
  registerStep(ctx: RuntimeContext, sagaId: string, input: RegisterSagaStepInput): Promise<SagaStepRecord>;
  getSaga(
    ctx: RuntimeContext,
    sagaId: string
  ): Promise<{ readonly saga: SagaRecord; readonly steps: readonly SagaStepRecord[] } | undefined>;
  listSagas(ctx: RuntimeContext, filter?: ListSagasFilter): Promise<readonly SagaRecord[]>;
  completeSaga(ctx: RuntimeContext, sagaId: string): Promise<SagaRecord>;
  /**
   * Runs (or resumes) the saga's compensation. A pass that meets an operation still `PREPARED` or
   * `UNKNOWN` stops in `needs_reconciliation` (`blockedOpKey`); the provider resumes it by itself
   * once that operation settles (`operation.changed` to `CONFIRMED` or `REJECTED`).
   */
  compensateSaga(ctx: RuntimeContext, sagaId: string, input?: CompensateSagaInput): Promise<CompensateSagaResult>;
  /**
   * Sweeps `compensating` sagas whose lease has expired, taking over via CAS fence and completing
   * remaining reverse-order compensations idempotently (or escalating after `maxCompensationAttempts`).
   */
  resumeStalledCompensations?(
    ctx: RuntimeContext,
    options?: ResumeStalledSagasOptions
  ): Promise<ResumeStalledSagasResult>;
}

export interface SagaContractFixture {
  readonly saga: SagaPort;
  readonly operations: OperationsPort;
  readonly ctx: RuntimeContext;
  readonly otherTenantCtx: RuntimeContext;
  /** Runs a journaled forward tool call under `opKey` that settles as CONFIRMED. */
  runForwardConfirmed(opKey: string, label: string): Promise<void>;
  /** Runs a journaled forward tool call under `opKey` that settles as REJECTED. */
  runForwardRejected(opKey: string, label: string): Promise<void>;
  /** Runs a journaled forward tool call under `opKey` that fails ambiguously as UNKNOWN. */
  runForwardUnknown(opKey: string, label: string): Promise<void>;
  /** Tool name registered for compensating forward actions (records compensated labels in order). */
  readonly compensateToolName: string;
  /** Returns the chronological list of compensated labels invoked so far. */
  getCompensatedLabels(): readonly string[];
  drainEvents?(tenantId: string): Promise<unknown>;
  cleanup?: () => Promise<void> | void;
}

export interface SagaContractCase {
  readonly name: string;
  run(): Promise<void>;
}

export function buildSagaContractCases(
  createFixture: () => Promise<SagaContractFixture> | SagaContractFixture
): readonly SagaContractCase[] {
  return [
    {
      name: 'begins sagas idempotently by sagaKey with tenant isolation and completes cleanly',
      run: async () => {
        const f = await createFixture();
        try {
          const s1 = await f.saga.beginSaga(f.ctx, { sagaKey: 'wf-1' });
          const s2 = await f.saga.beginSaga(f.ctx, { sagaKey: 'wf-1' });
          assert.equal(s1.id, s2.id);
          assert.equal(s1.status, 'active');

          assert.equal(await f.saga.getSaga(f.otherTenantCtx, s1.id), undefined);
          assert.deepEqual(await f.saga.listSagas(f.otherTenantCtx), []);

          const completed = await f.saga.completeSaga(f.ctx, s1.id);
          assert.equal(completed.status, 'completed');

          await assert.rejects(
            () => f.saga.compensateSaga(f.ctx, s1.id, { reason: 'too late' }),
            (err: unknown) => (err as { code?: string })?.code === CODE_SAGA_ALREADY_COMPLETED
          );
        } finally {
          await f.cleanup?.();
        }
      },
    },
    {
      name: 'compensates confirmed steps in strict reverse order and skips rejected steps',
      run: async () => {
        const f = await createFixture();
        try {
          const s = await f.saga.beginSaga(f.ctx, { sagaKey: 'wf-reverse' });
          await f.saga.registerStep(f.ctx, s.id, {
            stepKey: 'step-1',
            order: 1,
            forwardOpKey: 'fwd-1',
            forwardToolName: 'ext.forward',
            compensateToolName: f.compensateToolName,
            compensateArgs: { label: 'L1' },
          });
          await f.saga.registerStep(f.ctx, s.id, {
            stepKey: 'step-2',
            order: 2,
            forwardOpKey: 'fwd-2',
            forwardToolName: 'ext.forward',
            compensateToolName: f.compensateToolName,
            compensateArgs: { label: 'L2' },
          });
          await f.saga.registerStep(f.ctx, s.id, {
            stepKey: 'step-3',
            order: 3,
            forwardOpKey: 'fwd-3',
            forwardToolName: 'ext.forward',
            compensateToolName: f.compensateToolName,
            compensateArgs: { label: 'L3' },
          });

          await f.runForwardConfirmed('fwd-1', 'L1');
          await f.runForwardRejected('fwd-2', 'L2');
          await f.runForwardConfirmed('fwd-3', 'L3');
          await f.drainEvents?.(f.ctx.tenantId);

          const res = await f.saga.compensateSaga(f.ctx, s.id, { reason: 'downstream failed' });
          assert.equal(res.saga.status, 'compensated');
          assert.deepEqual(res.compensatedStepKeys, ['step-3', 'step-1']);
          assert.deepEqual(res.skippedStepKeys, ['step-2']);
          assert.deepEqual(f.getCompensatedLabels(), ['L3', 'L1']);

          // Re-invoking compensateSaga is idempotent and does not double-compensate
          const replay = await f.saga.compensateSaga(f.ctx, s.id);
          assert.equal(replay.saga.status, 'compensated');
          assert.deepEqual(f.getCompensatedLabels(), ['L3', 'L1']);
        } finally {
          await f.cleanup?.();
        }
      },
    },
    {
      name: 'pauses in needs_reconciliation when a forward operation is UNKNOWN and resumes after reconciliation',
      run: async () => {
        const f = await createFixture();
        try {
          const s = await f.saga.beginSaga(f.ctx, { sagaKey: 'wf-unknown' });
          await f.saga.registerStep(f.ctx, s.id, {
            stepKey: 'step-1',
            order: 1,
            forwardOpKey: 'fwd-u1',
            forwardToolName: 'ext.forward',
            compensateToolName: f.compensateToolName,
            compensateArgs: { label: 'U1' },
          });
          await f.saga.registerStep(f.ctx, s.id, {
            stepKey: 'step-2',
            order: 2,
            forwardOpKey: 'fwd-u2',
            forwardToolName: 'ext.forward',
            compensateToolName: f.compensateToolName,
            compensateArgs: { label: 'U2' },
          });

          await f.runForwardConfirmed('fwd-u1', 'U1');
          await f.runForwardUnknown('fwd-u2', 'U2');
          await f.drainEvents?.(f.ctx.tenantId);

          const paused = await f.saga.compensateSaga(f.ctx, s.id, { reason: 'abort' });
          assert.equal(paused.saga.status, 'needs_reconciliation');
          assert.equal(paused.blockedStepKey, 'step-2');
          assert.deepEqual(f.getCompensatedLabels(), []);

          await f.operations.reconcileOperation(f.ctx, 'fwd-u2', {
            status: 'CONFIRMED',
            note: 'Verified applied externally',
          });
          if (f.drainEvents) {
            // Settling the blocking operation resumes the compensation without another call.
            await f.drainEvents(f.ctx.tenantId);
            assert.equal((await f.saga.getSaga(f.ctx, s.id))?.saga.status, 'compensated');
            assert.deepEqual(f.getCompensatedLabels(), ['U2', 'U1']);
          }

          const resumed = await f.saga.compensateSaga(f.ctx, s.id, { reason: 'resume after reconcile' });
          assert.equal(resumed.saga.status, 'compensated');
          assert.deepEqual(f.getCompensatedLabels(), ['U2', 'U1']);
        } finally {
          await f.cleanup?.();
        }
      },
    },
  ];
}
