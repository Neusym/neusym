import { MEMORY_POINTS, type MemoryAdmitInput } from '@neusym/contract-memory';
import { TASKS_POINTS, type TaskCompleteInput } from '@neusym/contract-tasks';
import { TOOLS_POINTS, type ActionAuthorizeInput } from '@neusym/contract-tools';
import type { KitDefinition, KitManifest } from '@neusym/sdk';
import kitJson from '../kit.json' with { type: 'json' };

export const VALIDATORS_KIT: KitManifest = kitJson as KitManifest;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasNonFiniteNumber(value: unknown, seen = new Set<unknown>()): boolean {
  if (typeof value === 'number') return !Number.isFinite(value);
  if (value === null || typeof value !== 'object') return false;
  if (seen.has(value)) return false;
  seen.add(value);
  if (Array.isArray(value)) {
    return value.some((item) => hasNonFiniteNumber(item, seen));
  }
  return Object.values(value as Record<string, unknown>).some((v) => hasNonFiniteNumber(v, seen));
}

export const validatorsKit: KitDefinition = {
  manifest: VALIDATORS_KIT,
  contracts: {
    points: [...MEMORY_POINTS, ...TASKS_POINTS, ...TOOLS_POINTS],
  },
  create() {
    return {
      guards: {
        'invariant-validators': (_evalCtx, proposal: ActionAuthorizeInput) => {
          if (!isPlainObject(proposal.args)) {
            return {
              decision: 'deny',
              code: 'VALIDATOR_INVALID_ARGS',
              reason: `Action "${proposal.toolName}" arguments must be a plain JSON object.`,
            };
          }
          if (hasNonFiniteNumber(proposal.args)) {
            return {
              decision: 'deny',
              code: 'VALIDATOR_NON_FINITE_ARGS',
              reason: `Action "${proposal.toolName}" arguments must not contain NaN or Infinity.`,
            };
          }
          if (
            proposal.goalRevision !== undefined &&
            (!Number.isInteger(proposal.goalRevision) || proposal.goalRevision < 1)
          ) {
            return {
              decision: 'deny',
              code: 'VALIDATOR_INVALID_GOAL_REVISION',
              reason: `Action "${proposal.toolName}" goalRevision must be a positive integer.`,
            };
          }
          if (proposal.opKey !== undefined && (typeof proposal.opKey !== 'string' || proposal.opKey.trim().length === 0)) {
            return {
              decision: 'deny',
              code: 'VALIDATOR_INVALID_OP_KEY',
              reason: `Action "${proposal.toolName}" opKey must be a non-empty string when provided.`,
            };
          }
          return { decision: 'abstain' };
        },

        'completion-validators': (_evalCtx, input: TaskCompleteInput) => {
          if (typeof input?.taskId !== 'string' || input.taskId.trim().length === 0) {
            return {
              decision: 'deny',
              code: 'VALIDATOR_MISSING_TASK_ID',
              reason: 'Task completion must specify a non-empty taskId.',
            };
          }
          const hasText = typeof input.output === 'string' && input.output.trim().length > 0;
          const hasStructured = input.structuredOutput !== undefined;
          if (!hasText && !hasStructured) {
            return {
              decision: 'deny',
              code: 'VALIDATOR_EMPTY_COMPLETION',
              reason: `Task "${input.taskId}" cannot complete without non-empty text or structured output.`,
            };
          }
          if (hasStructured && hasNonFiniteNumber(input.structuredOutput)) {
            return {
              decision: 'deny',
              code: 'VALIDATOR_NON_FINITE_OUTPUT',
              reason: `Task "${input.taskId}" structuredOutput must not contain NaN or Infinity.`,
            };
          }
          if (!Array.isArray(input.evidenceIds)) {
            return {
              decision: 'deny',
              code: 'VALIDATOR_INVALID_EVIDENCE_IDS',
              reason: `Task "${input.taskId}" evidenceIds must be an array of non-empty strings.`,
            };
          }
          const seen = new Set<string>();
          for (const id of input.evidenceIds) {
            if (typeof id !== 'string' || id.trim().length === 0 || seen.has(id)) {
              return {
                decision: 'deny',
                code: 'VALIDATOR_INVALID_EVIDENCE_IDS',
                reason: `Task "${input.taskId}" evidenceIds must contain unique non-empty strings.`,
              };
            }
            seen.add(id);
          }
          return { decision: 'abstain' };
        },

        'memory-validators': (_evalCtx, input: MemoryAdmitInput) => {
          if (
            typeof input?.claimId !== 'string' ||
            input.claimId.trim().length === 0 ||
            typeof input.source !== 'string' ||
            input.source.trim().length === 0 ||
            input.content === undefined ||
            input.content === null ||
            (typeof input.content === 'string' && input.content.trim().length === 0)
          ) {
            return {
              decision: 'deny',
              code: 'VALIDATOR_INVALID_MEMORY_CLAIM',
              reason: 'Memory claim must have a non-empty claimId, source, and content.',
            };
          }
          return { decision: 'abstain' };
        },
      },
    };
  },
};

export function createValidatorsKit(): KitDefinition {
  return validatorsKit;
}

export default validatorsKit;
