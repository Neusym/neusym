import { EXECUTOR_POINTS, type ContextBuildInput } from '@neusym/contract-executor';
import {
  CODE_GOAL_STATUS_TRANSITION_FORBIDDEN,
  EVENT_GOAL_REVISED,
  EVENT_GOAL_STATUS_CHANGED,
  GOALS_CONTRACT,
  CODE_INVALID_GOAL,
  describeInvalidGoalLabels,
  GOALS_EVENTS,
  GOALS_PORT,
  type CreateGoalInput,
  type GoalCriterion,
  type GoalKind,
  type GoalRecord,
  type GoalRevisedPayload,
  type GoalStatus,
  type GoalStatusChangedPayload,
  type GoalsPort,
  type ListGoalsFilter,
  type ReviseGoalInput,
  isAllowedGoalStatusTransition,
} from '@neusym/contract-goals';
import {
  StoreError,
  type ContextItem,
  type KitDefinition,
  type KitManifest,
  type RuntimeContext,
} from '@neusym/sdk';
import kitJson from '../kit.json' with { type: 'json' };

export const GOALS_KIT: KitManifest = kitJson as KitManifest;

const GOALS_COLLECTION = 'goals' as const;
const GOAL_KINDS: ReadonlySet<GoalKind> = new Set(['finite', 'continuous']);
const GOAL_STATUSES: ReadonlySet<GoalStatus> = new Set(['active', 'achieved', 'paused', 'cancelled']);
const MAX_EVIDENCE_FIELD_CHECKS = 16;
const EVIDENCE_FIELD_PATH_RE = /^[A-Za-z0-9_]+(\.[A-Za-z0-9_]+){0,7}$/;

function validateCriteria(criteria: readonly GoalCriterion[] | undefined): void {
  if (!criteria) return;
  const seen = new Set<string>();
  for (const c of criteria) {
    if (typeof c.id !== 'string' || c.id.trim().length === 0 || seen.has(c.id)) {
      throw new Error(`Goal acceptanceCriteria must have unique non-empty ids (invalid: "${String(c.id)}").`);
    }
    seen.add(c.id);
    if (c.minEvidenceCount !== undefined && (!Number.isInteger(c.minEvidenceCount) || c.minEvidenceCount < 0)) {
      throw new Error(`Goal criterion "${c.id}" minEvidenceCount must be a non-negative integer.`);
    }
    if (c.requiredEvidenceFields !== undefined) {
      if (!Array.isArray(c.requiredEvidenceFields)) {
        throw new Error(`Goal criterion "${c.id}" requiredEvidenceFields must be an array.`);
      }
      if (c.requiredEvidenceFields.length > MAX_EVIDENCE_FIELD_CHECKS) {
        throw new Error(
          `Goal criterion "${c.id}" requiredEvidenceFields cannot exceed ${MAX_EVIDENCE_FIELD_CHECKS} checks.`
        );
      }
      for (const check of c.requiredEvidenceFields) {
        if (check === null || typeof check !== 'object' || Array.isArray(check)) {
          throw new Error(`Goal criterion "${c.id}" requiredEvidenceFields entries must be objects.`);
        }
        if (typeof check.path !== 'string' || !EVIDENCE_FIELD_PATH_RE.test(check.path)) {
          throw new Error(
            `Goal criterion "${c.id}" has invalid evidence field path "${String(check.path)}" (must match ${EVIDENCE_FIELD_PATH_RE}).`
          );
        }
        const eq = check.equals;
        const validPrimitive =
          typeof eq === 'string' || typeof eq === 'boolean' || (typeof eq === 'number' && Number.isFinite(eq));
        if (!validPrimitive) {
          throw new Error(
            `Goal criterion "${c.id}" check "${check.path}" equals must be a string, boolean, or finite number.`
          );
        }
      }
    }
    if (c.evidenceGoalRevisionPath !== undefined) {
      if (typeof c.evidenceGoalRevisionPath !== 'string' || !EVIDENCE_FIELD_PATH_RE.test(c.evidenceGoalRevisionPath)) {
        throw new Error(
          `Goal criterion "${c.id}" has invalid evidenceGoalRevisionPath "${String(c.evidenceGoalRevisionPath)}" (must match ${EVIDENCE_FIELD_PATH_RE}).`
        );
      }
    }
    if (c.requiredToolObservations !== undefined) {
      if (!Array.isArray(c.requiredToolObservations) || c.requiredToolObservations.length > MAX_EVIDENCE_FIELD_CHECKS) {
        throw new Error(
          `Goal criterion "${c.id}" requiredToolObservations must be an array of at most ${MAX_EVIDENCE_FIELD_CHECKS} entries.`
        );
      }
      for (const req of c.requiredToolObservations) {
        if (req === null || typeof req !== 'object' || Array.isArray(req)) {
          throw new Error(`Goal criterion "${c.id}" requiredToolObservations entries must be objects.`);
        }
        if (typeof req.toolName !== 'string' || req.toolName.trim().length === 0) {
          throw new Error(`Goal criterion "${c.id}" requiredToolObservations toolName must be a non-empty string.`);
        }
        if (req.minCount !== undefined && (!Number.isInteger(req.minCount) || req.minCount < 1)) {
          throw new Error(`Goal criterion "${c.id}" requiredToolObservations minCount must be a positive integer.`);
        }
        if (req.trustedOnly !== undefined && typeof req.trustedOnly !== 'boolean') {
          throw new Error(`Goal criterion "${c.id}" requiredToolObservations trustedOnly must be a boolean.`);
        }
        if (req.afterLastMutatingTool !== undefined && typeof req.afterLastMutatingTool !== 'boolean') {
          throw new Error(`Goal criterion "${c.id}" requiredToolObservations afterLastMutatingTool must be a boolean.`);
        }
        if (
          req.mutatingToolNames !== undefined &&
          (!Array.isArray(req.mutatingToolNames) ||
            req.mutatingToolNames.some((n: unknown) => typeof n !== 'string' || n.trim().length === 0))
        ) {
          throw new Error(
            `Goal criterion "${c.id}" requiredToolObservations mutatingToolNames must be an array of non-empty strings.`
          );
        }
      }
    }
  }
}

