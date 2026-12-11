import { APPROVALS_CONTRACT } from '@neusym/contract-approvals';
import { ARTIFACTS_CONTRACT } from '@neusym/contract-artifacts';
import { DIGITAL_TWIN_CONTRACT } from '@neusym/contract-digital-twin';
import {
  REVERSIBILITY_CONTRACT,
  REVERSIBILITY_EVENTS,
  REVERSIBILITY_PORT,
  type ReversibilityPolicyRecord,
  type UpsertReversibilityPolicyInput,
} from '@neusym/contract-reversibility';
import { REVIEW_CONTRACT } from '@neusym/contract-review';
import { TASKS_CONTRACT, TASKS_POINTS } from '@neusym/contract-tasks';
import { TOOLS_CONTRACT, TOOLS_POINTS } from '@neusym/contract-tools';
import type { KitDefinition } from '@neusym/sdk';
import { REVERSIBILITY_GATE_KIT } from './constants.js';
import { createReversibilityGuards } from './guards.js';
import { createReversibilityPort } from './port.js';
import { validatePolicyInput } from './rules.js';
import { registerReversibilityTools } from './tools.js';
import type { ReversibilityGateRuntime } from './types.js';

export { REVERSIBILITY_GATE_KIT } from './constants.js';

export const reversibilityGateKit: KitDefinition = {
  manifest: REVERSIBILITY_GATE_KIT,
  contracts: {
    ports: [
      REVERSIBILITY_CONTRACT,
      TOOLS_CONTRACT,
      TASKS_CONTRACT,
      ARTIFACTS_CONTRACT,
      REVIEW_CONTRACT,
      APPROVALS_CONTRACT,
      DIGITAL_TWIN_CONTRACT,
    ],
    points: [...TOOLS_POINTS, ...TASKS_POINTS],
    events: [...REVERSIBILITY_EVENTS],
  },
  create(handles, config) {
    const enforceOnTaskComplete = config.enforceOnTaskComplete === true;
    const staticPolicies: ReversibilityPolicyRecord[] = (
      (config.staticPolicies as readonly UpsertReversibilityPolicyInput[] | undefined) ?? []
    ).map((raw) => {
      const validated = validatePolicyInput(raw);
      return {
        id: `static:${validated.name}`,
        name: validated.name,
        tenantId: '__static__',
        active: validated.active !== false,
        ...(validated.defaultTierByEffect !== undefined ? { defaultTierByEffect: validated.defaultTierByEffect } : {}),
        rules: validated.rules,
        ...(validated.labelTierMap !== undefined ? { labelTierMap: validated.labelTierMap } : {}),
        ...(validated.unknownLabelTier !== undefined ? { unknownLabelTier: validated.unknownLabelTier } : {}),
        ...(validated.requireTrustedEvidenceTiers !== undefined
          ? { requireTrustedEvidenceTiers: validated.requireTrustedEvidenceTiers }
          : {}),
        ...(validated.requiredTraceToolsForCleanup !== undefined
          ? { requiredTraceToolsForCleanup: validated.requiredTraceToolsForCleanup }
          : {}),
        ...(validated.evidenceScope !== undefined ? { evidenceScope: validated.evidenceScope } : {}),
        ...(validated.evidenceTools !== undefined ? { evidenceTools: validated.evidenceTools } : {}),
        ...(validated.appliesToTools !== undefined ? { appliesToTools: validated.appliesToTools } : {}),
        createdAt: '1970-01-01T00:00:00.000Z',
        updatedAt: '1970-01-01T00:00:00.000Z',
      };
    });

    const rt: ReversibilityGateRuntime = {
      handles,
      enforceOnTaskComplete,
      staticPolicies,
      requireReviewOnCleanupWhenUnbound: config.requireReviewOnCleanupWhenUnbound !== false,
    };
    const reversibilityPort = createReversibilityPort(rt);

    return {
      ports: {
        [REVERSIBILITY_PORT]: reversibilityPort,
      },
      guards: createReversibilityGuards(rt),
      start() {
        registerReversibilityTools(rt, reversibilityPort);
      },
    };
  },
};

export function createReversibilityGateKit(): KitDefinition {
  return reversibilityGateKit;
}

export default reversibilityGateKit;
