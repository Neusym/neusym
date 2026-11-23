import {
  APPROVALS_CONTRACT,
  APPROVALS_PORT,
  approvalParamsHash,
  type ApprovalsPort,
} from '@nsym/contract-approvals';
import {
  INTAKE_POINTS,
  POINT_TRIGGER_ADMIT,
  type TriggerAdmitInput,
} from '@nsym/contract-intake';
import {
  POINT_TASK_COMPLETE,
  TASKS_POINTS,
  type TaskCompleteInput,
} from '@nsym/contract-tasks';
import {
  POINT_ACTION_AUTHORIZE,
  TOOLS_POINTS,
  type ActionAuthorizeInput,
} from '@nsym/contract-tools';
import { compareText, type GuardVote, type KitDefinition, type KitManifest, type RuntimeContext } from '@nsym/sdk';
import kitJson from '../kit.json' with { type: 'json' };

export const RULES_KIT: KitManifest = kitJson as KitManifest;

export interface DeclarativeRuleCondition {
  readonly source?: string;
  readonly promptIncludes?: string;
  readonly toolName?: string;
  readonly effect?: string;
  readonly goalId?: string;
  readonly argEquals?: Readonly<Record<string, unknown>>;
  readonly argGt?: Readonly<Record<string, number>>;
  readonly argLt?: Readonly<Record<string, number>>;
  readonly outputIncludes?: string;
  readonly outputMissing?: string;
  readonly minEvidenceIds?: number;
}

export interface DeclarativeRule {
  readonly id: string;
  readonly point: string;
  readonly decision: 'deny' | 'require_approval';
  readonly code: string;
  readonly reason: string;
  readonly when?: DeclarativeRuleCondition;
}

export interface DeclarativeRuleTable {
  readonly id: string;
  readonly domain: string;
  readonly rules: readonly DeclarativeRule[];
}

function matchesTriggerRule(when: DeclarativeRuleCondition | undefined, input: TriggerAdmitInput): boolean {
  if (!when) return true;
  if (when.source !== undefined && input.source !== when.source) return false;
  if (when.goalId !== undefined && input.goalId !== when.goalId) return false;
  if (when.promptIncludes !== undefined && !input.prompt.toLowerCase().includes(when.promptIncludes.toLowerCase())) {
    return false;
  }
  return true;
}

function matchesActionRule(when: DeclarativeRuleCondition | undefined, proposal: ActionAuthorizeInput): boolean {
  if (!when) return true;
  if (when.toolName !== undefined && proposal.toolName !== when.toolName) return false;
  if (when.effect !== undefined && proposal.effect !== when.effect) return false;
  if (when.goalId !== undefined && proposal.goalId !== when.goalId) return false;
  const args = proposal.args ?? {};
  if (when.argEquals) {
    for (const [k, expected] of Object.entries(when.argEquals)) {
      if (!Object.hasOwn(args, k) || args[k] !== expected) return false;
    }
  }
  if (when.argGt) {
    for (const [k, threshold] of Object.entries(when.argGt)) {
      const actual = Object.hasOwn(args, k) ? args[k] : undefined;
      if (typeof actual !== 'number' || !(actual > threshold)) return false;
    }
  }
  if (when.argLt) {
    for (const [k, threshold] of Object.entries(when.argLt)) {
      const actual = Object.hasOwn(args, k) ? args[k] : undefined;
      if (typeof actual !== 'number' || !(actual < threshold)) return false;
    }
  }
  return true;
}

/** The string, number and boolean values in a structured output, depth first, in key order. */
function textValuesOf(value: unknown, out: string[] = [], depth = 0): string[] {
  if (depth > 64) return out;
  if (typeof value === 'string') out.push(value);
  else if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') out.push(String(value));
  else if (Array.isArray(value)) for (const item of value) textValuesOf(item, out, depth + 1);
  else if (value !== null && typeof value === 'object') {
    for (const key of Object.keys(value).sort(compareText)) textValuesOf((value as Record<string, unknown>)[key], out, depth + 1);
  }
  return out;
}

