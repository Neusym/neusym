import { ARTIFACTS_CONTRACT, ARTIFACTS_PORT, type ArtifactsPort } from '@nsym/contract-artifacts';
import {
  computeSawHash,
  CONVERGENCE_CONTRACT,
  CONVERGENCE_EVENTS,
  CONVERGENCE_FEEDBACK_CONTEXT_KIND,
  CONVERGENCE_PORT,
  EVENT_CONVERGENCE_STALLED,
  HALT_SAME_SAW_REPEATED,
  type ConvergenceAttemptEntry,
  type ConvergenceLedger,
  type ConvergencePort,
  type ConvergenceStalledPayload,
  type ConvergenceStatus,
  type RecordConvergenceAttemptInput,
} from '@nsym/contract-convergence';
import { EXECUTOR_POINTS, type ContextBuildInput, type HarnessStepInput } from '@nsym/contract-executor';
import { NOTIFIER_CONTRACT, NOTIFIER_PORT, type NotifierKitPort } from '@nsym/contract-notifier';
import { SECRETS_CONTRACT, SECRETS_PORT, type SecretsPort } from '@nsym/contract-secrets';
import {
  EVENT_TASK_CHANGED,
  TASKS_CONTRACT,
  TASKS_EVENTS,
  TASKS_PORT,
  type TaskChangedPayload,
  type TasksPort,
} from '@nsym/contract-tasks';
import {
  EVENT_ACTION_COMPLETED,
  TOOLS_CONTRACT,
  TOOLS_EVENTS,
  type ActionCompletedPayload,
} from '@nsym/contract-tools';
import {
  WORKING_STATE_CONTRACT,
  WORKING_STATE_PORT,
  type WorkingStatePort,
} from '@nsym/contract-working-state';
import {
  compareText,
  StoreError,
  type ContextItem,
  type KitDefinition,
  type KitManifest,
  type RuntimeContext,
} from '@nsym/sdk';
import kitJson from '../kit.json' with { type: 'json' };

export const CONVERGENCE_KIT: KitManifest = kitJson as KitManifest;

const COLLECTION = 'convergence_ledgers' as const;
const MAX_CAS_ATTEMPTS = 6;

function isCasConflict(err: unknown): boolean {
  return err instanceof StoreError && err.code === 'CAS_CONFLICT';
}

