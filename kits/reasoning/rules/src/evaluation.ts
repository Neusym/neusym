import type { DeclarativeRule, DeclarativeRuleCondition, DeclarativeRuleTable } from '@neusym/contract-rules';
import { CODE_TRIAL_TARGET_NOT_FOUND } from '@neusym/contract-tasks';
import type { GuardVote, RuntimeContext } from '@neusym/sdk';
import { effectiveTablesFor } from './store.js';
import type { RulesRuntime } from './types.js';

export const evaluate = async <T>(
  rt: RulesRuntime,
  point: string,
  ctx: RuntimeContext,
  input: T,
  matcher: (when: DeclarativeRuleCondition | undefined, ctx: RuntimeContext, value: T) => boolean,
  options: {
    /** The task the input is about, when the run context names none. */
    readonly taskId?: string;
    /** Whether the input already holds an approval that answers a rule asking with this code. */
    readonly approved?: (code: string) => Promise<boolean>;
  } = {}
): Promise<GuardVote> => {
  let tables: readonly DeclarativeRuleTable[];
  try {
    tables = await effectiveTablesFor(rt, ctx, options.taskId);
  } catch (err) {
    if (err && typeof err === 'object' && (err as { code?: unknown }).code === CODE_TRIAL_TARGET_NOT_FOUND) {
      return {
        decision: 'deny',
        code: CODE_TRIAL_TARGET_NOT_FOUND,
        reason: err instanceof Error ? err.message : String(err),
      };
    }
    throw err;
  }
  const matchingRules = tables.flatMap((t) => t.rules.filter((r) => r.point === point));
  // Hard deny always takes precedence over require_approval regardless of table order
  const asking: DeclarativeRule[] = [];
  for (const rule of matchingRules) {
    if (matcher(rule.when, ctx, input)) {
      if (rule.decision === 'deny') {
        return {
          decision: 'deny',
          code: rule.code,
          reason: rule.reason,
        };
      }
      asking.push(rule);
    }
  }
  // Every rule that asks needs its answer: an approval that answers one says nothing of the next.
  for (const rule of asking) {
    if (!(await options.approved?.(rule.code))) {
      return { decision: 'require_approval', code: rule.code, reason: rule.reason };
    }
  }
  return { decision: 'abstain' };
};
