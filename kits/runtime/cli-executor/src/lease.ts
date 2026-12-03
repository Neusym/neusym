import type { BlackboardPort } from '@neusym/contract-blackboard';
import type { TaskRecord } from '@neusym/contract-tasks';
import { CODE_CAS_CONFLICT, CODE_FENCE_STALE } from '@neusym/lib-kit-helpers';
import { snapshot, type CliRun } from './cli-run.js';
import { CODE_CLI_LEASE_INVALID, CODE_CLI_LEASE_REQUIRED, HALT_REQUEUE_LIMIT_EXCEEDED } from './constants.js';
import { deadlockYieldPause, leaseRefusalAction, releaseRunLeases } from './lease-refusal.js';
import { errorCodeOf } from './parsing.js';
import type { LeaseSpec } from './types.js';

/**
 * Acquires the blackboard path lease the task asks for (`procedureInput.lease`), or that
 * `requireBlackboardLease` demands, and keeps it on `cliRun.heldLease`. Returns the task when the run
 * cannot go ahead: failed for a lease it can never get, requeued (up to `maxLeaseRequeues`) on
 * contention, halted past that.
 */
export const acquireRunLease = async (
  cliRun: CliRun,
  leaseSpec: LeaseSpec | undefined,
  effectiveLeaseTtlMs: number | undefined
): Promise<TaskRecord | undefined> => {
  const { ctx, task, run, tasks, blackboard, step } = cliRun;
  const { requireBlackboardLease, leaseConflictBehavior, maxLeaseRequeues } = cliRun.rt;
  if (leaseSpec !== undefined || requireBlackboardLease) {
    if (!blackboard || !leaseSpec) {
      return tasks.transitionTask(ctx, task.id, 'failed', {
        haltCode: CODE_CLI_LEASE_REQUIRED,
        haltReason: !blackboard
          ? `Task "${task.id}" requires blackboard@1 for path leases, which is not bound.`
          : `Task "${task.id}" omits procedureInput.lease.`,
      });
    }
    let acq: Awaited<ReturnType<BlackboardPort['acquireLease']>>;
    try {
      acq = await blackboard.acquireLease(ctx, {
        resourceScope: leaseSpec.resourceScope,
        paths: leaseSpec.paths,
        ...(leaseSpec.mode !== undefined ? { mode: leaseSpec.mode } : {}),
        ttlMs: effectiveLeaseTtlMs,
        holderRunId: run.id,
      });
    } catch (err) {
      // A coded refusal (a TTL over the blackboard's maximum, too many leases on the scope, a bad
      // path) repeats on every retry: fail the task with it instead of throwing into the worker.
      // Transient concurrency errors (`FENCE_STALE`, `CAS_CONFLICT`) are retried/requeued instead.
      const code = errorCodeOf(err);
      if (code === undefined || code === CODE_FENCE_STALE) throw err;
      if (code === CODE_CAS_CONFLICT) {
        if (leaseConflictBehavior === 'requeue') {
          const requeues = (cliRun.leaseRequeues?.step === step ? cliRun.leaseRequeues.count : 0) + 1;
          if (requeues > maxLeaseRequeues) {
            return tasks.transitionTask(ctx, task.id, 'halted', {
              haltCode: HALT_REQUEUE_LIMIT_EXCEEDED,
              haltReason: `Step ${step} hit transient blackboard CAS conflict ${requeues} times in a row (limit ${maxLeaseRequeues}).`,
            });
          }
          cliRun.leaseRequeues = { step, count: requeues };
          await tasks.saveCheckpoint(ctx, run.id, snapshot(cliRun));
          return tasks.transitionTask(ctx, task.id, 'queued', {
            haltCode: CODE_CAS_CONFLICT,
            haltReason: err instanceof Error ? err.message : String(err),
            requeues,
          });
        }
        throw err;
      }
      return tasks.transitionTask(ctx, task.id, 'failed', {
        haltCode: CODE_CLI_LEASE_INVALID,
        haltReason: `The blackboard refused the path lease (${code}): ${err instanceof Error ? err.message : String(err)}`,
      });
    }
    if (!acq.ok) {
      const refusal = leaseRefusalAction(acq, leaseSpec.resourceScope, leaseConflictBehavior);
      if (refusal.releaseOwnLeases) await releaseRunLeases(blackboard, ctx, task.id, run.id);
      if (refusal.kind === 'requeue') {
        const requeues = (cliRun.leaseRequeues?.step === step ? cliRun.leaseRequeues.count : 0) + 1;
        if (requeues > maxLeaseRequeues) {
          return tasks.transitionTask(ctx, task.id, 'halted', {
            haltCode: HALT_REQUEUE_LIMIT_EXCEEDED,
            haltReason: `Step ${step} conflicted on blackboard lease ${requeues} times in a row (limit ${maxLeaseRequeues}): ${refusal.reason}`,
          });
        }
        cliRun.leaseRequeues = { step, count: requeues };
        await tasks.saveCheckpoint(ctx, run.id, snapshot(cliRun));
        if (refusal.releaseOwnLeases) await deadlockYieldPause(run.id, requeues);
        return tasks.transitionTask(ctx, task.id, 'queued', {
          haltCode: refusal.haltCode,
          haltReason: refusal.reason,
          requeues,
        });
      }
      return tasks.transitionTask(ctx, task.id, 'failed', { haltCode: refusal.haltCode, haltReason: refusal.reason });
    }
    cliRun.heldLease = acq.lease;
    if (cliRun.leaseRequeues !== undefined) {
      cliRun.leaseRequeues = undefined;
      try {
        await tasks.saveCheckpoint(ctx, run.id, snapshot(cliRun));
      } catch (err) {
        // Not yet inside the try that releases the lease: release it here before giving up.
        await blackboard.releaseLease(ctx, cliRun.heldLease.id).catch(() => undefined);
        throw err;
      }
    }
  }
  return undefined;
};