export const convergenceKit: KitDefinition = {
  manifest: CONVERGENCE_KIT,
  contracts: {
    ports: [
      CONVERGENCE_CONTRACT,
      TASKS_CONTRACT,
      ARTIFACTS_CONTRACT,
      SECRETS_CONTRACT,
      NOTIFIER_CONTRACT,
      WORKING_STATE_CONTRACT,
      TOOLS_CONTRACT,
    ],
    points: [...EXECUTOR_POINTS],
    events: [...CONVERGENCE_EVENTS, ...TASKS_EVENTS, ...TOOLS_EVENTS],
  },
  create(handles, config) {
    const maxSameSawRepeats = Math.min(20, Math.max(2, (config.maxSameSawRepeats as number | undefined) ?? 2));
    const maxDeadEnds = Math.min(50, Math.max(1, (config.maxDeadEnds as number | undefined) ?? 12));
    const maxSawChars = Math.min(4000, Math.max(64, (config.maxSawChars as number | undefined) ?? 1000));
    const autoTrackTaskFailures = config.autoTrackTaskFailures === true;
    const autoTrackToolFailures = config.autoTrackToolFailures === true;

    const redact = (ctx: RuntimeContext, text: string): string => {
      const secrets = handles.getPort<SecretsPort>(SECRETS_PORT);
      return (secrets ? secrets.redactText(ctx, text) : text).trim();
    };

    const convergencePort: ConvergencePort = {
      async recordAttempt(ctx: RuntimeContext, input: RecordConvergenceAttemptInput): Promise<ConvergenceLedger> {
        const scopeId = typeof input.scopeId === 'string' ? input.scopeId.trim() : '';
        if (scopeId.length === 0) {
          throw new Error('Convergence recordAttempt requires a non-empty scopeId.');
        }
        const stageReached = typeof input.stageReached === 'string' ? input.stageReached.trim() : '';
        if (stageReached.length === 0) {
          throw new Error('Convergence recordAttempt requires a non-empty stageReached.');
        }
        const notRunCount =
          typeof input.notRunCount === 'number' && Number.isFinite(input.notRunCount)
            ? Math.max(0, Math.floor(input.notRunCount))
            : 0;
        const failureSignatures = [...new Set(input.failureSignatures.map((s) => redact(ctx, s)).filter(Boolean))].sort(
          compareText
        );
        const haltCode =
          typeof input.haltCode === 'string' && input.haltCode.trim().length > 0 ? input.haltCode.trim() : undefined;
        const sawHash = computeSawHash({
          stageReached,
          notRunCount,
          failureSignatures,
          ...(haltCode !== undefined ? { haltCode } : {}),
        });
        const safeSaw = redact(ctx, input.saw).slice(0, maxSawChars);
        const safeExpected = input.expected !== undefined ? redact(ctx, input.expected).slice(0, maxSawChars) : undefined;
        const safeFence =
          input.fence !== undefined
            ? [...new Set(input.fence.map((f) => redact(ctx, f).slice(0, 240)).filter(Boolean))]
            : undefined;
        const attemptKey =
          typeof input.attemptKey === 'string' && input.attemptKey.trim().length > 0
            ? input.attemptKey.trim()
            : input.taskId !== undefined
              ? `task:${input.taskId}`
              : undefined;

        const store = handles.storeFor(ctx);
        let committedLedger: ConvergenceLedger | undefined;
        let newEntry: ConvergenceAttemptEntry | undefined;
        let transitionedToStalled = false;
        let stallRepeatCount = 0;

        for (let attempt = 1; ; attempt++) {
          const existingDoc = await store.get<ConvergenceLedger>(COLLECTION, scopeId);
          const prev = existingDoc?.data;
          if (prev && attemptKey !== undefined && prev.attempts.some((a) => a.attemptKey === attemptKey)) {
            return prev;
          }

          const now = ctx.nowIso();
          const nextAttemptNo = (prev?.attempts.reduce((m, a) => Math.max(m, a.attempt), 0) ?? 0) + 1;
          const entry: ConvergenceAttemptEntry = {
            attempt: nextAttemptNo,
            ...(attemptKey !== undefined ? { attemptKey } : {}),
            ...(input.taskId !== undefined ? { taskId: input.taskId } : {}),
            ...(input.stepId !== undefined ? { stepId: input.stepId } : {}),
            ...(input.approach !== undefined ? { approach: redact(ctx, input.approach).slice(0, 240) } : {}),
            stageReached,
            notRunCount,
            failureSignatures,
            ...(haltCode !== undefined ? { haltCode } : {}),
            saw: safeSaw,
            sawHash,
            recordedAt: now,
          };

          const prevCounts = prev?.sawCounts ?? {};
          const nextCount = (prevCounts[sawHash] ?? 0) + 1;
          const nextCounts: Record<string, number> = { ...prevCounts, [sawHash]: nextCount };
          const allAttempts = [...(prev?.attempts ?? []), entry];
          const trimmedAttempts =
            allAttempts.length > maxDeadEnds ? allAttempts.slice(allAttempts.length - maxDeadEnds) : allAttempts;

          const nowStalled = nextCount >= maxSameSawRepeats;
          const wasStalled = prev?.status === 'stalled';
          const nextStatus: ConvergenceStatus = nowStalled ? 'stalled' : 'active';
          const stalledReason = nowStalled
            ? `Identical SAW fingerprint (${sawHash.slice(0, 12)}) repeated ${nextCount} time(s) at stage "${stageReached}" (limit ${maxSameSawRepeats}).`
            : prev?.stalledReason;

          const nextLedger: ConvergenceLedger = {
            scopeId,
            tenantId: ctx.tenantId,
            status: nextStatus,
            ...(safeExpected !== undefined
              ? { expected: safeExpected }
              : prev?.expected !== undefined
                ? { expected: prev.expected }
                : {}),
            ...(safeFence !== undefined
              ? { fence: safeFence }
              : prev?.fence !== undefined
                ? { fence: prev.fence }
                : {}),
            attempts: trimmedAttempts,
            sawCounts: nextCounts,
            latestSawHash: sawHash,
            ...(nowStalled ? { stalledAt: prev?.stalledAt ?? now, stalledReason } : {}),
            createdAt: prev?.createdAt ?? now,
            updatedAt: now,
          };

          const stalledPayload: ConvergenceStalledPayload | undefined =
            nowStalled && !wasStalled
              ? {
                  scopeId,
                  sawHash,
                  repeatCount: nextCount,
                  attempts: nextAttemptNo,
                  stageReached,
                  ...(haltCode !== undefined ? { haltCode } : {}),
                }
              : undefined;

          try {
            await store.commit({
              writes: [
                {
                  kind: 'put',
                  collection: COLLECTION,
                  id: scopeId,
                  data: nextLedger as unknown as Record<string, unknown>,
                  expectedVersion: existingDoc?.version ?? 0,
                },
              ],
              ...(stalledPayload !== undefined
                ? {
                    events: [
                      {
                        type: EVENT_CONVERGENCE_STALLED,
                        source: CONVERGENCE_KIT.id,
                        traceId: ctx.traceId,
                        payload: stalledPayload,
                      },
                    ],
                  }
                : {}),
            });
            committedLedger = nextLedger;
            newEntry = entry;
            transitionedToStalled = stalledPayload !== undefined;
            stallRepeatCount = nextCount;
            break;
          } catch (err) {
            if (!isCasConflict(err) || attempt >= MAX_CAS_ATTEMPTS) throw err;
          }
        }

        if (transitionedToStalled) {
          const notifier = handles.getPort<NotifierKitPort>(NOTIFIER_PORT);
          if (notifier) {
            await notifier
              .notify(ctx, {
                id: `conv-stall:${scopeId}:${sawHash.slice(0, 16)}`,
                tenantId: ctx.tenantId,
                kind: 'escalation',
                ref: scopeId,
                title: `Convergence stalled on scope ${scopeId}`,
                summary: `Identical SAW fingerprint repeated ${stallRepeatCount} times at stage "${stageReached}".`,
                metadata: { scopeId, sawHash, repeatCount: stallRepeatCount, stageReached },
              })
              .catch(() => undefined);
          }
        }

        if (newEntry) {
          const workingState = handles.getPort<WorkingStatePort>(WORKING_STATE_PORT);
          if (workingState) {
            await workingState
              .updateState(ctx, {
                scopeId,
                appendTried: [
                  {
                    approach: newEntry.approach ?? newEntry.stageReached,
                    outcome: 'failed',
                    sawHash: newEntry.sawHash,
                    note: newEntry.saw.slice(0, 240),
                    ...(newEntry.taskId !== undefined ? { taskId: newEntry.taskId } : {}),
                  },
                ],
              })
              .catch(() => undefined);
          }
        }

        return committedLedger!;
      },

      async markConverged(ctx: RuntimeContext, scopeId: string): Promise<ConvergenceLedger | undefined> {
        const store = handles.storeFor(ctx);
        for (let attempt = 1; ; attempt++) {
          const doc = await store.get<ConvergenceLedger>(COLLECTION, scopeId);
          if (!doc) return undefined;
          const now = ctx.nowIso();
          const { stalledAt: _sa, stalledReason: _sr, ...rest } = doc.data;
          const next: ConvergenceLedger = {
            ...rest,
            status: 'converged',
            convergedAt: now,
            updatedAt: now,
          };
          try {
            await store.commit({
              writes: [
                {
                  kind: 'put',
                  collection: COLLECTION,
                  id: scopeId,
                  data: next as unknown as Record<string, unknown>,
                  expectedVersion: doc.version,
                },
              ],
            });
            return next;
          } catch (err) {
            if (!isCasConflict(err) || attempt >= MAX_CAS_ATTEMPTS) throw err;
          }
        }
      },

      async resetScope(ctx: RuntimeContext, scopeId: string): Promise<ConvergenceLedger | undefined> {
        const store = handles.storeFor(ctx);
        for (let attempt = 1; ; attempt++) {
          const doc = await store.get<ConvergenceLedger>(COLLECTION, scopeId);
          if (!doc) return undefined;
          const now = ctx.nowIso();
          const { stalledAt: _sa, stalledReason: _sr, convergedAt: _ca, ...rest } = doc.data;
          const next: ConvergenceLedger = {
            ...rest,
            status: 'active',
            sawCounts: {},
            updatedAt: now,
          };
          try {
            await store.commit({
              writes: [
                {
                  kind: 'put',
                  collection: COLLECTION,
                  id: scopeId,
                  data: next as unknown as Record<string, unknown>,
                  expectedVersion: doc.version,
                },
              ],
            });
            return next;
          } catch (err) {
            if (!isCasConflict(err) || attempt >= MAX_CAS_ATTEMPTS) throw err;
          }
        }
      },

      async getLedger(ctx: RuntimeContext, scopeId: string): Promise<ConvergenceLedger | undefined> {
        const doc = await handles.storeFor(ctx).get<ConvergenceLedger>(COLLECTION, scopeId);
        return doc?.data;
      },

      async listLedgers(
        ctx: RuntimeContext,
        filter?: { readonly status?: ConvergenceStatus }
      ): Promise<readonly ConvergenceLedger[]> {
        const store = handles.storeFor(ctx);
        const docs =
          filter?.status !== undefined
            ? await store.query<ConvergenceLedger>(COLLECTION, { index: 'by_status', values: [filter.status] })
            : await store.query<ConvergenceLedger>(COLLECTION, { index: 'by_tenant', values: [ctx.tenantId] });
        return docs.map((d) => d.data).sort((a, b) => compareText(a.scopeId, b.scopeId));
      },
    };

    return {
      ports: {
        [CONVERGENCE_PORT]: convergencePort,
      },
      guards: {
        'stagnation-check': async ({ ctx, store }, input: HarnessStepInput) => {
          const scopeKeys = [input?.goalId, input?.scopeId, input?.taskId ?? ctx.taskId].filter(
            (s): s is string => typeof s === 'string' && s.trim().length > 0
          );
          const checked = new Set<string>();
          for (const key of scopeKeys) {
            if (checked.has(key)) continue;
            checked.add(key);
            const doc = await store.get<ConvergenceLedger>(COLLECTION, key);
            if (doc?.data.status === 'stalled') {
              return {
                decision: 'deny',
                code: HALT_SAME_SAW_REPEATED,
                reason:
                  doc.data.stalledReason ??
                  `Scope "${key}" stalled after repeated identical SAW fingerprints.`,
              };
            }
          }
          return { decision: 'abstain' };
        },
      },
      collectors: {
        'convergence-feedback': async (
          ctx: RuntimeContext,
          input: ContextBuildInput
        ): Promise<readonly ContextItem[]> => {
          const scopeId = input?.goalId ?? input?.taskId ?? ctx.taskId;
          if (!scopeId) return [];
          const ledger = await convergencePort.getLedger(ctx, scopeId);
          if (!ledger || ledger.attempts.length === 0) return [];
          const latest = ledger.attempts[ledger.attempts.length - 1]!;
          let visibleArtifactIds: string[] | undefined;
          const artifacts = handles.getPort<ArtifactsPort>(ARTIFACTS_PORT);
          if (artifacts && latest.taskId !== undefined) {
            const list = await artifacts.listArtifacts(ctx, { taskId: latest.taskId });
            const allowed = list.filter((a) => a.metadata?.retryVisible !== false).map((a) => a.id);
            if (allowed.length > 0) visibleArtifactIds = allowed;
          }
          return [
            {
              id: `convergence:feedback:${scopeId}:${latest.attempt}`,
              source: CONVERGENCE_KIT.id,
              tenantId: ctx.tenantId,
              kind: CONVERGENCE_FEEDBACK_CONTEXT_KIND,
              tainted: true,
              content: {
                scopeId,
                status: ledger.status,
                ...(ledger.expected !== undefined ? { expected: ledger.expected } : {}),
                saw: latest.saw,
                sawHash: latest.sawHash,
                stageReached: latest.stageReached,
                ...(ledger.fence !== undefined ? { fence: ledger.fence } : {}),
                ...(visibleArtifactIds !== undefined ? { visibleArtifactIds } : {}),
                deadEnds: ledger.attempts.map((a) => ({
                  attempt: a.attempt,
                  stageReached: a.stageReached,
                  sawHash: a.sawHash,
                  saw: a.saw.slice(0, 240),
                  ...(a.haltCode !== undefined ? { haltCode: a.haltCode } : {}),
                })),
              },
            },
          ];
        },
      },
      events: {
        [EVENT_TASK_CHANGED]: async (ev, ctx) => {
          if (!autoTrackTaskFailures) return;
          const payload = (ev.payload ?? {}) as Partial<TaskChangedPayload>;
          if (typeof payload.taskId !== 'string' || payload.status === undefined) return;
          if (payload.status !== 'failed' && payload.status !== 'halted' && payload.status !== 'blocked_output') return;
          const scopeId = payload.goalId ?? payload.scopeId ?? payload.taskId;
          if (!scopeId) return;
          await convergencePort
            .recordAttempt(ctx, {
              scopeId,
              attemptKey: `task:${payload.taskId}`,
              taskId: payload.taskId,
              stageReached: 'task',
              failureSignatures: [payload.haltCode ?? payload.status],
              ...(payload.haltCode !== undefined ? { haltCode: payload.haltCode } : {}),
              saw: `Task ${payload.taskId} ended ${payload.status}${payload.haltCode ? ` (${payload.haltCode})` : ''}.`,
            })
            .catch(() => undefined);
        },
        [EVENT_ACTION_COMPLETED]: async (ev, ctx) => {
          if (!autoTrackToolFailures) return;
          const payload = (ev.payload ?? {}) as Partial<ActionCompletedPayload>;
          if (!payload.toolName || !payload.status || payload.status === 'ok' || payload.status === 'require_approval') {
            return;
          }
          if (!ctx.taskId) return;
          const task = await handles.requirePort<TasksPort>(TASKS_PORT).getTask(ctx, ctx.taskId);
          const scopeId = task?.goalId ?? ctx.taskId;
          await convergencePort
            .recordAttempt(ctx, {
              scopeId,
              attemptKey: `event:${ev.id}`,
              ...(ctx.taskId !== undefined ? { taskId: ctx.taskId } : {}),
              stageReached: `tool:${payload.toolName}`,
              failureSignatures: [`${payload.toolName}:${payload.code ?? payload.status}`],
              ...(payload.code !== undefined ? { haltCode: payload.code } : {}),
              saw: `Tool ${payload.toolName} ended ${payload.status}${payload.code ? ` (${payload.code})` : ''}.`,
            })
            .catch(() => undefined);
        },
      },
    };
  },
};

export function createConvergenceKit(): KitDefinition {
  return convergenceKit;
}

export default convergenceKit;
