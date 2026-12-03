import assert from 'node:assert/strict';
import {
  sha256Hex,
  stableJson,
  type ActionEffectKind,
  type EventContract,
  type PortContract,
  type RuntimeContext,
} from '@neusym/sdk';
import contractJson from '../contract.json' with { type: 'json' };

export const OPERATIONS_PORT = 'operations@1' as const;

export const OPERATIONS_CONTRACT: PortContract = {
  port: OPERATIONS_PORT,
  kind: 'kit',
  capabilities: contractJson.capabilities,
  description: contractJson.description,
};

export const EVENT_OPERATION_CHANGED = 'operation.changed' as const;

/**
 * The tool definitively refused the write (`REJECTED`); the default `errorCode` of such a record, and
 * the code a retry of its op key is refused with.
 */
export const CODE_OPERATION_REJECTED = 'OPERATION_REJECTED' as const;
/**
 * The write may or may not have happened (`UNKNOWN`): its op key is refused until the operation is
 * reconciled (a person, or a probe), and an executor halts a task that needs it with this code.
 */
export const CODE_OPERATION_OUTCOME_UNKNOWN = 'OPERATION_OUTCOME_UNKNOWN' as const;
/** An op key reused with a different tool or different arguments. */
export const CODE_OPERATION_PARAMS_MISMATCH = 'OPERATION_PARAMS_MISMATCH' as const;
/** An op key whose write is still `PREPARED` (in flight, or its process stopped mid-call). */
export const CODE_OPERATION_IN_FLIGHT = 'OPERATION_IN_FLIGHT' as const;
/** An op key that is not a non-empty string. */
export const CODE_INVALID_OP_KEY = 'INVALID_OP_KEY' as const;
/** `reconcileOperation` of an op key the tenant has no operation for. */
export const CODE_OPERATION_NOT_FOUND = 'OPERATION_NOT_FOUND' as const;
/** `reconcileOperation` of an operation already `CONFIRMED` or `REJECTED`. */
export const CODE_OPERATION_ALREADY_TERMINAL = 'OPERATION_ALREADY_TERMINAL' as const;
/** `reconcileOperation` with a status other than `CONFIRMED` or `REJECTED`. */
export const CODE_INVALID_RECONCILE_STATUS = 'INVALID_RECONCILE_STATUS' as const;

export const OPERATIONS_EVENTS: readonly EventContract[] = contractJson.events as readonly EventContract[];

export type OperationStatus = 'PREPARED' | 'CONFIRMED' | 'REJECTED' | 'UNKNOWN';

