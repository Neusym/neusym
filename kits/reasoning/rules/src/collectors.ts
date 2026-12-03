import type { ContextBuildInput } from '@neusym/contract-executor';
import { RELEASES_PORT, type ReleasesPort } from '@neusym/contract-releases';
import type { ContextItem, KitInstance, RuntimeContext } from '@neusym/sdk';
import type { RulesRuntime } from './types.js';

export function createRulesCollectors(rt: RulesRuntime): NonNullable<KitInstance['collectors']> {
  return {
    /**
     * Rule tables apply only in guards, whose Phase 1 is read-only, so the release manager cannot
     * record there that a task runs a rule-table canary's candidate, and would count none of its
     * runs as samples. A run asks here instead, as its context is built: from then on every guard
     * point the run reaches evaluates the candidate (`effectiveTablesFor`). Adds no context.
     */
    'rule-table-canary': async (ctx: RuntimeContext, input: ContextBuildInput): Promise<readonly ContextItem[]> => {
      const taskId = input?.taskId ?? ctx.taskId;
      if (taskId === undefined || (ctx.mode ?? 'live') !== 'live') return [];
      const releases = rt.handles.getPort<ReleasesPort>(RELEASES_PORT);
      await releases?.resolveCanaryTargetsForTask?.(ctx, taskId, 'rule_table');
      return [];
    },
  };
}
