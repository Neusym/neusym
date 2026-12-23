import {
  CODE_DELEGATION_TIMEOUT_UNSCHEDULABLE,
  DELEGATION_AWAIT_TOOL,
  DELEGATION_BARRIER_WAIT_KIND,
  DELEGATION_DELEGATE_TOOL,
  DELEGATION_SIGNAL_KIND,
  DELEGATION_START_MANY_TOOL,
  DELEGATION_START_TOOL,
  type DelegationPort,
} from '@neusym/contract-delegation';
import { SCHEDULER_PORT, type SchedulerPort } from '@neusym/contract-scheduler';
import { TOOLS_PORT, toolRefusal, type ToolInvokeEnv, type ToolsPort } from '@neusym/contract-tools';
import type { ContextItem } from '@neusym/sdk';
import { delegationTaintItem, spawnBatchInternal } from './batches.js';
import { CODE_TAINTED_DELEGATION_FORBIDDEN, DELEGATION_CALLER_SOURCE, SIGNAL_WAITING } from './constants.js';
import { formatFinishedDelegation, requireNonEmptyString, validateBatchItem } from './helpers.js';
import { haltChildBestEffort } from './lifecycle.js';
import { resolveWaitTimeoutMs } from './timeouts.js';
import type { BatchItem, DelegationRuntime } from './types.js';

/**
 * Carries the calling run's taint onto the items a delegation tool starts, before any child exists.
 *
 * - Context items the calling model wrote are its output, never platform context: they get the
 *   `delegation:caller` source (not a trusted one) and keep `tainted: true` if either side says so.
 * - A tainted caller marks every child with the parent taint item (also added later from the parent
 *   run's checkpoint; this covers taint picked up earlier in the same turn).
 * - A tainted caller's `procedureInput` goes straight into a model-free executor's tool arguments.
 *   It is refused unless the item's worker role is in `taintedProcedureInputRoles`: the child is
 *   tainted either way, but refusing here stops the laundering attempt before it is a task at all.
 */
async function carryCallerTaint(
  rt: DelegationRuntime,
  env: ToolInvokeEnv,
  parentTaskId: string,
  items: readonly BatchItem[]
): Promise<{ readonly items: BatchItem[] } | { readonly refusal: { untrusted: false; data: Record<string, unknown> } }> {
  let tainted = env.tainted === true;
  if (!tainted) {
    const parentRun = await rt.tasks.getLatestRunForTask(env.ctx, parentTaskId);
    tainted = parentRun?.checkpoint.tainted === true;
  }
  if (tainted) {
    const forbidden = items.findIndex(
      (item) =>
        item.procedureInput !== undefined &&
        (item.workerRole === undefined || !rt.taintedProcedureInputRoles.has(item.workerRole))
    );
    if (forbidden >= 0) {
      const role = items[forbidden]!.workerRole;
      return {
        refusal: {
          untrusted: false,
          data: {
            status: 'denied',
            code: CODE_TAINTED_DELEGATION_FORBIDDEN,
            reason: `This run's context is tainted, so it cannot hand a procedureInput to ${
              role !== undefined ? `worker role "${role}"` : 'a task with no worker role'
            } (item ${forbidden}); an operator may allow the role in taintedProcedureInputRoles.`,
          },
        },
      };
    }
  }
  const marker = tainted ? delegationTaintItem(env.ctx, parentTaskId) : undefined;
  return {
    items: items.map((item) => {
      const callerItems: ContextItem[] = (item.contextItems ?? []).map((c) => ({
        ...c,
        source: DELEGATION_CALLER_SOURCE,
        tenantId: env.ctx.tenantId,
        tainted: tainted || c.tainted === true,
      }));
      if (marker) callerItems.push(marker);
      return callerItems.length > 0 ? { ...item, contextItems: callerItems } : item;
    }),
  };
}

