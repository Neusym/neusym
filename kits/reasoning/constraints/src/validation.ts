import {
  CODE_INVALID_CONSTRAINT_SET,
  CONSTRAINT_KINDS,
  MAX_CONSTRAINT_RULE_CHARS,
  MAX_CONSTRAINTS_PER_SET,
  type ConstraintEntry,
  type ConstraintKind,
  type ConstraintSplitSpec,
} from '@neusym/contract-constraints';
import { describeInvalidTaskCriteria } from '@neusym/contract-tasks';
import { VALID_KINDS, VALID_SPLIT_STRATEGIES } from './constants.js';
import { codedError } from './helpers.js';

export function validateEntries(rawEntries: unknown): ConstraintEntry[] {
  if (!Array.isArray(rawEntries) || rawEntries.length === 0 || rawEntries.length > MAX_CONSTRAINTS_PER_SET) {
    throw codedError(
      CODE_INVALID_CONSTRAINT_SET,
      `Constraint set entries must be a non-empty array of at most ${MAX_CONSTRAINTS_PER_SET} items.`
    );
  }
  const seenIds = new Set<string>();
  return rawEntries.map((raw, idx) => {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      throw codedError(CODE_INVALID_CONSTRAINT_SET, `entries[${idx}] must be an object.`);
    }
    const obj = raw as Record<string, unknown>;
    const id = typeof obj.id === 'string' ? obj.id.trim() : '';
    if (id.length === 0 || seenIds.has(id)) {
      throw codedError(CODE_INVALID_CONSTRAINT_SET, `entries[${idx}] must have a unique non-empty id.`);
    }
    seenIds.add(id);
    if (typeof obj.kind !== 'string' || !VALID_KINDS.has(obj.kind)) {
      throw codedError(
        CODE_INVALID_CONSTRAINT_SET,
        `Constraint "${id}" kind must be one of ${CONSTRAINT_KINDS.join(', ')}.`
      );
    }
    const kind = obj.kind as ConstraintKind;
    if (typeof obj.rule !== 'string') {
      throw codedError(CODE_INVALID_CONSTRAINT_SET, `Constraint "${id}" rule must be a string.`);
    }
    if (obj.rule.includes('\n') || obj.rule.includes('\r')) {
      throw codedError(
        CODE_INVALID_CONSTRAINT_SET,
        `Constraint "${id}" rule must be a single line (no newlines; never store transcripts).`
      );
    }
    const rule = obj.rule.trim();
    if (rule.length === 0 || rule.length > MAX_CONSTRAINT_RULE_CHARS) {
      throw codedError(
        CODE_INVALID_CONSTRAINT_SET,
        `Constraint "${id}" rule must be 1..${MAX_CONSTRAINT_RULE_CHARS} characters (got ${rule.length}).`
      );
    }
    let checkSpec: ConstraintEntry['checkSpec'];
    if (kind === 'required_check') {
      if (obj.checkSpec === undefined) {
        throw codedError(CODE_INVALID_CONSTRAINT_SET, `Constraint "${id}" of kind "required_check" requires checkSpec.`);
      }
      const invalid = describeInvalidTaskCriteria([obj.checkSpec]);
      if (invalid !== undefined) {
        throw codedError(CODE_INVALID_CONSTRAINT_SET, `Constraint "${id}" invalid checkSpec: ${invalid}`);
      }
      checkSpec = structuredClone(obj.checkSpec) as NonNullable<ConstraintEntry['checkSpec']>;
    } else if (obj.checkSpec !== undefined) {
      throw codedError(
        CODE_INVALID_CONSTRAINT_SET,
        `Constraint "${id}" checkSpec only applies to kind "required_check".`
      );
    }

    let splitSpec: ConstraintSplitSpec | undefined;
    if (kind === 'split_rule') {
      const sp = obj.splitSpec as Record<string, unknown> | null | undefined;
      if (sp === null || sp === undefined || typeof sp !== 'object' || Array.isArray(sp)) {
        throw codedError(CODE_INVALID_CONSTRAINT_SET, `Constraint "${id}" of kind "split_rule" requires splitSpec.`);
      }
      if (typeof sp.strategy !== 'string' || !VALID_SPLIT_STRATEGIES.has(sp.strategy)) {
        throw codedError(
          CODE_INVALID_CONSTRAINT_SET,
          `Constraint "${id}" splitSpec.strategy must be by_path_prefix, by_entity, or sequential_freeze.`
        );
      }
      if (
        sp.maxScopeItems !== undefined &&
        (typeof sp.maxScopeItems !== 'number' || !Number.isInteger(sp.maxScopeItems) || sp.maxScopeItems < 1)
      ) {
        throw codedError(CODE_INVALID_CONSTRAINT_SET, `Constraint "${id}" splitSpec.maxScopeItems must be a positive integer.`);
      }
      if (
        sp.disjointPathPrefixes !== undefined &&
        (!Array.isArray(sp.disjointPathPrefixes) ||
          sp.disjointPathPrefixes.some((p) => typeof p !== 'string' || p.trim().length === 0))
      ) {
        throw codedError(
          CODE_INVALID_CONSTRAINT_SET,
          `Constraint "${id}" splitSpec.disjointPathPrefixes must be an array of non-empty strings.`
        );
      }
      splitSpec = {
        strategy: sp.strategy as ConstraintSplitSpec['strategy'],
        ...(sp.maxScopeItems !== undefined ? { maxScopeItems: sp.maxScopeItems as number } : {}),
        ...(sp.disjointPathPrefixes !== undefined
          ? { disjointPathPrefixes: (sp.disjointPathPrefixes as string[]).map((p) => p.trim()) }
          : {}),
      };
    } else if (obj.splitSpec !== undefined) {
      throw codedError(CODE_INVALID_CONSTRAINT_SET, `Constraint "${id}" splitSpec only applies to kind "split_rule".`);
    }

    let scopeMatch: ConstraintEntry['scopeMatch'];
    if (obj.scopeMatch !== undefined) {
      if (obj.scopeMatch === null || typeof obj.scopeMatch !== 'object' || Array.isArray(obj.scopeMatch)) {
        throw codedError(CODE_INVALID_CONSTRAINT_SET, `Constraint "${id}" scopeMatch must be an object.`);
      }
      const sm = obj.scopeMatch as Record<string, unknown>;
      const allowedScopeKeys = new Set(['workerRoles', 'pathPrefixes']);
      // Part of the contract's scope shape, but no caller resolves constraints with them (tasks carry
      // no work kind, goals no tags, and tool names are unknown when a task is created, built or
      // completed), so a rule scoped by one would be stored and never apply. Refuse it instead.
      const unfilledScopeKeys = new Set(['workKinds', 'toolNames', 'goalTags']);
      const normalizedScope: Record<string, readonly string[]> = {};
      for (const [k, v] of Object.entries(sm)) {
        if (unfilledScopeKeys.has(k)) {
          throw codedError(
            CODE_INVALID_CONSTRAINT_SET,
            `Constraint "${id}" scopeMatch.${k} is not supported yet: nothing fills it when constraints are resolved, so the rule would never apply. Scope by workerRoles or pathPrefixes.`
          );
        }
        if (!allowedScopeKeys.has(k)) {
          throw codedError(CODE_INVALID_CONSTRAINT_SET, `Constraint "${id}" scopeMatch has unknown key "${k}".`);
        }
        if (v === undefined) continue;
        if (!Array.isArray(v) || v.some((x) => typeof x !== 'string' || x.trim().length === 0)) {
          throw codedError(
            CODE_INVALID_CONSTRAINT_SET,
            `Constraint "${id}" scopeMatch.${k} must be an array of non-empty strings.`
          );
        }
        normalizedScope[k] = (v as string[]).map((x) => x.trim());
      }
      scopeMatch = normalizedScope as NonNullable<ConstraintEntry['scopeMatch']>;
    }

    return {
      id,
      kind,
      rule,
      ...(scopeMatch !== undefined ? { scopeMatch } : {}),
      ...(checkSpec !== undefined ? { checkSpec } : {}),
      ...(splitSpec !== undefined ? { splitSpec } : {}),
    };
  });
}
