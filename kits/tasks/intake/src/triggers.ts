import {
  EVENT_EXTERNAL_EVENT_RECEIVED,
  EVENT_INTAKE_ACCEPTED,
  EVENT_INTAKE_REJECTED,
  type TriggerContextMode,
} from '@neusym/contract-intake';
import {
  ENVELOPE_STRING_RE,
  findUntrustedEnvelopeContent,
  TASK_TRUSTED_ENVELOPE_CONTEXT_KIND,
} from '@neusym/contract-tasks';
import {
  EVENT_WILDCARD,
  matchesEventTypeList,
  matchesEventWhere,
  readEventPath,
  type ContextItem,
  type EventWhereClause,
  type JsonSchema,
  type StoredEvent,
} from '@neusym/sdk';

/** Admissions a trigger rule makes name `event:<rule id>` as their source (producer). */
export const EVENT_TRIGGER_SOURCE_PREFIX = 'event:';

export interface TriggerRateLimit {
  readonly maxEvents?: number;
  readonly maxPerWindow?: number;
  readonly windowMs: number;
}

/**
 * One rule in intake's `triggers` config: when a live event matching `on` / `onAny` and the
 * symbolic `where` clause is committed, admit a task with `prompt`.
 */
export interface TriggerRule {
  /** Names the rule; admissions carry source `event:<id>`, so each (rule, event) admits once. */
  readonly id: string;
  /** Single event type pattern (`exact`, `<prefix>.*`, or `*`). At least one of `on` or `onAny` is required. */
  readonly on?: string;
  /** List of event type patterns (`exact`, `<prefix>.*`, or `*`). */
  readonly onAny?: readonly string[];
  /**
   * The task's instruction. It may name the event's envelope (`{{type}}`, `{{id}}`, `{{source}}`,
   * `{{runId}}`, `{{taskId}}`, `{{actorId}}`), which the kernel stamped, never its payload.
   */
  readonly prompt: string;
  /**
   * Symbolic predicate over the event (`{ "payload.priority": "high" }`, operator objects
   * `$eq`/`$ne`/`$in`/`$notIn`/`$gt`/`$gte`/`$lt`/`$lte`/`$exists`/`$prefix`/`$suffix`/`$includes`,
   * and logical combinators `$all`/`$any`/`$not`).
   */
  readonly where?: EventWhereClause;
  readonly goalId?: string;
  readonly workerRole?: string;
  readonly priority?: number;
  readonly urgency?: 'low' | 'normal' | 'high' | 'critical';
  readonly agentDefId?: string;
  readonly agentDefName?: string;
  readonly procedureInput?: Readonly<Record<string, unknown>>;
  readonly outputSchema?: JsonSchema;
  /** Dotted path on the event supplying `intentKey` for cross-event out-of-order rejection. */
  readonly intentKeyPath?: string;
  /** Dotted path on the event supplying `eventTimestampMs` (finite epoch ms or ISO timestamp string). */
  readonly eventTimestampPath?: string;
  /**
   * Context attachment mode:
   * - `tainted_payload` (default): attaches the full event payload stamped as `tainted: true`.
   * - `envelope_only`: attaches only kernel-stamped scalar envelope metadata with `tainted: false`
   *   (a tasks@1 `trusted_envelope`, kept clean by `injection-guard`) so clean acting runs can start
   *   untainted and read untrusted data through a `declassifies` tool.
   */
  readonly contextMode?: TriggerContextMode;
  /** Minimum milliseconds between admissions for the same `(rule.id, groupKey)`. */
  readonly cooldownMs?: number;
  /** Static debounce key or dotted path on the event used with `debounceMs`. */
  readonly debounceKey?: string;
  readonly debounceKeyPath?: string;
  readonly debounceMs?: number;
  /** Sliding/fixed-window cap on admissions per `(rule.id, groupKey)`. */
  readonly rateLimit?: TriggerRateLimit;
  /** Dotted path on the event used to bucket `cooldownMs` / `rateLimit` (defaults to rule-global `"*"`). */
  readonly groupByPath?: string;
}

const ENVELOPE_FIELDS = ['type', 'id', 'source', 'runId', 'taskId', 'actorId'] as const;
type EnvelopeField = (typeof ENVELOPE_FIELDS)[number];
const PLACEHOLDER = /\{\{([^}]*)\}\}/g;
const SAFE_SCALAR_ID_MAX_CHARS = 128;

