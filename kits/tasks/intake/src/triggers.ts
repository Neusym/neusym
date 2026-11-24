import type { ContextItem, StoredEvent } from '@nsym/sdk';

/** Admissions a trigger rule makes name `event:<rule id>` as their source (producer). */
export const EVENT_TRIGGER_SOURCE_PREFIX = 'event:';

/**
 * One rule in intake's `triggers` config: when an event of type `on` (whose fields match every
 * `where` entry) is committed, admit a task with `prompt`.
 */
export interface TriggerRule {
  /** Names the rule; admissions carry source `event:<id>`, so each (rule, event) admits once. */
  readonly id: string;
  /** The event type the rule answers. */
  readonly on: string;
  /**
   * The task's instruction. It may name the event's envelope (`{{type}}`, `{{id}}`, `{{source}}`,
   * `{{runId}}`, `{{taskId}}`, `{{actorId}}`), which the kernel stamped, never its payload: the payload
   * reaches the task as a tainted context item, so event content cannot pose as instructions.
   */
  readonly prompt: string;
  /** Exact matches on the event, by dotted path (for example `{ "payload.rating": "down" }`). */
  readonly where?: Readonly<Record<string, unknown>>;
  readonly goalId?: string;
  readonly workerRole?: string;
  readonly agentDefId?: string;
  readonly procedureInput?: Readonly<Record<string, unknown>>;
}

const ENVELOPE_FIELDS = ['type', 'id', 'source', 'runId', 'taskId', 'actorId'] as const;
type EnvelopeField = (typeof ENVELOPE_FIELDS)[number];
const PLACEHOLDER = /\{\{([^}]*)\}\}/g;

function readPath(value: unknown, path: string): unknown {
  let cur = value;
  for (const segment of path.split('.')) {
    if (cur === null || typeof cur !== 'object' || !Object.hasOwn(cur, segment)) return undefined;
    cur = (cur as Record<string, unknown>)[segment];
  }
  return cur;
}

/** Checks the configured rules: unique ids, and prompts that name only envelope fields. */
export function parseTriggerRules(raw: unknown): readonly TriggerRule[] {
  const rules = (Array.isArray(raw) ? raw : []) as TriggerRule[];
  const seen = new Set<string>();
  for (const rule of rules) {
    if (seen.has(rule.id)) throw new Error(`intake: trigger id "${rule.id}" is used twice.`);
    seen.add(rule.id);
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

/** Whether the rule answers this event. Replays and simulations never trigger work. */
export function matchesTrigger(rule: TriggerRule, ev: StoredEvent): boolean {
  if ((ev.mode ?? 'live') !== 'live' || ev.type !== rule.on) return false;
  return Object.entries(rule.where ?? {}).every(([path, expected]) => readPath(ev, path) === expected);
}

export function renderTriggerPrompt(rule: TriggerRule, ev: StoredEvent): string {
  return rule.prompt.replace(PLACEHOLDER, (_match, rawField: string) => {
    const field = rawField.trim() as EnvelopeField;
    return String(ev[field] ?? '');
  });
}

/** The event as the task sees it: a context item intake stamps as coming from the trigger, tainted. */
export function eventContextItem(rule: TriggerRule, ev: StoredEvent): ContextItem {
  return {
    id: ev.id,
    source: `${EVENT_TRIGGER_SOURCE_PREFIX}${rule.id}`,
    tenantId: ev.tenantId,
    kind: 'event',
    content: { type: ev.type, source: ev.source, occurredAt: ev.occurredAt, payload: ev.payload },
  };
}
