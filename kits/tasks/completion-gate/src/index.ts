import {
  ARTIFACTS_CONTRACT,
  ARTIFACTS_PORT,
  type ArtifactRecord,
  type ArtifactsPort,
} from '@nsym/contract-artifacts';
import { GOALS_CONTRACT, GOALS_PORT, type GoalRecord, type GoalsPort } from '@nsym/contract-goals';
import { OPERATIONS_CONTRACT, OPERATIONS_PORT, type OperationsPort } from '@nsym/contract-operations';
import { COMPLETION_NEEDS_RECONCILIATION, TASKS_POINTS, type TaskCompleteInput } from '@nsym/contract-tasks';
import { compareText, type KitDefinition, type KitManifest } from '@nsym/sdk';
import kitJson from '../kit.json' with { type: 'json' };

export const COMPLETION_GATE_KIT: KitManifest = kitJson as KitManifest;

/** Maximum trusted JSON evidence artifact size (bytes) inspected for structured criteria checks. */
const MAX_EVIDENCE_JSON_BYTES = 262_144;
/** Maximum newest trusted JSON evidence artifacts inspected per task completion. */
const MAX_EVIDENCE_CANDIDATES = 20;

function isJsonContentType(contentType: string): boolean {
  const mime = contentType.split(';', 1)[0]!.trim().toLowerCase();
  return mime === 'application/json' || mime.endsWith('+json');
}

/** Walks a dotted path across own properties only (never prototype properties). */
function readOwnDottedPath(root: unknown, dottedPath: string): { readonly found: boolean; readonly value: unknown } {
  let cur: unknown = root;
  for (const segment of dottedPath.split('.')) {
    if (cur === null || typeof cur !== 'object' || Array.isArray(cur)) {
      return { found: false, value: undefined };
    }
    if (!Object.hasOwn(cur, segment)) {
      return { found: false, value: undefined };
    }
    cur = (cur as Record<string, unknown>)[segment];
  }
  return { found: true, value: cur };
}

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

            // Lazily load trusted JSON evidence artifacts only when at least one criterion checks fields/revision.
            let parsedTrustedEvidence: unknown[] | undefined;
            const loadTrustedEvidenceDocs = async (): Promise<readonly unknown[]> => {
              if (parsedTrustedEvidence !== undefined) return parsedTrustedEvidence;
              parsedTrustedEvidence = [];
              if (!artifacts) return parsedTrustedEvidence;
              const candidates = evidenceArtifacts
                .filter(
                  (a) =>
                    a.trusted === true &&
                    isJsonContentType(a.contentType) &&
                    a.sizeBytes <= MAX_EVIDENCE_JSON_BYTES
                )
                .sort(
                  (a, b) =>
                    compareText(b.createdAt, a.createdAt) || b.version - a.version || compareText(b.id, a.id)
                )
                .slice(0, MAX_EVIDENCE_CANDIDATES);
              for (const candidate of candidates) {
                const loaded = await artifacts.getArtifactContent(ctx, candidate.id);
                if (!loaded) continue;
                const rawText =
                  loaded.text !== undefined
                    ? loaded.text
                    : new TextDecoder('utf-8', { fatal: false }).decode(loaded.content);
                try {
                  parsedTrustedEvidence.push(JSON.parse(rawText));
                } catch {
                  // Malformed JSON cannot satisfy a structured evidence criterion.
                }
              }
              return parsedTrustedEvidence;
            };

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
              const fieldChecks = criterion.requiredEvidenceFields;
              const revPath = criterion.evidenceGoalRevisionPath;
              if ((fieldChecks && fieldChecks.length > 0) || revPath !== undefined) {
                // Structural check on platform-vouched (`trusted: true`) JSON evidence; cryptographic
                // signature verification over external claims is left to the product layer.
                const docs = await loadTrustedEvidenceDocs();
                const satisfied = docs.some((doc) => {
                  if (fieldChecks) {
                    for (const check of fieldChecks) {
                      const res = readOwnDottedPath(doc, check.path);
                      if (!res.found || res.value !== check.equals) return false;
                    }
                  }
                  if (revPath !== undefined) {
                    const rev = readOwnDottedPath(doc, revPath);
                    if (!rev.found || rev.value !== goal.revision) return false;
                  }
                  return true;
                });
                if (!satisfied) {
                  return {
                    decision: 'deny',
                    code: 'GOAL_CRITERIA_UNMET',
                    reason: `Goal "${goal.id}" criterion "${criterion.id}" was not satisfied by any trusted JSON evidence artifact.`,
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
