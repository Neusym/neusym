import { INTAKE_CONTRACT, INTAKE_EVENTS, INTAKE_POINTS, INTAKE_PORT } from '@neusym/contract-intake';
import { TASKS_CONTRACT } from '@neusym/contract-tasks';
import type { KitDefinition } from '@neusym/sdk';
import { INTAKE_KIT } from './constants.js';
import { createIntakeEvents } from './events.js';
import { createIntakePort, createSpannedIntakePort } from './port.js';
import { EVENT_TRIGGER_SOURCE_PREFIX, parseTriggerRules } from './triggers.js';
import type { IntakeRuntime, ProducerRateLimitConfig, TrustedProducerEntry } from './types.js';

export { INTAKE_KIT } from './constants.js';

export { EVENT_TRIGGER_SOURCE_PREFIX, type TriggerRateLimit, type TriggerRule } from './triggers.js';

export const intakeKit: KitDefinition = {
  manifest: INTAKE_KIT,
  contracts: {
    ports: [INTAKE_CONTRACT, TASKS_CONTRACT],
    points: INTAKE_POINTS,
    events: INTAKE_EVENTS,
  },
  create(handles, config) {
    const requireTrustedProducer = config.requireTrustedProducer as boolean;
    /** contract review #9: how far ahead of this receiver a producer's event timestamp may be. */
    const maxEventClockSkewMs = ((config.maxEventClockSkewSeconds as number | undefined) ?? 300) * 1000;
    const rawTrustedContextProducers = config.trustedContextProducers as readonly string[];
    for (const producer of rawTrustedContextProducers) {
      if (producer.startsWith(EVENT_TRIGGER_SOURCE_PREFIX)) {
        throw new Error(
          `intake: trustedContextProducers cannot include reserved event-trigger prefix "${producer}".`
        );
      }
    }
    const trustedContextProducers = new Set(rawTrustedContextProducers);
    const triggerRules = parseTriggerRules(config.triggers);
    const producerRateLimit = config.producerRateLimit as ProducerRateLimitConfig | undefined;
    const trustedProducers = new Map<string, TrustedProducerEntry>();

    const rt: IntakeRuntime = {
      handles,
      requireTrustedProducer,
      maxEventClockSkewMs,
      ...(producerRateLimit !== undefined ? { producerRateLimit } : {}),
      trustedContextProducers,
      triggerRules,
      trustedProducers,
    };
    const intakePort = createIntakePort(rt);

    const spannedPort = createSpannedIntakePort(rt, intakePort);

    return {
      ports: { [INTAKE_PORT]: spannedPort },
      events: createIntakeEvents(rt, intakePort),
    };
  },
};

export function createIntakeKit(): KitDefinition {
  return intakeKit;
}

export default intakeKit;
