import type { TriggerAdmitInput } from '@neusym/contract-intake';
import type { DeclarativeRuleCondition } from '@neusym/contract-rules';
import type { TaskCompleteInput } from '@neusym/contract-tasks';
import type { ActionAuthorizeInput } from '@neusym/contract-tools';
import { compareText, readOwnDottedPath, type RuntimeContext } from '@neusym/sdk';

export function matchesActor(when: DeclarativeRuleCondition, ctx: RuntimeContext): boolean {
  if (when.actorId !== undefined && ctx.actorId !== when.actorId) return false;
  if (when.actorIn !== undefined && (ctx.actorId === undefined || !when.actorIn.includes(ctx.actorId))) {
    return false;
  }
  return true;
}

export function matchesCombinators<T>(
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

export function matchesTriggerLeaf(when: DeclarativeRuleCondition, ctx: RuntimeContext, input: TriggerAdmitInput): boolean {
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

export function matchesTriggerRule(
  when: DeclarativeRuleCondition | undefined,
  ctx: RuntimeContext,
  input: TriggerAdmitInput
): boolean {
  if (!when) return true;
  return matchesCombinators(when, ctx, input, matchesTriggerLeaf);
}

export function readArgPath(args: Readonly<Record<string, unknown>>, path: string): { found: boolean; value: unknown } {
  if (Object.hasOwn(args, path)) {
    return { found: true, value: args[path] };
  }
  if (path.includes('.')) {
    return readOwnDottedPath(args, path);
  }
  return { found: false, value: undefined };
}

export function matchesActionLeaf(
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

export function matchesActionRule(
  when: DeclarativeRuleCondition | undefined,
  ctx: RuntimeContext,
  proposal: ActionAuthorizeInput
): boolean {
  if (!when) return true;
  return matchesCombinators(when, ctx, proposal, matchesActionLeaf);
}

/** The string, number and boolean values in a structured output, depth first, in key order. */
export function textValuesOf(value: unknown, out: string[] = [], depth = 0): string[] {
  if (depth > 64) return out;
  if (typeof value === 'string') out.push(value);
  else if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') out.push(String(value));
  else if (Array.isArray(value)) for (const item of value) textValuesOf(item, out, depth + 1);
  else if (value !== null && typeof value === 'object') {
    for (const key of Object.keys(value).sort(compareText)) textValuesOf((value as Record<string, unknown>)[key], out, depth + 1);
  }
  return out;
}

export function matchesCompletionLeaf(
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

export function matchesCompletionRule(
  when: DeclarativeRuleCondition | undefined,
  ctx: RuntimeContext,
  input: TaskCompleteInput
): boolean {
  if (!when) return true;
  return matchesCombinators(when, ctx, input, matchesCompletionLeaf);
}
