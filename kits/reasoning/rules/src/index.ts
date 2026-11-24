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
import {
  compareText,
  readOwnDottedPath,
  type GuardVote,
  type KitDefinition,
  type KitManifest,
  type RuntimeContext,
} from '@nsym/sdk';
import kitJson from '../kit.json' with { type: 'json' };

export const RULES_KIT: KitManifest = kitJson as KitManifest;

export interface DeclarativeRuleCondition {
  readonly source?: string;
  readonly actorId?: string;
  readonly actorIn?: readonly string[];
  readonly promptIncludes?: string;
  readonly promptExcludes?: string;
  readonly toolName?: string;
  readonly effect?: string;
  readonly goalId?: string;
  /** Supports top-level keys and dotted paths (e.g. `"contract.jurisdiction"`). */
  readonly argEquals?: Readonly<Record<string, unknown>>;
  readonly argGt?: Readonly<Record<string, number>>;
  readonly argGte?: Readonly<Record<string, number>>;
  readonly argLt?: Readonly<Record<string, number>>;
  readonly argLte?: Readonly<Record<string, number>>;
  readonly argIn?: Readonly<Record<string, readonly unknown[]>>;
  readonly argNotIn?: Readonly<Record<string, readonly unknown[]>>;
  readonly argMissing?: readonly string[];
  readonly outputIncludes?: string;
  readonly outputMissing?: string;
  readonly minEvidenceIds?: number;
  readonly all?: readonly DeclarativeRuleCondition[];
  readonly any?: readonly DeclarativeRuleCondition[];
  readonly not?: DeclarativeRuleCondition;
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

const VALID_CONDITION_KEYS: ReadonlySet<string> = new Set([
  'source',
  'actorId',
  'actorIn',
  'promptIncludes',
  'promptExcludes',
  'toolName',
  'effect',
  'goalId',
  'argEquals',
  'argGt',
  'argGte',
  'argLt',
  'argLte',
  'argIn',
  'argNotIn',
  'argMissing',
  'outputIncludes',
  'outputMissing',
  'minEvidenceIds',
  'all',
  'any',
  'not',
]);

const MAX_CONDITION_DEPTH = 16;

function validateCondition(when: unknown, path: string, depth = 0): void {
  if (when === undefined) return;
  if (depth > MAX_CONDITION_DEPTH) {
    throw new Error(`${path}: rule condition nesting exceeds maximum depth (${MAX_CONDITION_DEPTH}).`);
  }
  if (when === null || typeof when !== 'object' || Array.isArray(when)) {
    throw new Error(`${path}: rule condition must be an object.`);
  }
  const obj = when as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!VALID_CONDITION_KEYS.has(key)) {
      throw new Error(`${path}.${key}: unknown rule condition key.`);
    }
  }
  for (const strKey of ['source', 'actorId', 'promptIncludes', 'promptExcludes', 'toolName', 'effect', 'goalId', 'outputIncludes', 'outputMissing']) {
    if (obj[strKey] !== undefined && (typeof obj[strKey] !== 'string' || (obj[strKey] as string).length === 0)) {
      throw new Error(`${path}.${strKey}: expected non-empty string.`);
    }
  }
  for (const arrStrKey of ['actorIn', 'argMissing']) {
    if (obj[arrStrKey] !== undefined) {
      if (
        !Array.isArray(obj[arrStrKey]) ||
        (obj[arrStrKey] as unknown[]).some((v) => typeof v !== 'string' || v.length === 0)
      ) {
        throw new Error(`${path}.${arrStrKey}: expected array of non-empty strings.`);
      }
    }
  }
  for (const numMapKey of ['argGt', 'argGte', 'argLt', 'argLte']) {
    if (obj[numMapKey] !== undefined) {
      const map = obj[numMapKey];
      if (map === null || typeof map !== 'object' || Array.isArray(map)) {
        throw new Error(`${path}.${numMapKey}: expected object mapping paths to numbers.`);
      }
      for (const [k, v] of Object.entries(map as Record<string, unknown>)) {
        if (typeof v !== 'number' || !Number.isFinite(v)) {
          throw new Error(`${path}.${numMapKey}.${k}: expected finite number.`);
        }
      }
    }
  }
  for (const arrMapKey of ['argIn', 'argNotIn']) {
    if (obj[arrMapKey] !== undefined) {
      const map = obj[arrMapKey];
      if (map === null || typeof map !== 'object' || Array.isArray(map)) {
        throw new Error(`${path}.${arrMapKey}: expected object mapping paths to arrays.`);
      }
      for (const [k, v] of Object.entries(map as Record<string, unknown>)) {
        if (!Array.isArray(v)) {
          throw new Error(`${path}.${arrMapKey}.${k}: expected array.`);
        }
      }
    }
  }
  if (obj.argEquals !== undefined && (obj.argEquals === null || typeof obj.argEquals !== 'object' || Array.isArray(obj.argEquals))) {
    throw new Error(`${path}.argEquals: expected object.`);
  }
  if (
    obj.minEvidenceIds !== undefined &&
    (typeof obj.minEvidenceIds !== 'number' || !Number.isInteger(obj.minEvidenceIds) || obj.minEvidenceIds < 0)
  ) {
    throw new Error(`${path}.minEvidenceIds: expected non-negative integer.`);
  }
  if (obj.all !== undefined) {
    if (!Array.isArray(obj.all)) throw new Error(`${path}.all: expected array of conditions.`);
    obj.all.forEach((child, idx) => validateCondition(child, `${path}.all[${idx}]`, depth + 1));
  }
  if (obj.any !== undefined) {
    if (!Array.isArray(obj.any)) throw new Error(`${path}.any: expected array of conditions.`);
    obj.any.forEach((child, idx) => validateCondition(child, `${path}.any[${idx}]`, depth + 1));
  }
  if (obj.not !== undefined) {
    validateCondition(obj.not, `${path}.not`, depth + 1);
  }
}

