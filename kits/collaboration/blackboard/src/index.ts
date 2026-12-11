import { BLACKBOARD_CONTRACT, BLACKBOARD_EVENTS, BLACKBOARD_PORT } from '@neusym/contract-blackboard';
import { EXECUTOR_POINTS } from '@neusym/contract-executor';
import { REDACTOR_CONTRACT } from '@neusym/contract-redactor';
import { TASKS_CONTRACT, TASKS_EVENTS, TASKS_PORT, type TasksPort } from '@neusym/contract-tasks';
import { TOOLS_CONTRACT } from '@neusym/contract-tools';
import type { KitDefinition, KitManifest } from '@neusym/sdk';
import kitManifestJson from '../kit.json' with { type: 'json' };
import {
  DEFAULT_LEASE_TTL_MS,
  DEFAULT_MAX_CAS_RETRIES,
  DEFAULT_MAX_LEASE_TTL_MS,
  MIN_LEASE_TTL_MS,
} from './constants.js';
import { createBlackboardCollectors } from './deadlock-and-sync.js';
import { createBlackboardEvents } from './events.js';
import { createBlackboardPort } from './port.js';
import { registerBlackboardTools } from './tools.js';
import type { BlackboardKitConfig, BlackboardRuntime } from './types.js';

export type { BlackboardKitConfig } from './types.js';

export const blackboardKit: KitDefinition = {
  manifest: kitManifestJson as unknown as KitManifest,
  contracts: {
    ports: [BLACKBOARD_CONTRACT, TASKS_CONTRACT, TOOLS_CONTRACT, REDACTOR_CONTRACT],
    points: [...EXECUTOR_POINTS],
    events: [...BLACKBOARD_EVENTS, ...TASKS_EVENTS],
  },
  create(handles, rawConfig) {
    const config = (rawConfig ?? {}) as BlackboardKitConfig;
    const maxLeaseTtlMs = config.maxLeaseTtlMs ?? DEFAULT_MAX_LEASE_TTL_MS;
    const defaultLeaseTtlMs = Math.min(config.defaultLeaseTtlMs ?? DEFAULT_LEASE_TTL_MS, maxLeaseTtlMs);
    const maxCasRetries = config.maxCasRetries ?? DEFAULT_MAX_CAS_RETRIES;
    const contractToolAuthor = config.contractToolAuthor ?? 'agent';
    if (!Number.isInteger(maxLeaseTtlMs) || maxLeaseTtlMs < MIN_LEASE_TTL_MS) {
      throw new Error(`blackboard.maxLeaseTtlMs must be an integer >= ${MIN_LEASE_TTL_MS}.`);
    }
    if (!Number.isInteger(defaultLeaseTtlMs) || defaultLeaseTtlMs < MIN_LEASE_TTL_MS) {
      throw new Error(`blackboard.defaultLeaseTtlMs must be an integer >= ${MIN_LEASE_TTL_MS}.`);
    }
    if (!Number.isInteger(maxCasRetries) || maxCasRetries < 1) {
      throw new Error('blackboard.maxCasRetries must be an integer >= 1.');
    }

    const tasks = handles.requirePort<TasksPort>(TASKS_PORT);

    const rt: BlackboardRuntime = {
      handles,
      maxLeaseTtlMs,
      defaultLeaseTtlMs,
      maxCasRetries,
      contractToolAuthor,
      tasks,
    };
    const blackboardPort = createBlackboardPort(rt);

    return {
      ports: {
        [BLACKBOARD_PORT]: blackboardPort,
      },
      async start() {
        return registerBlackboardTools(rt, blackboardPort);
      },
      collectors: createBlackboardCollectors(rt),
      events: createBlackboardEvents(rt),
    };
  },
};

export function createBlackboardKit(): KitDefinition {
  return blackboardKit;
}

export default blackboardKit;