export interface OperationRecord {
  readonly id: string;
  readonly opKey: string;
  readonly tenantId: string;
  readonly toolName: string;
  readonly effect: ActionEffectKind;
  readonly paramsHash: string;
  /** Redacted copy of the authorized tool arguments for autonomous `probeOperation` sweeps. */
  readonly args?: Readonly<Record<string, unknown>>;
  readonly status: OperationStatus;
  readonly taskId?: string;
  readonly runId?: string;
  readonly goalId?: string;
  /**
   * The tool result persisted once CONFIRMED (with leased secret values redacted first, never raw),
   * so a retry returns it without executing again.
   */
  readonly result?: Readonly<Record<string, unknown>>;
  readonly errorCode?: string;
  readonly errorMessage?: string;
  readonly reconciledBy?: string;
  readonly reconciledNote?: string;
  readonly reconciledSource?: 'human' | 'probe';
  /**
   * Set when `reconcileOperation` or `sweepUnknown` settled the outcome.
   */
  readonly reconciledAt?: string;
  /** Number of autonomous `probeOperation` attempts executed while `UNKNOWN`. */
  readonly probeAttempts?: number;
  /** Earliest epoch timestamp (ms) at which the next autonomous probe attempt may run. */
  readonly nextProbeAtMs?: number;
  readonly lastProbeError?: string;
  readonly escalatedAt?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ReconcileOperationInput {
  status: 'CONFIRMED' | 'REJECTED';
  /**
   * What the person found. It is stored as an untrusted action-output envelope (`untrusted: true`),
   * whatever `untrusted` it carries: a reconcile must never mint trusted evidence.
   */
  result?: Readonly<Record<string, unknown>>;
  errorCode?: string;
  errorMessage?: string;
  note?: string;
}

export interface OperationChangedPayload {
  readonly opKey: string;
  readonly status: OperationStatus;
  readonly previousStatus?: OperationStatus;
  readonly toolName: string;
  readonly taskId?: string;
  readonly runId?: string;
}

export interface ListOperationsFilter {
  status?: OperationStatus;
  taskId?: string;
}

export interface SweepUnknownOptions {
  readonly limit?: number;
}

export interface SweepUnknownResult {
  readonly scanned: number;
  readonly confirmed: number;
  readonly rejected: number;
  readonly pending: number;
  readonly escalated: number;
  /**
   * Writes found `PREPARED` for longer than the provider's stale limit (the process running them
   * stopped, or their outcome could not be saved) and marked `UNKNOWN` by this sweep, before probing.
   */
  readonly promoted?: number;
}

/**
 * Deterministic canonical parameter digest for idempotency & parameter-mismatch detection: SHA-256
 * of the stable JSON, like approval and grant digests (review #17: a 53-bit non-cryptographic hash
 * let two different calls collide on one op key's journal record).
 */
export function operationParamsHash(toolName: string, args: Readonly<Record<string, unknown>>): string {
  assertPlainJson(args, 'args');
  return sha256Hex(stableJson({ toolName, args }));
}

/** Refusal when an operation's arguments hold a value JSON cannot carry as it is (contract review #32). */
export const CODE_OPERATION_PARAMS_NOT_JSON = 'OPERATION_PARAMS_NOT_JSON' as const;

/**
 * Throws `CODE_OPERATION_PARAMS_NOT_JSON` unless `value` is plain JSON: null, booleans, strings,
 * finite numbers, arrays and plain objects of those. A `Date`, `Map`, `Set` or class instance turns
 * into `{}` in stable JSON and `NaN`/`Infinity` into `null`, so two different calls would share one
 * digest and one op key's journal record; such arguments are refused instead.
 */
function assertPlainJson(value: unknown, path: string, seen = new Set<object>()): void {
  const refuse = (what: string): never => {
    throw Object.assign(new Error(`Operation ${path} holds ${what}, which JSON cannot carry as it is.`), {
      code: CODE_OPERATION_PARAMS_NOT_JSON,
    });
  };
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) refuse(String(value));
    return;
  }
  if (typeof value !== 'object') refuse(`a ${typeof value}`);
  const obj = value as object;
  if (seen.has(obj)) refuse('a cycle');
  seen.add(obj);
  if (Array.isArray(obj)) {
    obj.forEach((item, i) => assertPlainJson(item, `${path}[${i}]`, seen));
  } else {
    const proto = Object.getPrototypeOf(obj) as unknown;
    if (proto !== Object.prototype && proto !== null) refuse(`a ${(obj as { constructor?: { name?: string } }).constructor?.name ?? 'non-plain'} object`);
    for (const [k, v] of Object.entries(obj)) {
      if (v === undefined) continue;
      assertPlainJson(v, `${path}.${k}`, seen);
    }
  }
  seen.delete(obj);
}

export interface OperationsPort {
  getByOpKey(ctx: RuntimeContext, opKey: string): Promise<OperationRecord | undefined>;
  listOperations(ctx: RuntimeContext, filter?: ListOperationsFilter): Promise<readonly OperationRecord[]>;
  reconcileOperation(
    ctx: RuntimeContext,
    opKey: string,
    input: ReconcileOperationInput
  ): Promise<OperationRecord>;
  /**
   * Probes `UNKNOWN` operations whose tool implements `probeOperation`, settling `CONFIRMED` or
   * `REJECTED` records via CAS and applying exponential backoff + operator escalation on `PENDING`.
   * A write left `PREPARED` past the provider's stale limit is first marked `UNKNOWN` (`promoted`),
   * so a crashed call is probed or escalated instead of blocking its opKey and task for good.
   */
  sweepUnknown?(ctx: RuntimeContext, options?: SweepUnknownOptions): Promise<SweepUnknownResult>;
}

export interface OperationsContractFixture {
  operations: OperationsPort;
  ctx: RuntimeContext;
  otherTenantCtx: RuntimeContext;
  /** Runs one journaled operation under `opKey`, producing `CONFIRMED`. */
  runConfirmed(opKey: string): Promise<void>;
  /** Runs one journaled operation whose external call fails ambiguously (producing `UNKNOWN`). */
  runUnknown(opKey: string): Promise<void>;
  /** Optional helper running an `UNKNOWN` operation backed by a tool implementing `probeOperation`. */
  runProbableUnknown?(
    opKey: string,
    probeBehavior: () => { status: 'CONFIRMED' | 'REJECTED' | 'PENDING'; data?: Record<string, unknown>; reason?: string }
  ): Promise<void>;
  advanceClock?(ms: number): void;
  cleanup?: () => Promise<void> | void;
}

export interface OperationsContractCase {
  name: string;
  run(): Promise<void>;
}

