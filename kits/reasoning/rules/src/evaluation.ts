import type { DeclarativeRuleCondition, DeclarativeRuleTable } from '@neusym/contract-rules';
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
  fallbackTaskId?: string
): Promise<GuardVote> => {
  let tables: readonly DeclarativeRuleTable[];
  try {
    tables = await effectiveTablesFor(rt, ctx, fallbackTaskId);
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
  let approvalVote: GuardVote | undefined;
  for (const rule of matchingRules) {
    if (matcher(rule.when, ctx, input)) {
      if (rule.decision === 'deny') {
        return {
          decision: 'deny',
          code: rule.code,
          reason: rule.reason,
        };
      }
      if (!approvalVote) {
        approvalVote = {
          decision: 'require_approval',
          code: rule.code,
          reason: rule.reason,
        };
      }
    }
  }
  return approvalVote ?? { decision: 'abstain' };
};