export function registerDelegationTools(rt: DelegationRuntime, delegationPort: DelegationPort): void {
  const { handles } = rt;
  const tools = handles.getPort<ToolsPort>(TOOLS_PORT);
  if (!tools) return;

  if (!tools.getTool(DELEGATION_DELEGATE_TOOL)) {
    tools.registerTool({
      name: DELEGATION_DELEGATE_TOOL,
      description:
        'Delegate a bounded sub-task inheriting the caller scope and wait until it completes (or until timeoutMs passes, when the sub-task is halted).',
      effect: 'read',
      inputSchema: {
        type: 'object',
        required: ['prompt'],
        additionalProperties: false,
        properties: {
          prompt: { type: 'string', minLength: 1 },
          assignee: { type: 'string', minLength: 1 },
          arbiterId: { type: 'string', minLength: 1 },
          timeoutMs: { type: 'integer', minimum: 1 },
        },
      },
      async execute(args, env) {
        if ((env.ctx.mode ?? 'live') !== 'live') {
          return {
            untrusted: false,
            data: { status: 'skipped', reason: 'Delegation is skipped outside live mode.' },
          };
        }
        const parentTaskId = env.ctx.taskId;
        if (!parentTaskId) {
          return {
            untrusted: false,
            data: {
              status: 'denied',
              code: 'PARENT_TASK_REQUIRED',
              reason: `${DELEGATION_DELEGATE_TOOL} requires an active task context.`,
            },
          };
        }

        if (env.callId !== undefined) {
          const existing = (await delegationPort.listForParent(env.ctx, parentTaskId)).find(
            (r) => r.callId === env.callId && r.parentRunId === env.ctx.runId
          );
          if (existing) {
            if (existing.status === 'active') {
              return {
                untrusted: false,
                data: { status: SIGNAL_WAITING, delegationId: existing.id, childTaskId: existing.childTaskId },
                wait: { kind: DELEGATION_SIGNAL_KIND, ref: existing.id },
              };
            }
            return formatFinishedDelegation(existing);
          }
        }

        // A deadline that cannot be scheduled refuses the delegation before a child is started.
        const timeoutMs = resolveWaitTimeoutMs(rt, args.timeoutMs);
        if (timeoutMs !== undefined && !handles.getPort<SchedulerPort>(SCHEDULER_PORT)) {
          return {
            untrusted: false,
            data: {
              status: 'denied',
              code: CODE_DELEGATION_TIMEOUT_UNSCHEDULABLE,
              reason: `A delegation wait deadline needs ${SCHEDULER_PORT}, which is not bound.`,
            },
          };
        }

        const res = await delegationPort.spawn(env.ctx, {
          parentTaskId,
          // Taint picked up earlier in this turn is not on the parent's checkpoint yet.
          ...(env.tainted === true ? { contextItems: [delegationTaintItem(env.ctx, parentTaskId)] } : {}),
          prompt: args.prompt as string,
          ...(typeof args.assignee === 'string' ? { assignee: args.assignee } : {}),
          ...(typeof args.arbiterId === 'string' ? { arbiterId: args.arbiterId } : {}),
          ...(env.ctx.runId !== undefined ? { parentRunId: env.ctx.runId } : {}),
          ...(env.callId !== undefined ? { callId: env.callId } : {}),
        });
        if (!res.admitted) {
          return {
            untrusted: false,
            data: {
              status: 'denied',
              code: res.code,
              ...(res.reason !== undefined ? { reason: res.reason } : {}),
              ...(res.decidedBy !== undefined ? { decidedBy: res.decidedBy } : {}),
            },
          };
        }
        if (res.delegation.status !== 'active') {
          return formatFinishedDelegation(res.delegation);
        }
        if (timeoutMs !== undefined) {
          // The deadline rides on a one-delegation barrier: when it passes with the child still
          // running, the child is halted, its delegation fails, and this wait resolves.
          try {
            const { barrier, delegations } = await delegationPort.awaitDelegations!(env.ctx, {
              delegationIds: [res.delegation.id],
              mode: 'all',
              timeoutMs,
            });
            if (barrier.status === 'resolved' && delegations[0] !== undefined) {
              return formatFinishedDelegation(delegations[0]);
            }
          } catch (err) {
            await haltChildBestEffort(
              rt,
              env.ctx,
              res.delegation.childTaskId,
              CODE_DELEGATION_TIMEOUT_UNSCHEDULABLE,
              'The wait deadline for this delegation could not be scheduled.'
            );
            throw err;
          }
        }
        return {
          untrusted: false,
          data: {
            status: SIGNAL_WAITING,
            delegationId: res.delegation.id,
            childTaskId: res.delegation.childTaskId,
          },
          wait: { kind: DELEGATION_SIGNAL_KIND, ref: res.delegation.id },
        };
      },
    });
  }

  if (!tools.getTool(DELEGATION_START_TOOL)) {
    tools.registerTool({
      name: DELEGATION_START_TOOL,
      description: 'Start a delegated sub-task without waiting.',
      effect: 'read',
      inputSchema: {
        type: 'object',
        required: ['prompt'],
        additionalProperties: false,
        properties: {
          prompt: { type: 'string', minLength: 1 },
          assignee: { type: 'string', minLength: 1 },
          arbiterId: { type: 'string', minLength: 1 },
          workerRole: { type: 'string', minLength: 1 },
          agentDefId: { type: 'string', minLength: 1 },
          agentDefName: { type: 'string', minLength: 1 },
          procedureInput: { type: 'object' },
          batchKey: { type: 'string', minLength: 1 },
        },
      },
      async execute(args, env) {
        if ((env.ctx.mode ?? 'live') !== 'live') {
          return {
            untrusted: false,
            data: { status: 'skipped', reason: 'Delegation is skipped outside live mode.' },
          };
        }
        const parentTaskId = env.ctx.taskId;
        if (!parentTaskId) {
          return {
            untrusted: false,
            data: {
              status: 'denied',
              code: 'PARENT_TASK_REQUIRED',
              reason: `${DELEGATION_START_TOOL} requires an active task context.`,
            },
          };
        }
        const carried = await carryCallerTaint(rt, env, parentTaskId, [
          {
            prompt: args.prompt as string,
            ...(typeof args.assignee === 'string' ? { assignee: args.assignee } : {}),
            ...(typeof args.arbiterId === 'string' ? { arbiterId: args.arbiterId } : {}),
            ...(typeof args.workerRole === 'string' ? { workerRole: args.workerRole } : {}),
            ...(typeof args.agentDefId === 'string' ? { agentDefId: args.agentDefId } : {}),
            ...(typeof args.agentDefName === 'string' ? { agentDefName: args.agentDefName } : {}),
            ...(args.procedureInput !== undefined
              ? { procedureInput: args.procedureInput as Readonly<Record<string, unknown>> }
              : {}),
            ...(env.ctx.runId !== undefined ? { parentRunId: env.ctx.runId } : {}),
            ...(env.callId !== undefined ? { callId: env.callId } : {}),
          },
        ]);
        if ('refusal' in carried) return carried.refusal;
        const res = await spawnBatchInternal(rt, env.ctx, {
          parentTaskId,
          ...(typeof args.batchKey === 'string' ? { batchKey: args.batchKey } : {}),
          items: carried.items,
        });
        if (!res.admitted) {
          return {
            untrusted: false,
            data: {
              status: 'denied',
              code: res.code,
              ...(res.reason !== undefined ? { reason: res.reason } : {}),
              ...(res.decidedBy !== undefined ? { decidedBy: res.decidedBy } : {}),
            },
          };
        }
        const del = res.delegations[0]!;
        return {
          untrusted: false,
          data: {
            status: 'started',
            batchId: res.batch.id,
            delegationId: del.id,
            childTaskId: del.childTaskId,
          },
        };
      },
    });
  }

  if (!tools.getTool(DELEGATION_START_MANY_TOOL)) {
    tools.registerTool({
      name: DELEGATION_START_MANY_TOOL,
      description: 'Start a batch of delegated sub-tasks without waiting.',
      effect: 'read',
      inputSchema: {
        type: 'object',
        required: ['items'],
        additionalProperties: false,
        properties: {
          items: { type: 'array' },
          batchKey: { type: 'string', minLength: 1 },
        },
      },
      async execute(args, env) {
        if ((env.ctx.mode ?? 'live') !== 'live') {
          return {
            untrusted: false,
            data: { status: 'skipped', reason: 'Delegation is skipped outside live mode.' },
          };
        }
        const parentTaskId = env.ctx.taskId;
        if (!parentTaskId) {
          return {
            untrusted: false,
            data: {
              status: 'denied',
              code: 'PARENT_TASK_REQUIRED',
              reason: `${DELEGATION_START_MANY_TOOL} requires an active task context.`,
            },
          };
        }
        if (!Array.isArray(args.items) || args.items.length === 0) {
          throw toolRefusal('INVALID_DELEGATION_BATCH', 'items must be a non-empty array of delegation specs.');
        }
        const validatedItems = args.items.map((raw, idx) => ({
          ...validateBatchItem(raw, idx),
          ...(env.ctx.runId !== undefined ? { parentRunId: env.ctx.runId } : {}),
          ...(env.callId !== undefined ? { callId: env.callId } : {}),
        }));
        const carried = await carryCallerTaint(rt, env, parentTaskId, validatedItems);
        if ('refusal' in carried) return carried.refusal;
        const res = await spawnBatchInternal(rt, env.ctx, {
          parentTaskId,
          ...(typeof args.batchKey === 'string' ? { batchKey: args.batchKey } : {}),
          items: carried.items,
        });
        if (!res.admitted) {
          return {
            untrusted: false,
            data: {
              status: 'denied',
              code: res.code,
              ...(res.reason !== undefined ? { reason: res.reason } : {}),
              ...(res.decidedBy !== undefined ? { decidedBy: res.decidedBy } : {}),
            },
          };
        }
        return {
          untrusted: false,
          data: {
            status: 'started',
            batchId: res.batch.id,
            delegationIds: res.batch.delegationIds,
            childTaskIds: res.batch.childTaskIds,
          },
        };
      },
    });
  }

  if (!tools.getTool(DELEGATION_AWAIT_TOOL)) {
    tools.registerTool({
      name: DELEGATION_AWAIT_TOOL,
      description:
        'Wait for delegated sub-tasks (all or any) to settle; with timeoutMs, sub-tasks still running when it passes are halted.',
      effect: 'read',
      inputSchema: {
        type: 'object',
        required: ['delegationIds'],
        additionalProperties: false,
        properties: {
          delegationIds: { type: 'array' },
          mode: { type: 'string', enum: ['all', 'any'] },
          timeoutMs: { type: 'integer', minimum: 1 },
        },
      },
      async execute(args, env) {
        if ((env.ctx.mode ?? 'live') !== 'live') {
          return {
            untrusted: false,
            data: { status: 'skipped', reason: 'Delegation await is skipped outside live mode.' },
          };
        }
        if (!Array.isArray(args.delegationIds) || args.delegationIds.length === 0) {
          throw toolRefusal('INVALID_DELEGATION_BARRIER', 'delegationIds must be a non-empty array of strings.');
        }
        const ids: string[] = [];
        for (const raw of args.delegationIds) {
          ids.push(requireNonEmptyString(raw, 'delegationIds[]', 'INVALID_DELEGATION_BARRIER'));
        }
        const mode: 'all' | 'any' = args.mode === 'any' ? 'any' : 'all';
        const { barrier, delegations } = await delegationPort.awaitDelegations!(env.ctx, {
          delegationIds: ids,
          mode,
          ...(typeof args.timeoutMs === 'number' ? { timeoutMs: args.timeoutMs } : {}),
        });
        if (barrier.status === 'waiting') {
          return {
            untrusted: false,
            data: {
              status: SIGNAL_WAITING,
              barrierId: barrier.id,
              mode: barrier.mode,
              delegationIds: barrier.delegationIds,
            },
            wait: { kind: DELEGATION_BARRIER_WAIT_KIND, ref: barrier.id },
          };
        }
        return {
          // Matches formatFinishedDelegation: fail-safe untrusted unless every child finished clean.
          untrusted: delegations.some((r) => r.childTainted !== false),
          data: {
            status: 'resolved',
            barrierId: barrier.id,
            mode: barrier.mode,
            outcome: barrier.outcome,
            results: delegations.map((rec) => ({
              delegationId: rec.id,
              childTaskId: rec.childTaskId,
              status: rec.status,
              ...(rec.output !== undefined ? { output: rec.output } : {}),
              ...(rec.structuredOutput !== undefined ? { structuredOutput: rec.structuredOutput } : {}),
              ...(rec.haltCode !== undefined ? { haltCode: rec.haltCode } : {}),
              ...(rec.haltReason !== undefined ? { haltReason: rec.haltReason } : {}),
            })),
          },
        };
      },
    });
  }
}