export function buildOperationsContractCases(
  createFixture: () => Promise<OperationsContractFixture> | OperationsContractFixture
): readonly OperationsContractCase[] {
  return [
    {
      name: 'records confirmed operations by opKey with tenant isolation',
      run: async () => {
        const fixture = await createFixture();
        try {
          await fixture.runConfirmed('op-confirmed-1');
          const op = await fixture.operations.getByOpKey(fixture.ctx, 'op-confirmed-1');
          assert.ok(op);
          assert.equal(op.status, 'CONFIRMED');
          assert.equal(op.opKey, 'op-confirmed-1');
          assert.equal(await fixture.operations.getByOpKey(fixture.otherTenantCtx, 'op-confirmed-1'), undefined);
        } finally {
          await fixture.cleanup?.();
        }
      },
    },
    {
      name: 'reconciles UNKNOWN operations to CONFIRMED or REJECTED',
      run: async () => {
        const fixture = await createFixture();
        try {
          await fixture.runUnknown('op-unknown-1');
          const before = await fixture.operations.getByOpKey(fixture.ctx, 'op-unknown-1');
          assert.equal(before?.status, 'UNKNOWN');

          // contract review #33: another tenant can neither see nor settle it.
          assert.equal(await fixture.operations.getByOpKey(fixture.otherTenantCtx, 'op-unknown-1'), undefined);
          await assert.rejects(() =>
            fixture.operations.reconcileOperation(fixture.otherTenantCtx, 'op-unknown-1', { status: 'REJECTED' })
          );
          assert.equal((await fixture.operations.getByOpKey(fixture.ctx, 'op-unknown-1'))?.status, 'UNKNOWN');

          const reconciled = await fixture.operations.reconcileOperation(fixture.ctx, 'op-unknown-1', {
            status: 'CONFIRMED',
            result: { data: { reconciled: true }, untrusted: false },
            note: 'Verified in remote system',
          });
          assert.equal(reconciled.status, 'CONFIRMED');
          assert.equal(reconciled.reconciledNote, 'Verified in remote system');
          // A person's account of an outcome is never trusted, whatever it claims about itself.
          assert.equal(typeof reconciled.reconciledAt, 'string');
          assert.notEqual(reconciled.result?.untrusted, false);
          assert.notEqual((await fixture.operations.getByOpKey(fixture.ctx, 'op-unknown-1'))?.result?.untrusted, false);

          // Already terminal: reconciling again is refused
          await assert.rejects(
            () => fixture.operations.reconcileOperation(fixture.ctx, 'op-unknown-1', { status: 'REJECTED' }),
            /already/i
          );
        } finally {
          await fixture.cleanup?.();
        }
      },
    },
    {
      name: 'sweeps UNKNOWN operations via probeOperation with untrusted-default safety and backoff escalation',
      run: async () => {
        const fixture = await createFixture();
        try {
          if (!fixture.operations.sweepUnknown || !fixture.runProbableUnknown) return;
          let probeMode: 'PENDING' | 'CONFIRMED' | 'REJECTED' = 'PENDING';
          await fixture.runProbableUnknown('op-probe-1', () =>
            probeMode === 'CONFIRMED'
              ? { status: 'CONFIRMED', data: { remoteTx: 'tx-99' } }
              : probeMode === 'REJECTED'
                ? { status: 'REJECTED', reason: 'Declined upstream' }
                : { status: 'PENDING', reason: 'Still settling' }
          );

          const firstSweep = await fixture.operations.sweepUnknown(fixture.ctx);
          assert.equal(firstSweep.pending, 1);
          const afterPending = await fixture.operations.getByOpKey(fixture.ctx, 'op-probe-1');
          assert.equal(afterPending?.status, 'UNKNOWN');
          assert.equal(afterPending?.probeAttempts, 1);
          assert.ok((afterPending?.nextProbeAtMs ?? 0) > fixture.ctx.nowMs());

          // Before backoff elapses, sweep skips it
          const skippedSweep = await fixture.operations.sweepUnknown(fixture.ctx);
          assert.equal(skippedSweep.scanned, 0);

          fixture.advanceClock?.(60_000);
          probeMode = 'CONFIRMED';
          const settledSweep = await fixture.operations.sweepUnknown(fixture.ctx);
          assert.equal(settledSweep.confirmed, 1);
          const settled = await fixture.operations.getByOpKey(fixture.ctx, 'op-probe-1');
          assert.equal(settled?.status, 'CONFIRMED');
          assert.equal(settled?.reconciledSource, 'probe');
          assert.notEqual(settled?.result?.untrusted, false);
        } finally {
          await fixture.cleanup?.();
        }
      },
    },
  ];
}