function matchesActor(when: DeclarativeRuleCondition, ctx: RuntimeContext): boolean {
  if (when.actorId !== undefined && ctx.actorId !== when.actorId) return false;
  if (when.actorIn !== undefined && (ctx.actorId === undefined || !when.actorIn.includes(ctx.actorId))) {
    return false;
  }
  return true;
}

function matchesCombinators<T>(
  when: DeclarativeRuleCondition,
  ctx: RuntimeContext,
  value: T,
  leafMatcher: (cond: DeclarativeRuleCondition, ctx: RuntimeContext, value: T) => boolean
): boolean {
  if (!leafMatcher(when, ctx, value)) return false;
  if (when.all !== undefined && !when.all.every((c) => matchesCombinators(c, ctx, value, leafMatcher))) {
    return false;
  }
  if (when.any !== undefined && !when.any.some((c) => matchesCombinators(c, ctx, value, leafMatcher))) {
    return false;
  }
  if (when.not !== undefined && matchesCombinators(when.not, ctx, value, leafMatcher)) {
    return false;
  }
  return true;
}

function matchesTriggerLeaf(when: DeclarativeRuleCondition, ctx: RuntimeContext, input: TriggerAdmitInput): boolean {
  if (!matchesActor(when, ctx)) return false;
  if (when.source !== undefined && input.source !== when.source) return false;
  if (when.goalId !== undefined && input.goalId !== when.goalId) return false;
  const lower = input.prompt.toLowerCase();
  if (when.promptIncludes !== undefined && !lower.includes(when.promptIncludes.toLowerCase())) {
    return false;
  }
  if (when.promptExcludes !== undefined && lower.includes(when.promptExcludes.toLowerCase())) {
    return false;
  }
  return true;
}

function matchesTriggerRule(
  when: DeclarativeRuleCondition | undefined,
  ctx: RuntimeContext,
  input: TriggerAdmitInput
): boolean {
  if (!when) return true;
  return matchesCombinators(when, ctx, input, matchesTriggerLeaf);
}

function readArgPath(args: Readonly<Record<string, unknown>>, path: string): { found: boolean; value: unknown } {
  if (Object.hasOwn(args, path)) {
    return { found: true, value: args[path] };
  }
  if (path.includes('.')) {
    return readOwnDottedPath(args, path);
  }
  return { found: false, value: undefined };
}

