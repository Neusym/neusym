import {
  CODE_INVALID_CONSTRAINT_SET,
  CONSTRAINTS_CONTRACT,
  CONSTRAINTS_EVENTS,
  CONSTRAINTS_PORT,
  type ConstraintSetVersionRecord,
  type RegisterConstraintSetInput,
} from '@neusym/contract-constraints';
import { EXECUTOR_POINTS } from '@neusym/contract-executor';
import { RELEASES_CONTRACT } from '@neusym/contract-releases';
import { TASKS_CONTRACT } from '@neusym/contract-tasks';
import { stableHash, type KitDefinition } from '@neusym/sdk';
import { createConstraintsCollectors } from './collectors.js';
import { CONSTRAINTS_KIT, NAME_RE } from './constants.js';
import { codedError } from './helpers.js';
import { createConstraintsPort } from './port.js';
import type { ConstraintsRuntime } from './types.js';
import { validateEntries } from './validation.js';

export { CONSTRAINTS_KIT } from './constants.js';

export const constraintsKit: KitDefinition = {
  manifest: CONSTRAINTS_KIT,
  contracts: {
    ports: [CONSTRAINTS_CONTRACT, RELEASES_CONTRACT, TASKS_CONTRACT],
    points: [...EXECUTOR_POINTS],
    events: [...CONSTRAINTS_EVENTS],
  },
  create(handles, config) {
    const staticSets: ConstraintSetVersionRecord[] = (
      (config.staticSets as readonly RegisterConstraintSetInput[] | undefined) ?? []
    ).map((raw) => {
      const name = typeof raw.name === 'string' ? raw.name.trim() : '';
      if (!NAME_RE.test(name)) {
        throw codedError(CODE_INVALID_CONSTRAINT_SET, `Static constraint set name "${name}" must match ${NAME_RE}.`);
      }
      const entries = validateEntries(raw.entries);
      const domain = typeof raw.domain === 'string' && raw.domain.trim().length > 0 ? raw.domain.trim() : undefined;
      return {
        id: `${name}@v0`,
        name,
        version: 0,
        ...(domain !== undefined ? { domain } : {}),
        entries,
        specHash: stableHash({ name, domain, entries }),
        createdAt: '1970-01-01T00:00:00.000Z',
      };
    });

    const shadowOverrides = new Map<string, string>();

    const rt: ConstraintsRuntime = {
      handles,
      staticSets,
      shadowOverrides,
    };
    const port = createConstraintsPort(rt);

    return {
      ports: {
        [CONSTRAINTS_PORT]: port,
      },
      collectors: createConstraintsCollectors(rt),
    };
  },
};

export function createConstraintsKit(): KitDefinition {
  return constraintsKit;
}

export default constraintsKit;