/** Checks the configured rules: unique ids, at least one event matcher, and envelope-only prompts. */
export function parseTriggerRules(raw: unknown): readonly TriggerRule[] {
  const rules = (Array.isArray(raw) ? raw : []) as TriggerRule[];
  const seen = new Set<string>();
  for (const rule of rules) {
    if (seen.has(rule.id)) throw new Error(`intake: trigger id "${rule.id}" is used twice.`);
    seen.add(rule.id);
    const hasOn = typeof rule.on === 'string' && rule.on.trim().length > 0;
    const hasOnAny = Array.isArray(rule.onAny) && rule.onAny.length > 0;
    if (!hasOn && !hasOnAny) {
      throw new Error(`intake: trigger "${rule.id}" must declare "on" or a non-empty "onAny" list.`);
    }
    if (rule.rateLimit !== undefined) {
      const cap = rule.rateLimit.maxPerWindow ?? rule.rateLimit.maxEvents;
      if (typeof cap !== 'number' || !Number.isInteger(cap) || cap < 1) {
        throw new Error(`intake: trigger "${rule.id}" rateLimit must specify positive integer "maxPerWindow" or "maxEvents".`);
      }
    }
    for (const [, rawField] of rule.prompt.matchAll(PLACEHOLDER)) {
      const field = (rawField ?? '').trim();
      if (!ENVELOPE_FIELDS.includes(field as EnvelopeField)) {
        throw new Error(
          `intake: trigger "${rule.id}" names "{{${field}}}" in its prompt; a prompt may name only ${ENVELOPE_FIELDS.map((f) => `{{${f}}}`).join(', ')}. The payload reaches the task as context.`
        );
      }
    }
  }
  return rules;
}

/**
 * Whether the rule answers this event. Replays and simulations never trigger work.
 * Pure wildcard `*` skips `intake.accepted` and `intake.rejected` so a catch-all rule cannot
 * trivially recurse on its own admissions (explicit `on: "intake.rejected"` still matches).
 */
export function matchesTrigger(rule: TriggerRule, ev: StoredEvent): boolean {
  if ((ev.mode ?? 'live') !== 'live') return false;
  const isIntakeSelfEvent = ev.type === EVENT_INTAKE_ACCEPTED || ev.type === EVENT_INTAKE_REJECTED;
  if (isIntakeSelfEvent) {
    const explicitlyMatched =
      (rule.on !== undefined && rule.on !== EVENT_WILDCARD && rule.on === ev.type) ||
      (rule.onAny !== undefined && rule.onAny.some((p) => p !== EVENT_WILDCARD && p === ev.type));
    if (!explicitlyMatched) return false;
  }
  if (!matchesEventTypeList(ev.type, rule.on, rule.onAny)) return false;
  return matchesEventWhere(ev, rule.where);
}

export function renderTriggerPrompt(rule: TriggerRule, ev: StoredEvent): string {
  return rule.prompt.replace(PLACEHOLDER, (_match, rawField: string) => {
    const field = rawField.trim() as EnvelopeField;
    return String(ev[field] ?? '');
  });
}

/** Extracts an optional non-empty string `intentKey` from the event via `rule.intentKeyPath`. */
export function extractTriggerIntentKey(rule: TriggerRule, ev: StoredEvent): string | undefined {
  if (!rule.intentKeyPath) return undefined;
  const val = readEventPath(ev, rule.intentKeyPath);
  if (typeof val === 'string' && val.trim().length > 0) return val.trim();
  if (typeof val === 'number' && Number.isFinite(val)) return String(val);
  return undefined;
}