function matchesActionLeaf(
  when: DeclarativeRuleCondition,
  ctx: RuntimeContext,
  proposal: ActionAuthorizeInput
): boolean {
  if (!matchesActor(when, ctx)) return false;
  if (when.toolName !== undefined && proposal.toolName !== when.toolName) return false;
  if (when.effect !== undefined && proposal.effect !== when.effect) return false;
  if (when.goalId !== undefined && proposal.goalId !== when.goalId) return false;
  const args = proposal.args ?? {};
  if (when.argEquals) {
    for (const [k, expected] of Object.entries(when.argEquals)) {
      const res = readArgPath(args, k);
      if (!res.found || res.value !== expected) return false;
    }
  }
  if (when.argGt) {
    for (const [k, threshold] of Object.entries(when.argGt)) {
      const res = readArgPath(args, k);
      if (!res.found || typeof res.value !== 'number' || !(res.value > threshold)) return false;
    }
  }
  if (when.argGte) {
    for (const [k, threshold] of Object.entries(when.argGte)) {
      const res = readArgPath(args, k);
      if (!res.found || typeof res.value !== 'number' || !(res.value >= threshold)) return false;
    }
  }
  if (when.argLt) {
    for (const [k, threshold] of Object.entries(when.argLt)) {
      const res = readArgPath(args, k);
      if (!res.found || typeof res.value !== 'number' || !(res.value < threshold)) return false;
    }
  }
  if (when.argLte) {
    for (const [k, threshold] of Object.entries(when.argLte)) {
      const res = readArgPath(args, k);
      if (!res.found || typeof res.value !== 'number' || !(res.value <= threshold)) return false;
    }
  }
  if (when.argIn) {
    for (const [k, allowed] of Object.entries(when.argIn)) {
      const res = readArgPath(args, k);
      if (!res.found || !allowed.includes(res.value)) return false;
    }
  }
  if (when.argNotIn) {
    for (const [k, disallowed] of Object.entries(when.argNotIn)) {
      const res = readArgPath(args, k);
      if (!res.found || disallowed.includes(res.value)) return false;
    }
  }
  if (when.argMissing) {
    for (const k of when.argMissing) {
      const res = readArgPath(args, k);
      const isMissing =
        !res.found ||
        res.value === undefined ||
        res.value === null ||
        (typeof res.value === 'string' && res.value.trim().length === 0);
      if (!isMissing) return false;
    }
  }
  return true;
}

function matchesActionRule(
  when: DeclarativeRuleCondition | undefined,
  ctx: RuntimeContext,
  proposal: ActionAuthorizeInput
): boolean {
  if (!when) return true;
  return matchesCombinators(when, ctx, proposal, matchesActionLeaf);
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

function matchesCompletionLeaf(
  when: DeclarativeRuleCondition,
  ctx: RuntimeContext,
  input: TaskCompleteInput
): boolean {
  if (!matchesActor(when, ctx)) return false;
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

function matchesCompletionRule(
  when: DeclarativeRuleCondition | undefined,
  ctx: RuntimeContext,
  input: TaskCompleteInput
): boolean {
  if (!when) return true;
  return matchesCombinators(when, ctx, input, matchesCompletionLeaf);
}

export const rulesKit: KitDefinition = {
  manifest: RULES_KIT,
  contracts: {
    ports: [APPROVALS_CONTRACT],
    points: [...INTAKE_POINTS, ...TASKS_POINTS, ...TOOLS_POINTS],
  },
  create(handles, config) {
    const tables = (config.tables ?? []) as readonly DeclarativeRuleTable[];
    for (const table of tables) {
      for (const rule of table.rules) {
        validateCondition(rule.when, `rules.${table.id}.${rule.id}.when`);
      }
    }
    const rulesFor = (point: string): readonly DeclarativeRule[] =>
      tables.flatMap((t) => t.rules.filter((r) => r.point === point));

    const evaluate = <T>(
      point: string,
      ctx: RuntimeContext,
      input: T,
      matcher: (when: DeclarativeRuleCondition | undefined, ctx: RuntimeContext, value: T) => boolean
    ): GuardVote => {
      // Hard deny always takes precedence over require_approval regardless of table order
      let approvalVote: GuardVote | undefined;
      for (const rule of rulesFor(point)) {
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
        'admission-rules': ({ ctx }, input: TriggerAdmitInput) =>
          evaluate(POINT_TRIGGER_ADMIT, ctx, input, matchesTriggerRule),
        'action-rules': async ({ ctx }, proposal: ActionAuthorizeInput) => {
          const vote = evaluate(POINT_ACTION_AUTHORIZE, ctx, proposal, matchesActionRule);
          if (vote.decision === 'require_approval' && (await isApprovedCall(ctx, proposal))) {
            return { decision: 'abstain' };
          }
          return vote;
        },
        'completion-rules': ({ ctx }, input: TaskCompleteInput) =>
          evaluate(POINT_TASK_COMPLETE, ctx, input, matchesCompletionRule),
      },
    };
  },
};

export function createRulesKit(): KitDefinition {
  return rulesKit;
}

export default rulesKit;
