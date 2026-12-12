import { CHOICES_CONTRACT, CHOICES_EVENTS, CHOICES_PORT } from '@neusym/contract-choices';
import { NOTIFIER_CONTRACT } from '@neusym/contract-notifier';
import { SCHEDULER_CONTRACT } from '@neusym/contract-scheduler';
import { SCOPES_CONTRACT } from '@neusym/contract-scopes';
import { TASKS_CONTRACT, TASKS_EVENTS } from '@neusym/contract-tasks';
import { TOOLS_CONTRACT } from '@neusym/contract-tools';
import type { KitDefinition } from '@neusym/sdk';
import { CHOICES_KIT } from './constants.js';
import { createChoicesEvents } from './events.js';
import { createChoicesPort } from './port.js';
import { registerChoiceTools } from './tools.js';
import type { ChoicesRuntime } from './types.js';

export { CHOICE_WAIT_TIMER_PREFIX, CHOICES_KIT } from './constants.js';

export const choicesKit: KitDefinition = {
  manifest: CHOICES_KIT,
  contracts: {
    ports: [CHOICES_CONTRACT, TASKS_CONTRACT, TOOLS_CONTRACT, SCHEDULER_CONTRACT, NOTIFIER_CONTRACT, SCOPES_CONTRACT],
    events: [...CHOICES_EVENTS, ...TASKS_EVENTS],
  },
  create(handles, config) {
    const rolesMap: Record<string, readonly string[]> = {};
    const rawRoles = config.answererRolesByActor as Record<string, unknown> | undefined;
    if (rawRoles && typeof rawRoles === 'object' && !Array.isArray(rawRoles)) {
      for (const [actor, roles] of Object.entries(rawRoles)) {
        if (Array.isArray(roles)) {
          rolesMap[actor] = roles.filter((r): r is string => typeof r === 'string' && r.trim().length > 0).map((r) => r.trim());
        }
      }
    }
    const rt: ChoicesRuntime = {
      handles,
      allowSelfAnswer: config.allowSelfAnswer === true,
      defaultWaitMs: (config.defaultWaitMs as number | undefined) ?? 0,
      defaultAllowedRoles: ((config.defaultAllowedRoles as readonly string[] | undefined) ?? []).map((r) => r.trim()).filter(Boolean),
      answererRolesByActor: rolesMap,
    };
    const choicesPort = createChoicesPort(rt);
    return {
      ports: { [CHOICES_PORT]: choicesPort },
      events: createChoicesEvents(rt),
      start() {
        registerChoiceTools(rt, choicesPort);
      },
    };
  },
};

export function createChoicesKit(): KitDefinition {
  return choicesKit;
}

export default choicesKit;