/** Extracts an optional finite epoch-ms timestamp from the event via `rule.eventTimestampPath`. */
export function extractTriggerEventTimestampMs(rule: TriggerRule, ev: StoredEvent): number | undefined {
  if (!rule.eventTimestampPath) return undefined;
  const val = readEventPath(ev, rule.eventTimestampPath);
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (typeof val === 'string' && val.trim().length > 0) {
    const parsed = Date.parse(val);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

/** Extracts the rate-limit / cooldown bucket key for `(rule, ev)`. */
export function extractTriggerGroupKey(rule: TriggerRule, ev: StoredEvent): string {
  if (!rule.groupByPath) return '*';
  const val = readEventPath(ev, rule.groupByPath);
  if (typeof val === 'string' && val.trim().length > 0) return val.trim().slice(0, SAFE_SCALAR_ID_MAX_CHARS);
  if (typeof val === 'number' && Number.isFinite(val)) return String(val);
  if (typeof val === 'boolean') return String(val);
  return '*';
}

/** Extracts the debounce bucket key for `(rule, ev)`. */
export function extractTriggerDebounceKey(rule: TriggerRule, ev: StoredEvent): string | undefined {
  if (rule.debounceKeyPath) {
    const val = readEventPath(ev, rule.debounceKeyPath);
    if (typeof val === 'string' && val.trim().length > 0) return val.trim().slice(0, SAFE_SCALAR_ID_MAX_CHARS);
    if (typeof val === 'number' && Number.isFinite(val)) return String(val);
    if (typeof val === 'boolean') return String(val);
  }
  if (rule.debounceKey && rule.debounceKey.trim().length > 0) return rule.debounceKey.trim();
  if (rule.debounceMs !== undefined && rule.debounceMs > 0) return extractTriggerGroupKey(rule, ev);
  return undefined;
}

/** An external scalar the envelope may carry: an identifier-like string, else nothing (dropped). */
function safeScalarString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > SAFE_SCALAR_ID_MAX_CHARS) return undefined;
  return ENVELOPE_STRING_RE.test(trimmed) ? trimmed : undefined;
}

/** The event as the task sees it when `contextMode === 'tainted_payload'` (default). */
export function eventContextItem(rule: TriggerRule, ev: StoredEvent): ContextItem {
  return {
    id: ev.id,
    source: `${EVENT_TRIGGER_SOURCE_PREFIX}${rule.id}`,
    tenantId: ev.tenantId,
    kind: 'event',
    content: { type: ev.type, source: ev.source, occurredAt: ev.occurredAt, payload: ev.payload },
  };
}

/**
 * Clean envelope-only context item (`tainted: false`): contains ONLY kernel-stamped envelope fields
 * (and, when `external.event.received` came from an authenticated `trustedContextProducers` source,
 * bounded scalar identifiers). Never carries raw untrusted payload text.
 *
 * It is a `trusted_envelope` item (tasks@1), which `injection-guard` keeps clean. A field that is not
 * an identifier-like scalar (an actor id with spaces, an odd event source) fails that check: the item
 * is then a tainted `event_envelope` instead, never a clean one with free text in it.
 */
export function envelopeOnlyContextItem(rule: TriggerRule, ev: StoredEvent): ContextItem {
  const envelope: Record<string, unknown> = {
    id: ev.id,
    type: ev.type,
    source: ev.source,
    occurredAt: ev.occurredAt,
    ...(ev.runId !== undefined ? { runId: ev.runId } : {}),
    ...(ev.taskId !== undefined ? { taskId: ev.taskId } : {}),
    ...(ev.actorId !== undefined ? { actorId: ev.actorId } : {}),
  };
  if (ev.type === EVENT_EXTERNAL_EVENT_RECEIVED && ev.payload && typeof ev.payload === 'object') {
    const p = ev.payload as Record<string, unknown>;
    if (p.trustedContext === true) {
      const extSource = safeScalarString(p.source);
      const extEventId = safeScalarString(p.eventId);
      const extType = safeScalarString(p.eventType);
      const subjectId = safeScalarString(p.subjectId);
      const intentKey = safeScalarString(p.intentKey);
      if (extSource !== undefined) envelope.externalSource = extSource;
      if (extEventId !== undefined) envelope.externalEventId = extEventId;
      if (extType !== undefined) envelope.externalEventType = extType;
      if (subjectId !== undefined) envelope.subjectId = subjectId;
      if (intentKey !== undefined) envelope.intentKey = intentKey;
    }
  }
  const closed = findUntrustedEnvelopeContent(envelope).length === 0;
  return {
    id: ev.id,
    source: `${EVENT_TRIGGER_SOURCE_PREFIX}${rule.id}`,
    tenantId: ev.tenantId,
    kind: closed ? TASK_TRUSTED_ENVELOPE_CONTEXT_KIND : 'event_envelope',
    content: envelope,
    tainted: !closed,
  };
}