function matchesCompletionRule(when: DeclarativeRuleCondition | undefined, input: TaskCompleteInput): boolean {
  if (!when) return true;
  if (when.goalId !== undefined && input.goalId !== when.goalId) return false;
  // review #62: a completion's answer is its text and the text values of its structured output, never
  // the output's key names or JSON escaping (`{ disclaimer: "" }` contains no disclaimer).
  const text = [input.output ?? '', ...textValuesOf(input.structuredOutput)]
    .filter((part) => part.length > 0)
    .join('\n');
  if (when.outputIncludes !== undefined && !text.toLowerCase().includes(when.outputIncludes.toLowerCase())) {
    return false;
  }
  if (when.outputMissing !== undefined && text.toLowerCase().includes(when.outputMissing.toLowerCase())) {
    return false;
  }
  if (when.minEvidenceIds !== undefined && new Set(input.evidenceIds).size >= when.minEvidenceIds) {
    return false;
  }
  return true;
}

export const rulesKit: KitDefinition = {
  manifest: RULES_KIT,
  contracts: {
    ports: [APPROVALS_CONTRACT],
    points: [...INTAKE_POINTS, ...TASKS_POINTS, ...TOOLS_POINTS],
  },
  create(handles, config) {
    const tables = (config.tables ?? []) as readonly DeclarativeRuleTable[];
    const rulesFor = (point: string): readonly DeclarativeRule[] =>
      tables.flatMap((t) => t.rules.filter((r) => r.point === point));

    const evaluate = <T>(
      point: string,
      input: T,
      matcher: (when: DeclarativeRuleCondition | undefined, value: T) => boolean
    ): GuardVote => {
      // Hard deny always takes precedence over require_approval regardless of table order
      let approvalVote: GuardVote | undefined;
      for (const rule of rulesFor(point)) {
        if (matcher(rule.when, input)) {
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

    /**
     * review #60: whether a person already approved exactly this commit call and the approval is
     * still unused, so a rule asking for approval is satisfied (approvals@1's guard consumes it).
     * Without this the rule asked again on every retry and the call never ran.
     */
    const isApprovedCall = async (ctx: RuntimeContext, proposal: ActionAuthorizeInput): Promise<boolean> => {
      const approvals = handles.getPort<ApprovalsPort>(APPROVALS_PORT);
      if (!approvals || proposal.effect !== 'commit') return false;
      const paramsHash = approvalParamsHash(proposal.toolName, proposal.args ?? {});
      const nowMs = ctx.nowMs();
      const approved = await approvals.listApprovals(ctx, {
        status: 'approved',
        ...(ctx.taskId !== undefined ? { taskId: ctx.taskId } : {}),
      });
      return approved.some(
        (a) =>
          a.toolName === proposal.toolName &&
          a.paramsHash === paramsHash &&
          (a.usedCount ?? 0) === 0 &&
          (a.expiresAtMs === undefined || nowMs < a.expiresAtMs) &&
          (a.goalId === undefined || a.goalId === proposal.goalId) &&
          (a.opKey === undefined || a.opKey === proposal.opKey) &&
          (a.taskId === undefined || a.taskId === ctx.taskId) &&
          (a.requestedBy === undefined || a.requestedBy === ctx.actorId)
      );
    };

    return {
      guards: {
        'admission-rules': (_evalCtx, input: TriggerAdmitInput) =>
          evaluate(POINT_TRIGGER_ADMIT, input, matchesTriggerRule),
        'action-rules': async ({ ctx }, proposal: ActionAuthorizeInput) => {
          const vote = evaluate(POINT_ACTION_AUTHORIZE, proposal, matchesActionRule);
          if (vote.decision === 'require_approval' && (await isApprovedCall(ctx, proposal))) {
            return { decision: 'abstain' };
          }
          return vote;
        },
        'completion-rules': (_evalCtx, input: TaskCompleteInput) =>
          evaluate(POINT_TASK_COMPLETE, input, matchesCompletionRule),
      },
    };
  },
};

export function createRulesKit(): KitDefinition {
  return rulesKit;
}

export default rulesKit;
