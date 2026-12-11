import { NOTIFIER_CONTRACT, NOTIFIER_PORT, type NotifierKitPort } from '@neusym/contract-notifier';
import {
  captureAllows,
  captureOf,
  EVENT_WILDCARD,
  type KitDefinition,
  type RuntimeContext,
  type StoredEvent,
} from '@neusym/sdk';
import { ALERTS_KIT, DEFAULT_EVENT_TYPES, DEFAULT_RULES } from './constants.js';
import { noticeFor, ruleMatches, validateRule } from './rules.js';
import type { AlertRule } from './types.js';

export { ALERTS_KIT, DEFAULT_RULES } from './constants.js';
export type { AlertFieldMatch, AlertRule } from './types.js';

export const alertsKit: KitDefinition = {
  manifest: ALERTS_KIT,
  contracts: { ports: [NOTIFIER_CONTRACT] },
  create(handles, config) {
    const configured = ((config.rules as readonly unknown[] | undefined) ?? []).map(validateRule);
    const rules: readonly AlertRule[] = [...(config.defaultRules === false ? [] : DEFAULT_RULES), ...configured];
    const ids = new Set<string>();
    for (const rule of rules) {
      if (ids.has(rule.id)) throw new Error(`alerts rule id "${rule.id}" is used twice (default rules are on unless defaultRules is false).`);
      ids.add(rule.id);
    }

    const handle = async (ev: StoredEvent, ctx: RuntimeContext): Promise<void> => {
      // Evaluation work (a shadow replay, a sandbox trial) is not the environment's own work, and
      // work that may keep nothing about itself (capture `none`) is not reported either.
      if (ev.mode !== undefined && ev.mode !== 'live') return;
      if (!captureAllows(captureOf(ctx), 'metadata')) return;
      const payload =
        ev.payload !== null && typeof ev.payload === 'object' && !Array.isArray(ev.payload)
          ? (ev.payload as Readonly<Record<string, unknown>>)
          : {};
      if (payload.evalRunId !== undefined) return;
      const matched = rules.filter((rule) => ruleMatches(rule, ev.type, payload));
      if (matched.length === 0) return;
      const notifier = handles.requirePort<NotifierKitPort>(NOTIFIER_PORT);
      // A failure fails the delivery, which is retried; the notice id makes a retry send nothing twice.
      for (const rule of matched) await notifier.notify(ctx, noticeFor(rule, ev, payload));
    };

    // The default rules' events are listened to by name (the manifest names their contracts); the
    // wildcard listener takes every other event, for the operator's own rules.
    const named = new Set(DEFAULT_EVENT_TYPES);
    return {
      events: {
        ...Object.fromEntries(DEFAULT_EVENT_TYPES.map((type) => [type, handle])),
        [EVENT_WILDCARD]: async (ev, ctx) => {
          if (named.has(ev.type)) return;
          await handle(ev, ctx);
        },
      },
    };
  },
};

export function createAlertsKit(): KitDefinition {
  return alertsKit;
}

export default alertsKit;
