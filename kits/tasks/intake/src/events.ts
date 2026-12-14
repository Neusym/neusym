import { EVENT_WILDCARD, type KitInstance } from '@neusym/sdk';
import { planTriggerThrottle } from './auth.js';
import { spannedAdmit } from './port.js';
import {
  envelopeOnlyContextItem,
  EVENT_TRIGGER_SOURCE_PREFIX,
  eventContextItem,
  extractTriggerEventTimestampMs,
  extractTriggerIntentKey,
  matchesTrigger,
  renderTriggerPrompt,
} from './triggers.js';
import type { IntakeRuntime, InternalIntakePort } from './types.js';

export function createIntakeEvents(rt: IntakeRuntime, intakePort: InternalIntakePort): NonNullable<KitInstance['events']> {
  const { triggerRules } = rt;
  return {
    /**
     * Event triggers: each rule matching a committed live event admits one task, with the event id
     * as the delivery id, so a repeated delivery is deduplicated like any producer's. The handler
     * runs in the event's delivery context: the task acts for the event's actor, names the event as
     * its cause, and sits one hop deeper in the chain (the kernel's depth limit ends loops). A
     * rule's throttles are decided last and taken with the admission itself: a refused or failed
     * admission uses no slot, a redelivery of an admitted match is never throttled, and a throttled
     * match is refused visibly (`intake.rejected`).
     */
    [EVENT_WILDCARD]: async (ev, ctx) => {
      for (const rule of triggerRules) {
        if (!matchesTrigger(rule, ev)) continue;
        const intentKey = extractTriggerIntentKey(rule, ev);
        const eventTimestampMs = extractTriggerEventTimestampMs(rule, ev);
        const envelopeOnly = rule.contextMode === 'envelope_only';
        await spannedAdmit(
          rt,
          intakePort,
          ctx,
          {
            source: `${EVENT_TRIGGER_SOURCE_PREFIX}${rule.id}`,
            eventId: ev.id,
            declaredTenantId: ev.tenantId,
            ...(intentKey !== undefined ? { intentKey } : {}),
            ...(eventTimestampMs !== undefined ? { eventTimestampMs } : {}),
            prompt: renderTriggerPrompt(rule, ev),
            contextItems: [envelopeOnly ? envelopeOnlyContextItem(rule, ev) : eventContextItem(rule, ev)],
            ...(rule.goalId !== undefined ? { goalId: rule.goalId } : {}),
            ...(rule.workerRole !== undefined ? { workerRole: rule.workerRole } : {}),
            ...(rule.priority !== undefined ? { priority: rule.priority } : {}),
            ...(rule.urgency !== undefined ? { urgency: rule.urgency } : {}),
            ...(rule.agentDefId !== undefined ? { agentDefId: rule.agentDefId } : {}),
            ...(rule.agentDefName !== undefined ? { agentDefName: rule.agentDefName } : {}),
            ...(rule.procedureInput !== undefined ? { procedureInput: rule.procedureInput } : {}),
            ...(rule.outputSchema !== undefined ? { outputSchema: rule.outputSchema } : {}),
          },
          {
            verifyProducer: false,
            allowCleanEnvelope: envelopeOnly,
            throttle: () => planTriggerThrottle(rt, ctx, rule, ev),
          }
        );
      }
    },
  };
}
