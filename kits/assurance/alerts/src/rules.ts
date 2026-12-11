import { NOTICE_URGENCIES, type NoticeInput, type NoticeUrgency } from '@neusym/contract-notifier';
import type { StoredEvent } from '@neusym/sdk';
import {
  CODE_FIELDS,
  CODE_PATTERN_RE,
  EVENT_TYPE_PATTERN_RE,
  MAX_TITLE_CHARS,
  RULE_ID_RE,
  SUMMARY_FIELDS,
  SUMMARY_VALUE_RE,
} from './constants.js';
import type { AlertFieldMatch, AlertRule } from './types.js';

const isScalar = (v: unknown): v is string | number | boolean =>
  typeof v === 'string' || typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v));

/** Checks one configured rule, so a bad rule stops the workspace from starting instead of never firing. */
export function validateRule(raw: unknown, index: number): AlertRule {
  const where = `alerts rules[${index}]`;
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`${where} must be an object.`);
  const r = raw as Record<string, unknown>;
  const known = new Set(['id', 'eventTypes', 'where', 'codes', 'urgency', 'title']);
  const unknown = Object.keys(r).filter((k) => !known.has(k));
  if (unknown.length > 0) throw new Error(`${where} has unknown field(s): ${unknown.join(', ')}.`);
  if (typeof r.id !== 'string' || !RULE_ID_RE.test(r.id)) throw new Error(`${where}.id must match ${RULE_ID_RE}.`);
  if (!Array.isArray(r.eventTypes) || r.eventTypes.length === 0 || r.eventTypes.some((t) => typeof t !== 'string' || !EVENT_TYPE_PATTERN_RE.test(t))) {
    throw new Error(`${where}.eventTypes must be a non-empty list of event types, "prefix.*" or "*".`);
  }
  if (r.where !== undefined) {
    if (r.where === null || typeof r.where !== 'object' || Array.isArray(r.where)) throw new Error(`${where}.where must be an object.`);
    for (const [field, value] of Object.entries(r.where)) {
      const ok = isScalar(value) || (Array.isArray(value) && value.length > 0 && value.every(isScalar));
      if (!ok) throw new Error(`${where}.where.${field} must be a string, number or boolean, or a non-empty list of them.`);
    }
  }
  if (r.codes !== undefined && (!Array.isArray(r.codes) || r.codes.length === 0 || r.codes.some((c) => typeof c !== 'string' || !CODE_PATTERN_RE.test(c)))) {
    throw new Error(`${where}.codes must be a non-empty list of codes (UPPER_CASE, or PREFIX_*).`);
  }
  if (r.urgency !== undefined && !NOTICE_URGENCIES.includes(r.urgency as NoticeUrgency)) {
    throw new Error(`${where}.urgency must be one of ${NOTICE_URGENCIES.join(', ')}.`);
  }
  if (r.title !== undefined && (typeof r.title !== 'string' || r.title.trim().length === 0 || r.title.length > MAX_TITLE_CHARS)) {
    throw new Error(`${where}.title must be 1-${MAX_TITLE_CHARS} characters.`);
  }
  return {
    id: r.id,
    eventTypes: [...(r.eventTypes as string[])],
    ...(r.where !== undefined ? { where: structuredClone(r.where) as Record<string, AlertFieldMatch> } : {}),
    ...(r.codes !== undefined ? { codes: [...(r.codes as string[])] } : {}),
    urgency: (r.urgency as NoticeUrgency | undefined) ?? 'normal',
    ...(r.title !== undefined ? { title: (r.title as string).trim() } : {}),
  };
}

const matchesPattern = (value: string, pattern: string, wildcard: string): boolean =>
  pattern === '*' || (pattern.endsWith(wildcard) ? value.startsWith(pattern.slice(0, -1)) : value === pattern);

/** The codes an event carries (`code`, `haltCode`, `failureCode`, `reasonCode`). */
export function codesOf(payload: Readonly<Record<string, unknown>>): string[] {
  return CODE_FIELDS.map((f) => payload[f]).filter((v): v is string => typeof v === 'string');
}

/** Whether `rule` turns this event into an alert. */
export function ruleMatches(rule: AlertRule, type: string, payload: Readonly<Record<string, unknown>>): boolean {
  if (!rule.eventTypes.some((p) => matchesPattern(type, p, '.*'))) return false;
  for (const [field, expected] of Object.entries(rule.where ?? {})) {
    if (!Object.hasOwn(payload, field)) return false;
    const actual = payload[field];
    const allowed = Array.isArray(expected) ? expected : [expected];
    if (!allowed.some((v) => v === actual)) return false;
  }
  if (rule.codes !== undefined) {
    const codes = codesOf(payload);
    if (!rule.codes.some((p) => codes.some((c) => matchesPattern(c, p, '*')))) return false;
  }
  return true;
}

/**
 * The notice for one rule and event. It carries ids, codes and fixed words from the payload, never
 * its free text (a halt reason can quote what a run read), and its id comes from the rule and the
 * event, so a redelivered event finds the notice already sent.
 */
export function noticeFor(rule: AlertRule, ev: StoredEvent, payload: Readonly<Record<string, unknown>>): NoticeInput {
  const facts = SUMMARY_FIELDS.flatMap((f) => {
    const v = payload[f];
    if (typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v))) return [`${f}=${String(v)}`];
    return typeof v === 'string' && SUMMARY_VALUE_RE.test(v) ? [`${f}=${v}`] : [];
  });
  const code = codesOf(payload).find((c) => SUMMARY_VALUE_RE.test(c));
  const idOf = (field: 'taskId' | 'goalId'): string | undefined => {
    const v = payload[field];
    if (typeof v === 'string' && SUMMARY_VALUE_RE.test(v)) return v;
    return field === 'taskId' ? ev.taskId : undefined;
  };
  const taskId = idOf('taskId');
  const goalId = idOf('goalId');
  return {
    id: `alert:${rule.id}:${ev.id}`,
    tenantId: ev.tenantId,
    kind: 'alert',
    ref: ev.id,
    title: rule.title ?? `${ev.type}${code !== undefined ? ` (${code})` : ''}`,
    summary: [ev.type, ...facts].join(' · '),
    urgency: rule.urgency,
    ...(taskId !== undefined ? { taskId } : {}),
    ...(goalId !== undefined ? { goalId } : {}),
    metadata: { ruleId: rule.id, eventType: ev.type, eventId: ev.id, ...(code !== undefined ? { code } : {}) },
  };
}
