import { POINT_TRIGGER_ADMIT } from '@neusym/contract-intake';
import type { DeclarativeRule } from '@neusym/contract-rules';
import { POINT_TASK_COMPLETE } from '@neusym/contract-tasks';
import { POINT_ACTION_AUTHORIZE } from '@neusym/contract-tools';
import { VALID_RULE_DECISIONS, VALID_RULE_POINTS } from './constants.js';

export function validateRule(rule: DeclarativeRule, path: string): void {
  if (!rule || typeof rule !== 'object') throw new Error(`${path}: rule must be an object.`);
  if (typeof rule.id !== 'string' || rule.id.trim().length === 0) throw new Error(`${path}.id: non-empty string required.`);
  if (!VALID_RULE_POINTS.has(rule.point)) {
    throw new Error(`${path}.point: "${String(rule.point)}" is not a supported guard point.`);
  }
  if (!VALID_RULE_DECISIONS.has(rule.decision)) {
    throw new Error(`${path}.decision: "${String(rule.decision)}" must be "deny" or "require_approval".`);
  }
  if (typeof rule.code !== 'string' || rule.code.trim().length === 0) throw new Error(`${path}.code: non-empty string required.`);
  if (typeof rule.reason !== 'string' || rule.reason.trim().length === 0) throw new Error(`${path}.reason: non-empty string required.`);
  validateCondition(rule.when, `${path}.when`, rule.point);
}

export const VALID_CONDITION_KEYS: ReadonlySet<string> = new Set([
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

/** Keys every point's matcher checks: the actor, the goal, and the combinators. */
const COMMON_CONDITION_KEYS = ['actorId', 'actorIn', 'goalId', 'all', 'any', 'not'];

/**
 * The condition keys each point's matcher reads. A key of another point would be ignored there,
 * so a rule naming it would match more (or, under `not`, less) than it says.
 */
export const CONDITION_KEYS_BY_POINT: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  [POINT_TRIGGER_ADMIT, new Set([...COMMON_CONDITION_KEYS, 'source', 'promptIncludes', 'promptExcludes'])],
  [
    POINT_ACTION_AUTHORIZE,
    new Set([
      ...COMMON_CONDITION_KEYS,
      'toolName',
      'effect',
      'argEquals',
      'argGt',
      'argGte',
      'argLt',
      'argLte',
      'argIn',
      'argNotIn',
      'argMissing',
    ]),
  ],
  [POINT_TASK_COMPLETE, new Set([...COMMON_CONDITION_KEYS, 'outputIncludes', 'outputMissing', 'minEvidenceIds'])],
]);

export const MAX_CONDITION_DEPTH = 16;

/** Validates a condition tree; with `point`, also refuses keys that point's matcher never reads. */
export function validateCondition(when: unknown, path: string, point?: string, depth = 0): void {
  if (when === undefined) return;
  if (depth > MAX_CONDITION_DEPTH) {
    throw new Error(`${path}: rule condition nesting exceeds maximum depth (${MAX_CONDITION_DEPTH}).`);
  }
  if (when === null || typeof when !== 'object' || Array.isArray(when)) {
    throw new Error(`${path}: rule condition must be an object.`);
  }
  const obj = when as Record<string, unknown>;
  const pointKeys = point !== undefined ? CONDITION_KEYS_BY_POINT.get(point) : undefined;
  for (const key of Object.keys(obj)) {
    if (!VALID_CONDITION_KEYS.has(key)) {
      throw new Error(`${path}.${key}: unknown rule condition key.`);
    }
    if (pointKeys !== undefined && !pointKeys.has(key)) {
      throw new Error(`${path}.${key}: condition key is never checked at point "${point}".`);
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
    obj.all.forEach((child, idx) => validateCondition(child, `${path}.all[${idx}]`, point, depth + 1));
  }
  if (obj.any !== undefined) {
    if (!Array.isArray(obj.any)) throw new Error(`${path}.any: expected array of conditions.`);
    obj.any.forEach((child, idx) => validateCondition(child, `${path}.any[${idx}]`, point, depth + 1));
  }
  if (obj.not !== undefined) {
    validateCondition(obj.not, `${path}.not`, point, depth + 1);
  }
}
