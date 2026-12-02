import {
  CODE_CONTRACT_FROZEN,
  CODE_DEADLOCK_YIELD,
  CODE_RESOURCE_LOCK_CONFLICT,
  type AcquireLeaseResult,
  type BlackboardPort,
} from '@neusym/contract-blackboard';
import { stableHash, type RuntimeContext } from '@neusym/sdk';

/** What a run does when the blackboard refuses its path lease. */
export interface LeaseRefusalAction {
  readonly kind: 'requeue' | 'fail';
  readonly haltCode: string;
  readonly reason: string;
  /** A deadlock yield: let go of this run's other leases first, so the cycle breaks. */
  readonly releaseOwnLeases: boolean;
}

/**
 * Maps a refused lease to the run's next move, keeping the blackboard's reason: a frozen contract
 * does not thaw by waiting, so the task fails with `CONTRACT_FROZEN`; a deadlock yield releases
 * what the run holds and backs off (`DEADLOCK_YIELD`); a conflict waits or fails as configured.
 */
export function leaseRefusalAction(
  refusal: Extract<AcquireLeaseResult, { readonly ok: false }>,
  resourceScope: string,
  behavior: 'requeue' | 'fail'
): LeaseRefusalAction {
  if (refusal.code === CODE_CONTRACT_FROZEN) {
    const keys = refusal.frozenContractKeys?.join(', ') ?? 'a frozen contract';
    return {
      kind: 'fail',
      haltCode: CODE_CONTRACT_FROZEN,
      reason: `The path lease on scope "${resourceScope}" covers paths bound by frozen contract(s) ${keys}; waiting does not change that.`,
      releaseOwnLeases: false,
    };
  }
  const holders = refusal.conflictsWith.map((c) => c.holderRunId).join(', ') || 'another run';
  if (refusal.code === CODE_DEADLOCK_YIELD) {
    const cycle = refusal.deadlockCycleRunIds?.join(' -> ');
    return {
      kind: behavior,
      haltCode: CODE_DEADLOCK_YIELD,
      reason: `Path lease on scope "${resourceScope}" would close a wait-for cycle${cycle ? ` (${cycle})` : ''}; this run yields its leases to ${holders}.`,
      releaseOwnLeases: true,
    };
  }
  return {
    kind: behavior,
    haltCode: CODE_RESOURCE_LOCK_CONFLICT,
    reason: `Path lease conflict on scope "${resourceScope}" (held by ${holders}).`,
    releaseOwnLeases: false,
  };
}

/** Releases every lease `runId` holds for `taskId`; a failed release is left to expire. */
export async function releaseRunLeases(
  blackboard: BlackboardPort,
  ctx: RuntimeContext,
  taskId: string,
  runId: string
): Promise<void> {
  const held = await blackboard.listLeases(ctx, { holderTaskId: taskId, limit: 256 }).catch(() => []);
  for (const lease of held) {
    if (lease.holderRunId === runId) await blackboard.releaseLease(ctx, lease.id).catch(() => undefined);
  }
}

/** A short pause (25-125 ms, spread by run and attempt) before a yielding run is requeued. */
export async function deadlockYieldPause(runId: string, attempt: number): Promise<void> {
  const delayMs = 25 + (parseInt(stableHash([runId, attempt]).slice(0, 8), 16) % 100);
  await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
}
