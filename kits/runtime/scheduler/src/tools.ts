import { SCHEDULER_WAIT_TOOL, TIMER_SIGNAL_KIND, type SchedulerPort } from '@neusym/contract-scheduler';
import { TOOLS_PORT, type ToolsPort } from '@neusym/contract-tools';
import { waitTimerId } from './helpers.js';
import type { SchedulerRuntime } from './types.js';

/**
 * `scheduler.wait` (config `waitTool`): an agent pauses its own run, to check something again
 * later. The call parks the run on a timer the way a commit parks on its approval; when the timer
 * fires the task wakes, the harness invokes the call again, and it answers `elapsed`. It is a
 * `read`: it changes nothing another run or person sees, and the paused task still spends under
 * its budget (Z10) and stops for the kill switch when it wakes.
 */
export const registerWaitTool = (rt: SchedulerRuntime, scheduler: SchedulerPort): void => {
  const { handles, maxWaitSeconds } = rt;
  const tools = handles.getPort<ToolsPort>(TOOLS_PORT);
  if (!tools || tools.getTool(SCHEDULER_WAIT_TOOL)) return;
  tools.registerTool({
    name: SCHEDULER_WAIT_TOOL,
    description: 'Pause this task for a number of seconds, then continue (for example, to check something again later).',
    effect: 'read',
    inputSchema: {
      type: 'object',
      required: ['seconds'],
      additionalProperties: false,
      properties: {
        seconds: { type: 'integer', minimum: 1, maximum: maxWaitSeconds },
      },
    },
    async execute(args, env) {
      const ctx = env.ctx;
      if ((ctx.mode ?? 'live') !== 'live') {
        return { untrusted: false, data: { status: 'skipped', reason: 'Waiting is skipped outside live mode.' } };
      }
      if (ctx.taskId === undefined || ctx.runId === undefined || env.callId === undefined) {
        return {
          untrusted: false,
          data: {
            status: 'denied',
            code: 'TASK_RUN_REQUIRED',
            reason: `${SCHEDULER_WAIT_TOOL} pauses a task's run, so it is called from a model's turn in one.`,
          },
        };
      }
      const timerId = waitTimerId(ctx.runId, env.callId);
      const earlier = await scheduler.getTimer(ctx, timerId);
      if (earlier !== undefined && earlier.status !== 'scheduled') {
        return {
          untrusted: false,
          data: {
            status: earlier.status === 'fired' ? 'elapsed' : earlier.status,
            timerId,
            ...(earlier.firedAt !== undefined ? { elapsedAt: earlier.firedAt } : {}),
          },
        };
      }
      // Scheduling an id that exists returns that timer, so a call invoked again before it fired
      // parks on the same one.
      const timer = await scheduler.scheduleTimer(ctx, {
        id: timerId,
        delayMs: (args.seconds as number) * 1000,
        taskId: ctx.taskId,
        purpose: 'agent-wait',
      });
      return {
        untrusted: false,
        data: { status: 'waiting', timerId, dueAt: new Date(timer.dueAtMs).toISOString() },
        wait: { kind: TIMER_SIGNAL_KIND, ref: timer.id },
      };
    },
  });
};
