import assert from 'node:assert/strict';
import {
  sha256Hex,
  stableJson,
  type ActionEffectKind,
  type EventContract,
  type PortContract,
  type RuntimeContext,
} from '@nsym/sdk';
import contractJson from '../contract.json' with { type: 'json' };

export const OPERATIONS_PORT = 'operations@1' as const;

export const OPERATIONS_CONTRACT: PortContract = {
  port: OPERATIONS_PORT,
  kind: 'kit',
  capabilities: contractJson.capabilities,
  description: contractJson.description,
};

export const EVENT_OPERATION_CHANGED = 'operation.changed' as const;

export const OPERATIONS_EVENTS: readonly EventContract[] = contractJson.events as readonly EventContract[];

export type OperationStatus = 'PREPARED' | 'CONFIRMED' | 'REJECTED' | 'UNKNOWN';

export interface OperationRecord {
  readonly id: string;
  readonly opKey: string;
  readonly tenantId: string;
  readonly toolName: string;
  readonly effect: ActionEffectKind;
  readonly paramsHash: string;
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
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ReconcileOperationInput {
  status: 'CONFIRMED' | 'REJECTED';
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

/**
 * Deterministic canonical parameter digest for idempotency & parameter-mismatch detection: SHA-256
 * of the stable JSON, like approval and grant digests (review #17: a 53-bit non-cryptographic hash
 * let two different calls collide on one op key's journal record).
 */
export function operationParamsHash(toolName: string, args: Readonly<Record<string, unknown>>): string {
  return sha256Hex(stableJson({ toolName, args }));
}

export interface OperationsPort {
  getByOpKey(ctx: RuntimeContext, opKey: string): Promise<OperationRecord | undefined>;
  listOperations(ctx: RuntimeContext, filter?: ListOperationsFilter): Promise<readonly OperationRecord[]>;
  reconcileOperation(
    ctx: RuntimeContext,
    opKey: string,
    input: ReconcileOperationInput
  ): Promise<OperationRecord>;
}

export interface OperationsContractFixture {
  operations: OperationsPort;
  ctx: RuntimeContext;
  otherTenantCtx: RuntimeContext;
  /** Runs one journaled operation under `opKey`, producing `CONFIRMED`. */
  runConfirmed(opKey: string): Promise<void>;
  /** Runs one journaled operation whose external call fails ambiguously (producing `UNKNOWN`). */
  runUnknown(opKey: string): Promise<void>;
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

          const reconciled = await fixture.operations.reconcileOperation(fixture.ctx, 'op-unknown-1', {
            status: 'CONFIRMED',
            result: { data: { reconciled: true }, untrusted: false },
            note: 'Verified in remote system',
          });
          assert.equal(reconciled.status, 'CONFIRMED');
          assert.equal(reconciled.reconciledNote, 'Verified in remote system');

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
  ];
}
