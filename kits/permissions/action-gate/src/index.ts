import { DELEGATION_POINTS } from '@neusym/contract-delegation';
import { GOALS_CONTRACT, GOALS_EVENTS } from '@neusym/contract-goals';
import { GRANTS_CONTRACT, GRANTS_EVENTS, GRANTS_PORT } from '@neusym/contract-grants';
import { TOOLS_POINTS } from '@neusym/contract-tools';
import type { KitDefinition } from '@neusym/sdk';
import { ACTION_GATE_KIT } from './constants.js';
import { createActionGateEvents } from './events.js';
import { createActionGateGuards } from './guards.js';
import { createGrantsPort } from './port.js';
import type { ActionGateRuntime } from './types.js';

export { ACTION_GATE_KIT } from './constants.js';

export const actionGateKit: KitDefinition = {
  manifest: ACTION_GATE_KIT,
  contracts: {
    ports: [GRANTS_CONTRACT, GOALS_CONTRACT],
    points: [...DELEGATION_POINTS, ...TOOLS_POINTS],
    events: [...GRANTS_EVENTS, ...GOALS_EVENTS],
  },
  create(handles, config) {
    const standingSealMode = config.standingSealMode as 'off' | 'enforce';

    const rt: ActionGateRuntime = {
      handles,
      standingSealMode,
    };
    const grantsPort = createGrantsPort(rt);

    return {
      ports: {
        [GRANTS_PORT]: grantsPort,
      },
      guards: createActionGateGuards(rt),
      events: createActionGateEvents(rt, grantsPort),
    };
  },
};

export function createActionGateKit(): KitDefinition {
  return actionGateKit;
}

export default actionGateKit;
