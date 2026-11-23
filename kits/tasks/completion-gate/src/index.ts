import {
  ARTIFACTS_CONTRACT,
  ARTIFACTS_PORT,
  type ArtifactRecord,
  type ArtifactsPort,
} from '@nsym/contract-artifacts';
import { GOALS_CONTRACT, GOALS_PORT, type GoalRecord, type GoalsPort } from '@nsym/contract-goals';
import { OPERATIONS_CONTRACT, OPERATIONS_PORT, type OperationsPort } from '@nsym/contract-operations';
import { COMPLETION_NEEDS_RECONCILIATION, TASKS_POINTS, type TaskCompleteInput } from '@nsym/contract-tasks';
import type { KitDefinition, KitManifest } from '@nsym/sdk';
import kitJson from '../kit.json' with { type: 'json' };

export const COMPLETION_GATE_KIT: KitManifest = kitJson as KitManifest;

export const completionGateKit: KitDefinition = {
  manifest: COMPLETION_GATE_KIT,
  contracts: {
    ports: [GOALS_CONTRACT, ARTIFACTS_CONTRACT, OPERATIONS_CONTRACT],
    points: [...TASKS_POINTS],
  },
  create(handles, config) {
    const requireEvidenceArtifacts = config.requireEvidenceArtifacts as boolean;

    return {
      guards: {
        'evidence-check': async ({ ctx }, input: TaskCompleteInput) => {
          const goals = handles.requirePort<GoalsPort>(GOALS_PORT);
          const artifacts = handles.getPort<ArtifactsPort>(ARTIFACTS_PORT);
          const operations = handles.getPort<OperationsPort>(OPERATIONS_PORT);

          // 0. Defense-in-depth: never allow completing a task that has unresolved external operations
          if (operations) {
            const taskOps = await operations.listOperations(ctx, { taskId: input.taskId });
            const unresolved = taskOps.find((op) => op.status === 'UNKNOWN' || op.status === 'PREPARED');
            if (unresolved) {
              return {
                decision: 'deny',
                code: COMPLETION_NEEDS_RECONCILIATION,
                reason: `Task "${input.taskId}" cannot complete while operation "${unresolved.opKey}" is "${unresolved.status}".`,
              };
            }
          }

          // 1. Validate goal existence and active status when task is bound to a goal
          let goal: GoalRecord | undefined;
          if (input.goalId !== undefined) {
            goal = await goals.getGoal(ctx, input.goalId);
            if (!goal) {
              return {
                decision: 'deny',
                code: 'GOAL_NOT_FOUND',
                reason: `Task "${input.taskId}" references unknown goal "${input.goalId}".`,
              };
            }
            if (goal.status !== 'active') {
              return {
                decision: 'deny',
                code: 'GOAL_NOT_ACTIVE',
                reason: `Goal "${goal.id}" is "${goal.status}", so task "${input.taskId}" cannot complete against it.`,
              };
            }
          }

          // 2. Collect persisted artifacts for this task when artifacts@1 is bound
          const taskArtifacts: readonly ArtifactRecord[] = artifacts
            ? await artifacts.listArtifacts(ctx, { taskId: input.taskId })
            : [];
          const evidenceArtifacts = taskArtifacts.filter((a) => a.kind === 'evidence');
          // review #50: distinct observations, so citing one id three times is one piece of evidence.
          const citedObservations = new Set(input.evidenceIds).size;

          // 3. Enforce computed evidence unless goal explicitly opts out
          const mustProveEvidence = goal ? goal.requireEvidence !== false : true;
          if (mustProveEvidence) {
            if (requireEvidenceArtifacts && artifacts !== undefined) {
              if (evidenceArtifacts.length === 0) {
                return {
                  decision: 'deny',
                  code: 'MISSING_COMPUTED_EVIDENCE',
                  reason: `Task "${input.taskId}" cannot close without a persisted evidence artifact.`,
                };
              }
            } else if (citedObservations === 0 && evidenceArtifacts.length === 0) {
              return {
                decision: 'deny',
                code: 'MISSING_COMPUTED_EVIDENCE',
                reason: `Task "${input.taskId}" cannot close without computed evidence (verified tool observations or evidence artifacts).`,
              };
            }
          }

          // 4. Enforce goal acceptance criteria (minimum evidence counts & required artifact kinds)
          if (goal && goal.acceptanceCriteria.length > 0) {
            const availableEvidenceCount =
              requireEvidenceArtifacts && artifacts !== undefined
                ? evidenceArtifacts.length
                : Math.max(citedObservations, evidenceArtifacts.length);
            const presentKinds = new Set<string>(taskArtifacts.map((a) => a.kind));

            for (const criterion of goal.acceptanceCriteria) {
              if (
                criterion.minEvidenceCount !== undefined &&
                availableEvidenceCount < criterion.minEvidenceCount
              ) {
                return {
                  decision: 'deny',
                  code: 'GOAL_CRITERIA_UNMET',
                  reason: `Goal "${goal.id}" criterion "${criterion.id}" requires at least ${criterion.minEvidenceCount} evidence item(s); found ${availableEvidenceCount}.`,
                };
              }
              if (criterion.requiredEvidenceKinds && criterion.requiredEvidenceKinds.length > 0) {
                const missingKinds = criterion.requiredEvidenceKinds.filter((k) => !presentKinds.has(k));
                if (missingKinds.length > 0) {
                  return {
                    decision: 'deny',
                    code: 'GOAL_CRITERIA_UNMET',
                    reason: `Goal "${goal.id}" criterion "${criterion.id}" requires artifact kind(s): ${missingKinds.join(', ')}.`,
                  };
                }
              }
            }
          }

          // Explicit allow as authority for `task.complete`
          return { decision: 'allow' };
        },
      },
    };
  },
};

export function createCompletionGateKit(): KitDefinition {
  return completionGateKit;
}

export default completionGateKit;
