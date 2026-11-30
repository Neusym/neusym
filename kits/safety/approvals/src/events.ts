import type { ApprovalsPort } from '@neusym/contract-approvals';
import { EVENT_GOAL_REVISED, type GoalRevisedPayload } from '@neusym/contract-goals';
import { TIMER_SIGNAL_KIND } from '@neusym/contract-scheduler';
import { EVENT_SIGNAL_RESOLVED, type SignalResolvedPayload } from '@neusym/contract-tasks';
import type { KitInstance } from '@neusym/sdk';
import { APPROVAL_ESCALATE_TIMER_PREFIX, APPROVAL_EXPIRY_TIMER_PREFIX } from './constants.js';
import { escalateIfDue, expireIfDue, markStale } from './requests.js';
import type { ApprovalsRuntime } from './types.js';

export function createApprovalsEvents(rt: ApprovalsRuntime, approvalsPort: ApprovalsPort): NonNullable<KitInstance['events']> {
  return {
    /** An approval's expiry or escalation timer fired. */
    [EVENT_SIGNAL_RESOLVED]: async (ev, ctx) => {
      const signal = (ev.payload ?? {}) as Partial<SignalResolvedPayload>;
      if (signal.kind !== TIMER_SIGNAL_KIND || typeof signal.ref !== 'string') return;
      if (signal.ref.startsWith(APPROVAL_EXPIRY_TIMER_PREFIX)) {
        // The approval's own expiry time decides, so no timer can expire an approval early.
        await expireIfDue(rt, ctx, signal.ref.slice(APPROVAL_EXPIRY_TIMER_PREFIX.length));
        return;
      }
      if (signal.ref.startsWith(APPROVAL_ESCALATE_TIMER_PREFIX)) {
        const rest = signal.ref.slice(APPROVAL_ESCALATE_TIMER_PREFIX.length);
        const sep = rest.lastIndexOf(':');
        if (sep <= 0) return;
        const approvalId = rest.slice(0, sep);
        const stepIndex = Number(rest.slice(sep + 1));
        if (!Number.isInteger(stepIndex) || stepIndex < 0) return;
        await escalateIfDue(rt, ctx, approvalId, stepIndex);
      }
    },
    [EVENT_GOAL_REVISED]: async (ev, ctx) => {
      const payload = (ev.payload ?? {}) as Partial<GoalRevisedPayload>;
      if (typeof payload.goalId !== 'string' || typeof payload.revision !== 'number') return;
      // Only this goal's open approvals can go stale: two index lookups, whatever else the tenant holds.
      const open = [
        ...(await approvalsPort.listApprovals(ctx, { goalId: payload.goalId, status: 'pending' })),
        ...(await approvalsPort.listApprovals(ctx, { goalId: payload.goalId, status: 'approved' })),
      ];
      for (const a of open) {
        if (
          (a.status === 'pending' || a.status === 'approved') &&
          a.goalRevision !== undefined &&
          a.goalRevision < payload.revision
        ) {
          await markStale(
            rt,
            ctx,
            a.id,
            `Goal "${payload.goalId}" revised to revision ${payload.revision} (approval bound to ${a.goalRevision}).`
          );
        }
      }
    },
  };
}
