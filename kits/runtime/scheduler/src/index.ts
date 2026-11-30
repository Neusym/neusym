import { QUEUE_CONTRACT, QUEUE_PORT, type QueuePlatformKitPort } from '@neusym/contract-queue';
import { SCHEDULER_CONTRACT, SCHEDULER_EVENTS, SCHEDULER_PORT } from '@neusym/contract-scheduler';
import { TASKS_EVENTS } from '@neusym/contract-tasks';
import { TIMERS_CONTRACT, TIMERS_PORT } from '@neusym/contract-timers';
import { TOOLS_CONTRACT } from '@neusym/contract-tools';
import type { KitDefinition } from '@neusym/sdk';
import { SCHEDULER_KIT } from './constants.js';
import { createSchedulerPort } from './scheduler-port.js';
import { createTimersPort } from './timers-port.js';
import { registerWaitTool } from './tools.js';
import type { SchedulerRuntime } from './types.js';

export { SCHEDULER_KIT, TIMER_QUEUE } from './constants.js';

/**
 * Durable one-shot timers on `queue@1`. A timer is a record in the tenant's own collection plus a
 * delayed job on the `timers` queue. The host's `timers@1` `fireDue` leases the due jobs of every
 * tenant and fires each timer in its own tenant (this kit's `contextIssuer` grant): the record turns
 * `fired` in the same commit as its `signal.resolved`, so a timer fires once however often its job is
 * retried, and a cancelled timer's job finds nothing to fire.
 */
export const schedulerKit: KitDefinition = {
  manifest: SCHEDULER_KIT,
  contracts: {
    ports: [SCHEDULER_CONTRACT, TIMERS_CONTRACT, QUEUE_CONTRACT, TOOLS_CONTRACT],
    events: [...TASKS_EVENTS, ...SCHEDULER_EVENTS],
  },
  create(handles, config) {
    const fireBatchSize = config.fireBatchSize as number;
    const leaseMs = config.leaseMs as number;
    const maxAttempts = config.maxAttempts as number;
    const retryAfterMs = config.retryAfterMs as number;
    const waitTool = config.waitTool as boolean;
    const maxWaitSeconds = config.maxWaitSeconds as number;
    const issueContext = handles.issueContext;
    if (!issueContext) {
      throw new Error('scheduler fires timers under contexts it issues: grant it "contextIssuer" in workspace.json "grants".');
    }
    // review #2: context-first and tenant-bound; `lease`, `complete` and `fail` cross tenants and are
    // there for this kit only because it holds `contextIssuer`.
    const queue = handles.requirePort<QueuePlatformKitPort>(QUEUE_PORT);

    const rt: SchedulerRuntime = {
      handles,
      fireBatchSize,
      leaseMs,
      maxAttempts,
      retryAfterMs,
      maxWaitSeconds,
      issueContext,
      queue,
      settledDeadJobs: new Set<string>(),
    };
    const scheduler = createSchedulerPort(rt);

    const timers = createTimersPort(rt);

    return {
      ports: { [SCHEDULER_PORT]: scheduler, [TIMERS_PORT]: timers },
      ...(waitTool ? { start: () => registerWaitTool(rt, scheduler) } : {}),
    };
  },
};

export function createSchedulerKit(): KitDefinition {
  return schedulerKit;
}

export default schedulerKit;