function cloneCriterion(c: GoalCriterion): GoalCriterion {
  return {
    id: c.id,
    description: c.description,
    ...(c.requiredEvidenceKinds !== undefined ? { requiredEvidenceKinds: [...c.requiredEvidenceKinds] } : {}),
    ...(c.minEvidenceCount !== undefined ? { minEvidenceCount: c.minEvidenceCount } : {}),
    ...(c.requiredEvidenceFields !== undefined
      ? { requiredEvidenceFields: c.requiredEvidenceFields.map((f) => ({ path: f.path, equals: f.equals })) }
      : {}),
    ...(c.evidenceGoalRevisionPath !== undefined ? { evidenceGoalRevisionPath: c.evidenceGoalRevisionPath } : {}),
    ...(c.requiredToolObservations !== undefined
      ? {
          requiredToolObservations: c.requiredToolObservations.map((r) => ({
            toolName: r.toolName,
            ...(r.minCount !== undefined ? { minCount: r.minCount } : {}),
            ...(r.trustedOnly !== undefined ? { trustedOnly: r.trustedOnly } : {}),
            ...(r.afterLastMutatingTool !== undefined ? { afterLastMutatingTool: r.afterLastMutatingTool } : {}),
            ...(r.mutatingToolNames !== undefined ? { mutatingToolNames: [...r.mutatingToolNames] } : {}),
          })),
        }
      : {}),
  };
}

function isCasConflict(err: unknown): boolean {
  return err instanceof StoreError && err.code === 'CAS_CONFLICT';
}

