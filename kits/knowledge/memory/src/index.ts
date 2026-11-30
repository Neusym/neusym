import { EXECUTOR_POINTS } from '@neusym/contract-executor';
import { SEARCH_INDEX_CONTRACT } from '@neusym/contract-search-index';
import { LINEAGE_EVENTS } from '@neusym/contract-lineage';
import { MEMORY_CONTRACT, MEMORY_EVENTS, MEMORY_POINTS, MEMORY_PORT } from '@neusym/contract-memory';
import { SCOPES_CONTRACT, SCOPES_EVENTS } from '@neusym/contract-scopes';
import type { KitDefinition } from '@neusym/sdk';
import { createMemoryCollectors } from './collectors.js';
import { MEMORY_KIT } from './constants.js';
import { createMemoryEvents } from './events.js';
import { createMemoryPort } from './port.js';
import type { MemoryRuntime } from './types.js';

export { MEMORY_KIT } from './constants.js';

export const memoryKit: KitDefinition = {
  manifest: MEMORY_KIT,
  contracts: {
    ports: [MEMORY_CONTRACT, SCOPES_CONTRACT, SEARCH_INDEX_CONTRACT],
    points: [...EXECUTOR_POINTS, ...MEMORY_POINTS],
    events: [...MEMORY_EVENTS, ...SCOPES_EVENTS, ...LINEAGE_EVENTS],
  },
  create(handles, config) {
    const defaultClaimStatus = config.defaultClaimStatus as 'candidate' | 'verified';
    const maxContextClaims = config.maxContextClaims as number;
    const minRelevanceScore = config.minRelevanceScore as number;
    const includeCandidateClaimsInContext = config.includeCandidateClaimsInContext as boolean;
    const decayHalfLifeDays = Math.max(0, (config.decayHalfLifeDays as number | undefined) ?? 0);
    const minDecayConfidence = Math.min(1, Math.max(0, (config.minDecayConfidence as number | undefined) ?? 0.25));

    const rt: MemoryRuntime = {
      handles,
      defaultClaimStatus,
      maxContextClaims,
      minRelevanceScore,
      includeCandidateClaimsInContext,
      decayHalfLifeDays,
      minDecayConfidence,
      sweepIntervalMs: Math.max(0, (config.sweepIntervalMs as number | undefined) ?? 3_600_000),
      lastSweepMsByTenant: new Map<string, number>(),
    };
    const port = createMemoryPort(rt);

    return {
      ports: {
        [MEMORY_PORT]: port,
      },
      collectors: createMemoryCollectors(rt),
      events: createMemoryEvents(rt),
    };
  },
};

export function createMemoryKit(): KitDefinition {
  return memoryKit;
}

export default memoryKit;
