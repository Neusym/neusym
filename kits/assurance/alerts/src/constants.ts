import { EVENT_BUDGET_EXCEEDED, EVENT_KILL_SWITCH_CHANGED } from '@neusym/contract-budget';
import { EVENT_PLAN_BUDGET_EXHAUSTED, EVENT_PLAN_STEP_FAILED } from '@neusym/contract-planner';
import { EVENT_TASK_CHANGED } from '@neusym/contract-tasks';
import { EVENT_ACTION_COMPLETED } from '@neusym/contract-tools';
import type { KitManifest } from '@neusym/sdk';
import kitJson from '../kit.json' with { type: 'json' };
import type { AlertRule } from './types.js';

export const ALERTS_KIT: KitManifest = kitJson as KitManifest;

/** The payload fields a notice's summary may show: ids, codes and fixed words, never free text. */
export const SUMMARY_FIELDS = [
  'taskId',
  'runId',
  'goalId',
  'planId',
  'stepId',
  'scopeId',
  'toolName',
  'status',
  'code',
  'haltCode',
  'failureCode',
  'reasonCode',
  'decidedBy',
  'enabled',
] as const;

/** The payload fields a rule's `codes` are matched against. */
export const CODE_FIELDS = ['code', 'haltCode', 'failureCode', 'reasonCode'] as const;

/** A summary value: printable ASCII without spaces, as ids and codes are. Anything else is left out. */
export const SUMMARY_VALUE_RE = /^[\x21-\x7e]{1,200}$/;
export const RULE_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;
export const EVENT_TYPE_PATTERN_RE = /^(?:\*|[a-z0-9_]+(?:\.[a-z0-9_]+)*(?:\.\*)?)$/;
export const CODE_PATTERN_RE = /^[A-Z0-9_]+\*?$/;
export const MAX_TITLE_CHARS = 120;

/**
 * The stops an operator should hear about without writing a rule: work that stopped for money, a
 * plan that cannot go on by itself, and a write or an output a safety check held back. The guards
 * that hold them back publish no events of their own: the refusal shows on the call
 * (`action.completed`) or on the task (`task.changed`).
 */
const DEFAULTS: AlertRule[] = [
  { id: 'budget-exceeded', eventTypes: [EVENT_BUDGET_EXCEEDED], urgency: 'urgent', title: 'Budget spent: work charged to it stopped' },
  { id: 'kill-switch-on', eventTypes: [EVENT_KILL_SWITCH_CHANGED], where: { enabled: true }, urgency: 'urgent', title: 'Kill switch turned on' },
  { id: 'plan-step-failed', eventTypes: [EVENT_PLAN_STEP_FAILED], urgency: 'normal', title: 'A plan step failed' },
  { id: 'plan-paused', eventTypes: [EVENT_PLAN_BUDGET_EXHAUSTED], urgency: 'normal', title: 'A plan paused: its allowance, budget or event depth ran out' },
  {
    id: 'write-blocked',
    eventTypes: [EVENT_ACTION_COMPLETED],
    where: { status: 'denied' },
    codes: ['TAINTED_WRITE_BLOCKED'],
    urgency: 'urgent',
    title: 'A write was blocked: its run read untrusted content',
  },
  // A leased secret in an output (SECRET_LEAK_BLOCKED) or any other output.release refusal.
  { id: 'output-blocked', eventTypes: [EVENT_TASK_CHANGED], where: { status: 'blocked_output' }, urgency: 'urgent', title: 'A task output was held back' },
];
export const DEFAULT_RULES: readonly AlertRule[] = Object.freeze(DEFAULTS);

/** The event types the default rules look at, which the kit listens to by name. */
export const DEFAULT_EVENT_TYPES: readonly string[] = Object.freeze([...new Set(DEFAULTS.flatMap((r) => r.eventTypes))]);
