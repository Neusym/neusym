import { TASKS_PORT, type TasksPort } from '@neusym/contract-tasks';
import { TOOLS_PORT, type ToolsPort } from '@neusym/contract-tools';
import {
  CODE_WORKING_STATE_INVALID,
  CODE_WORKING_STATE_SCOPE_FORBIDDEN,
  WORKING_STATE_READ_TOOL,
  WORKING_STATE_UPDATE_TOOL,
  type WorkingAttempt,
  type WorkingStatePort,
} from '@neusym/contract-working-state';
import { codedError } from './helpers.js';
import type { WorkingStateRuntime } from './types.js';

export function registerWorkingStateTools(rt: WorkingStateRuntime, workingStatePort: WorkingStatePort): void {
  const { handles } = rt;
  const tools = handles.getPort<ToolsPort>(TOOLS_PORT);
  if (!tools) return;

  if (!tools.getTool(WORKING_STATE_READ_TOOL)) {
    tools.registerTool({
      name: WORKING_STATE_READ_TOOL,
      description: 'Read the external working-state ledger for the current or specified scope.',
      effect: 'read',
      parallelSafe: true,
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          scopeId: { type: 'string', minLength: 1 },
        },
      },
      async execute(args, env) {
        const explicitScope =
          typeof args.scopeId === 'string' && args.scopeId.trim().length > 0 ? args.scopeId.trim() : undefined;
        let scopeId = explicitScope;
        if (!scopeId && env.ctx.taskId !== undefined) {
          const task = await handles.requirePort<TasksPort>(TASKS_PORT).getTask(env.ctx, env.ctx.taskId);
          scopeId = task?.goalId ?? env.ctx.taskId;
        }
        if (!scopeId) {
          return { untrusted: false, data: { found: false, state: null } };
        }
        const state = await workingStatePort.getState(env.ctx, scopeId);
        return {
          untrusted: state?.modelWritten ?? false,
          data: { found: state !== undefined, state: state ?? null },
        };
      },
    });
  }

  if (!tools.getTool(WORKING_STATE_UPDATE_TOOL)) {
    tools.registerTool({
      name: WORKING_STATE_UPDATE_TOOL,
      description:
        "Update the external working-state ledger (known, next, monotonic append-only tried and never) of the current task's goal, or of the task's own scope or id. Cannot modify operator-pinned frame or fence.",
      effect: 'draft',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          scopeId: { type: 'string', minLength: 1 },
          goalSummary: { type: 'string' },
          known: { type: 'array' },
          addKnown: { type: 'array' },
          next: { type: 'array' },
          appendTried: { type: 'array' },
          appendNever: { type: 'array' },
        },
      },
      async execute(args, env) {
        if ((env.ctx.mode ?? 'live') !== 'live') {
          return { untrusted: false, data: { status: 'skipped' } };
        }
        const explicitScope =
          typeof args.scopeId === 'string' && args.scopeId.trim().length > 0 ? args.scopeId.trim() : undefined;
        let resolvedGoalId: string | undefined;
        let scopeId = explicitScope;
        if (env.ctx.taskId !== undefined) {
          const task = await handles.requirePort<TasksPort>(TASKS_PORT).getTask(env.ctx, env.ctx.taskId);
          resolvedGoalId = task?.goalId;
          // A task writes only its own ledgers: a model-chosen scopeId must not reach another
          // goal's or task's (tainting its future runs, and stamping this task's goal on it).
          const ownScopes = [task?.goalId, task?.scopeId, env.ctx.taskId].filter(
            (s): s is string => typeof s === 'string' && s.length > 0
          );
          if (explicitScope !== undefined && !ownScopes.includes(explicitScope)) {
            throw codedError(
              CODE_WORKING_STATE_SCOPE_FORBIDDEN,
              `Task "${env.ctx.taskId}" may update only its own working state (${ownScopes.join(', ')}), not "${explicitScope}".`
            );
          }
          scopeId ??= task?.goalId ?? env.ctx.taskId;
        }
        if (!scopeId) {
          throw codedError(CODE_WORKING_STATE_INVALID, 'scopeId is required when no taskId is bound.');
        }
        const updated = await workingStatePort.updateState(env.ctx, {
          scopeId,
          ...(resolvedGoalId !== undefined ? { goalId: resolvedGoalId } : {}),
          ...(env.ctx.taskId !== undefined ? { taskId: env.ctx.taskId } : {}),
          ...(typeof args.goalSummary === 'string' ? { goalSummary: args.goalSummary } : {}),
          ...(Array.isArray(args.known) ? { known: args.known as string[] } : {}),
          ...(Array.isArray(args.addKnown) ? { addKnown: args.addKnown as string[] } : {}),
          ...(Array.isArray(args.next) ? { next: args.next as string[] } : {}),
          ...(Array.isArray(args.appendTried)
            ? { appendTried: args.appendTried as Omit<WorkingAttempt, 'attempt' | 'recordedAt'>[] }
            : {}),
          ...(Array.isArray(args.appendNever) ? { appendNever: args.appendNever as string[] } : {}),
          fromModel: true,
        });
        return {
          untrusted: updated.modelWritten,
          data: { scopeId: updated.scopeId, version: updated.version, triedCount: updated.tried.length, neverCount: updated.never.length },
        };
      },
    });
  }
}