export const goalsKit: KitDefinition = {
  manifest: GOALS_KIT,
  contracts: {
    ports: [GOALS_CONTRACT],
    points: [...EXECUTOR_POINTS],
    events: [...GOALS_EVENTS],
  },
  create(handles) {
    const goalsPort: GoalsPort = {
      async createGoal(ctx: RuntimeContext, input: CreateGoalInput): Promise<GoalRecord> {
        if (input.labels !== undefined) {
          const invalid = describeInvalidGoalLabels(input.labels);
          if (invalid !== undefined) throw Object.assign(new Error(`Goal ${invalid}`), { code: CODE_INVALID_GOAL });
        }
        const title = input.title.trim();
        if (title.length === 0) {
          throw new Error('Goal title must be a non-empty string.');
        }
        const kind: GoalKind = input.kind ?? 'finite';
        if (!GOAL_KINDS.has(kind)) {
          throw new Error(`Invalid goal kind "${String(kind)}".`);
        }
        validateCriteria(input.acceptanceCriteria);

        const store = handles.storeFor(ctx);
        const id = input.id?.trim() || handles.ids.next('goal');
        const now = ctx.nowIso();
        const record: GoalRecord = {
          id,
          tenantId: ctx.tenantId,
          title,
          ...(input.description !== undefined ? { description: input.description } : {}),
          kind,
          status: 'active',
          revision: 1,
          scope: input.scope ? { ...input.scope } : {},
          acceptanceCriteria: input.acceptanceCriteria ? input.acceptanceCriteria.map(cloneCriterion) : [],
          requireEvidence: input.requireEvidence ?? true,
          ...(input.labels !== undefined && Object.keys(input.labels).length > 0
            ? { labels: Object.fromEntries(Object.entries(input.labels).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) }
            : {}),
          createdAt: now,
          updatedAt: now,
        };

        await store.commit({
          writes: [
            {
              kind: 'put',
              collection: GOALS_COLLECTION,
              id,
              data: record as unknown as Record<string, unknown>,
              expectedVersion: 0,
            },
          ],
        });
        return record;
      },

      async getGoal(ctx: RuntimeContext, goalId: string): Promise<GoalRecord | undefined> {
        const doc = await handles.storeFor(ctx).get<GoalRecord>(GOALS_COLLECTION, goalId);
        return doc?.data;
      },

      async listGoals(ctx: RuntimeContext, filter?: ListGoalsFilter): Promise<readonly GoalRecord[]> {
        if (filter?.limit !== undefined && (!Number.isInteger(filter.limit) || filter.limit < 1)) {
          throw new Error(`listGoals limit must be a positive integer, got ${String(filter.limit)}.`);
        }
        const wanted = filter?.labels !== undefined ? Object.entries(filter.labels) : [];
        if (wanted.length > 0) {
          // Labels are not indexed: read without the limit, keep the matches, then take the limit.
          const { labels: _l, limit, ...rest } = filter!;
          const matching = (await goalsPort.listGoals(ctx, rest)).filter((g) => wanted.every(([k, v]) => g.labels?.[k] === v));
          const newestFirst = [...matching].sort((a, b) => (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
          return limit !== undefined ? newestFirst.slice(0, limit) : matching;
        }
        const store = handles.storeFor(ctx);
        const docs =
          filter?.status !== undefined
            ? await store.query<GoalRecord>(GOALS_COLLECTION, {
                index: 'by_status',
                values: [filter.status],
                ...(filter.limit !== undefined ? { order: 'desc' as const, limit: filter.limit } : {}),
              })
            : await store.query<GoalRecord>(GOALS_COLLECTION, {
                index: 'by_tenant',
                values: [ctx.tenantId],
                ...(filter?.limit !== undefined ? { order: 'desc' as const, limit: filter.limit } : {}),
              });
        return docs.map((d) => d.data);
      },

      async reviseGoal(ctx: RuntimeContext, goalId: string, patch: ReviseGoalInput): Promise<GoalRecord> {
        validateCriteria(patch.acceptanceCriteria);
        const store = handles.storeFor(ctx);
        for (let attempt = 0; attempt < 5; attempt++) {
          const existing = await store.get<GoalRecord>(GOALS_COLLECTION, goalId);
          if (!existing) {
            throw new Error(`Goal "${goalId}" was not found.`);
          }
          if (existing.data.status === 'cancelled') {
            throw new Error(`Goal "${goalId}" is cancelled and cannot be revised.`);
          }
          if (patch.expectedRevision !== undefined && existing.data.revision !== patch.expectedRevision) {
            throw new Error(
              `Goal "${goalId}" revision conflict: expected revision ${patch.expectedRevision}, actual ${existing.data.revision}.`
            );
          }
          const nextTitle = patch.title !== undefined ? patch.title.trim() : existing.data.title;
          if (nextTitle.length === 0) {
            throw new Error('Goal title must be a non-empty string.');
          }
          const previousRevision = existing.data.revision;
          const nextRevision = previousRevision + 1;
          const updated: GoalRecord = {
            ...existing.data,
            title: nextTitle,
            ...(patch.description !== undefined ? { description: patch.description } : {}),
            scope: patch.scope !== undefined ? { ...patch.scope } : existing.data.scope,
            acceptanceCriteria:
              patch.acceptanceCriteria !== undefined
                ? patch.acceptanceCriteria.map(cloneCriterion)
                : existing.data.acceptanceCriteria,
            requireEvidence:
              patch.requireEvidence !== undefined ? patch.requireEvidence : existing.data.requireEvidence,
            revision: nextRevision,
            updatedAt: ctx.nowIso(),
          };
          const payload: GoalRevisedPayload = {
            goalId,
            revision: nextRevision,
            previousRevision,
          };
          try {
            await store.commit({
              writes: [
                {
                  kind: 'put',
                  collection: GOALS_COLLECTION,
                  id: goalId,
                  data: updated as unknown as Record<string, unknown>,
                  expectedVersion: existing.version,
                },
              ],
              events: [
                {
                  type: EVENT_GOAL_REVISED,
                  source: GOALS_KIT.id,
                  traceId: ctx.traceId,
                  payload,
                },
              ],
            });
            return updated;
          } catch (err) {
            if (isCasConflict(err) && patch.expectedRevision === undefined) continue;
            throw err;
          }
        }
        throw new Error(`Goal "${goalId}" could not be revised after repeated concurrent updates.`);
      },

      async setGoalStatus(ctx: RuntimeContext, goalId: string, status: GoalStatus): Promise<GoalRecord> {
        if (!GOAL_STATUSES.has(status)) {
          throw new Error(`Invalid goal status "${String(status)}".`);
        }
        const store = handles.storeFor(ctx);
        for (let attempt = 0; attempt < 5; attempt++) {
          const existing = await store.get<GoalRecord>(GOALS_COLLECTION, goalId);
          if (!existing) {
            throw new Error(`Goal "${goalId}" was not found.`);
          }
          if (existing.data.status === status) return existing.data;
          if (!isAllowedGoalStatusTransition(existing.data.status, status)) {
            throw Object.assign(
              new Error(`Goal "${goalId}" is ${existing.data.status} and cannot be moved to "${status}".`),
              { code: CODE_GOAL_STATUS_TRANSITION_FORBIDDEN }
            );
          }
          const updated: GoalRecord = {
            ...existing.data,
            status,
            updatedAt: ctx.nowIso(),
          };
          const payload: GoalStatusChangedPayload = {
            goalId,
            status,
            previousStatus: existing.data.status,
            revision: existing.data.revision,
          };
          try {
            // The event commits with the change, so kits that react (the planner resumes or cancels
            // the goal's plans) see every change exactly once.
            await store.commit({
              writes: [
                {
                  kind: 'put',
                  collection: GOALS_COLLECTION,
                  id: goalId,
                  data: updated as unknown as Record<string, unknown>,
                  expectedVersion: existing.version,
                },
              ],
              events: [{ type: EVENT_GOAL_STATUS_CHANGED, source: GOALS_KIT.id, traceId: ctx.traceId, payload }],
            });
            return updated;
          } catch (err) {
            if (isCasConflict(err)) continue;
            throw err;
          }
        }
        throw new Error(`Goal "${goalId}" status update failed after repeated concurrent updates.`);
      },
    };

    return {
      ports: {
        [GOALS_PORT]: goalsPort,
      },
      collectors: {
        'goal-summary': async (ctx: RuntimeContext, input: ContextBuildInput): Promise<readonly ContextItem[]> => {
          if (!input?.goalId) return [];
          const goal = await goalsPort.getGoal(ctx, input.goalId);
          if (!goal) return [];
          return [
            {
              id: `goal:${goal.id}:r${goal.revision}`,
              source: 'system',
              tenantId: ctx.tenantId,
              kind: 'goal_summary',
              content: {
                goalId: goal.id,
                title: goal.title,
                ...(goal.description !== undefined ? { description: goal.description } : {}),
                kind: goal.kind,
                status: goal.status,
                revision: goal.revision,
                scope: goal.scope,
                acceptanceCriteria: goal.acceptanceCriteria,
                requireEvidence: goal.requireEvidence,
              },
              tainted: false,
            },
          ];
        },
      },
    };
  },
};

export function createGoalsKit(): KitDefinition {
  return goalsKit;
}

export default goalsKit;
