import { EXECUTOR_POINTS, type ContextBuildInput } from '@nsym/contract-executor';
import { SECRETS_CONTRACT, SECRETS_PORT, type SecretsPort } from '@nsym/contract-secrets';
import {
  EVENT_TASK_CHANGED,
  TASKS_CONTRACT,
  TASKS_EVENTS,
  TASKS_PORT,
  type TaskChangedPayload,
  type TasksPort,
} from '@nsym/contract-tasks';
import { TOOLS_CONTRACT, TOOLS_PORT, type ToolsPort } from '@nsym/contract-tools';
import {
  CODE_WORKING_STATE_INVALID,
  WORKING_ATTEMPT_OUTCOMES,
  WORKING_STATE_CONTEXT_KIND,
  WORKING_STATE_CONTRACT,
  WORKING_STATE_FRAME_CONTEXT_KIND,
  WORKING_STATE_PORT,
  WORKING_STATE_READ_TOOL,
  WORKING_STATE_UPDATE_TOOL,
  type SetWorkingStateFrameInput,
  type UpdateWorkingStateInput,
  type WorkingAttempt,
  type WorkingAttemptOutcome,
  type WorkingStatePort,
  type WorkingStateRecord,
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

export const WORKING_STATE_KIT: KitManifest = kitJson as KitManifest;

const COLLECTION = 'working_states' as const;
const MAX_CAS_ATTEMPTS = 6;
const POLICY_SOURCE = 'policy' as const;
const LEDGER_SOURCE = 'working-state' as const;
const VALID_OUTCOMES: ReadonlySet<string> = new Set(WORKING_ATTEMPT_OUTCOMES);

function codedError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}

function isCasConflict(err: unknown): boolean {
  return err instanceof StoreError && err.code === 'CAS_CONFLICT';
}

function dedupeStrings(items: readonly string[], maxEntries: number): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of items) {
    const key = raw.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(raw);
    if (out.length >= maxEntries) break;
  }
  return out;
}

export const workingStateKit: KitDefinition = {
  manifest: WORKING_STATE_KIT,
  contracts: {
    ports: [WORKING_STATE_CONTRACT, TASKS_CONTRACT, TOOLS_CONTRACT, SECRETS_CONTRACT],
    points: [...EXECUTOR_POINTS],
    events: [...TASKS_EVENTS],
  },
  create(handles, config) {
    const maxEntries = Math.min(200, Math.max(1, (config.maxEntries as number | undefined) ?? 32));
    const maxCharsPerEntry = Math.min(2000, Math.max(32, (config.maxCharsPerEntry as number | undefined) ?? 300));
    const autoRecordTaskFailures = config.autoRecordTaskFailures !== false;

    const sanitizeText = (ctx: RuntimeContext, raw: unknown, fieldName: string): string => {
      if (typeof raw !== 'string') {
        throw codedError(CODE_WORKING_STATE_INVALID, `${fieldName} must be a string.`);
      }
      const secrets = handles.getPort<SecretsPort>(SECRETS_PORT);
      const redacted = secrets ? secrets.redactText(ctx, raw) : raw;
      return redacted.trim().slice(0, maxCharsPerEntry);
    };

    const sanitizeList = (ctx: RuntimeContext, raw: unknown, fieldName: string): string[] => {
      if (!Array.isArray(raw)) {
        throw codedError(CODE_WORKING_STATE_INVALID, `${fieldName} must be an array of strings.`);
      }
      const out: string[] = [];
      for (let i = 0; i < raw.length; i++) {
        const cleaned = sanitizeText(ctx, raw[i], `${fieldName}[${i}]`);
        if (cleaned.length > 0) out.push(cleaned);
      }
      return out;
    };

    const requireScopeId = (raw: unknown): string => {
      if (typeof raw !== 'string' || raw.trim().length === 0) {
        throw codedError(CODE_WORKING_STATE_INVALID, 'scopeId must be a non-empty string.');
      }
      return raw.trim();
    };

    const workingStatePort: WorkingStatePort = {
      async getState(ctx: RuntimeContext, scopeId: string): Promise<WorkingStateRecord | undefined> {
        const cleaned = scopeId.trim();
        if (cleaned.length === 0) return undefined;
        const doc = await handles.storeFor(ctx).get<WorkingStateRecord>(COLLECTION, cleaned);
        return doc?.data;
      },

      async listStates(
        ctx: RuntimeContext,
        filter?: { readonly goalId?: string }
      ): Promise<readonly WorkingStateRecord[]> {
        const store = handles.storeFor(ctx);
        const docs =
          filter?.goalId !== undefined
            ? await store.query<WorkingStateRecord>(COLLECTION, { index: 'by_goal', values: [filter.goalId] })
            : await store.query<WorkingStateRecord>(COLLECTION, { index: 'by_tenant', values: [ctx.tenantId] });
        return docs
          .map((d) => d.data)
          .sort((a, b) => compareText(a.scopeId, b.scopeId));
      },

      async setFrame(ctx: RuntimeContext, input: SetWorkingStateFrameInput): Promise<WorkingStateRecord> {
        const scopeId = requireScopeId(input.scopeId);
        const goalSummary =
          input.goalSummary !== undefined ? sanitizeText(ctx, input.goalSummary, 'goalSummary') : undefined;
        const fence =
          input.fence !== undefined ? dedupeStrings(sanitizeList(ctx, input.fence, 'fence'), maxEntries) : undefined;
        const goalId = typeof input.goalId === 'string' && input.goalId.trim().length > 0 ? input.goalId.trim() : undefined;
        const taskId = typeof input.taskId === 'string' && input.taskId.trim().length > 0 ? input.taskId.trim() : undefined;

        const store = handles.storeFor(ctx);
        for (let attempt = 1; ; attempt++) {
          const existing = await store.get<WorkingStateRecord>(COLLECTION, scopeId);
          const now = ctx.nowIso();
          const prev = existing?.data;
          const next: WorkingStateRecord = {
            scopeId,
            tenantId: ctx.tenantId,
            ...(goalId !== undefined ? { goalId } : prev?.goalId !== undefined ? { goalId: prev.goalId } : {}),
            ...(taskId !== undefined ? { taskId } : prev?.taskId !== undefined ? { taskId: prev.taskId } : {}),
            ...(goalSummary !== undefined
              ? { operatorGoalSummary: goalSummary }
              : prev?.operatorGoalSummary !== undefined
                ? { operatorGoalSummary: prev.operatorGoalSummary }
                : {}),
            ...(fence !== undefined ? { fence } : prev?.fence !== undefined ? { fence: prev.fence } : {}),
            goalSummary:
              prev?.goalSummary !== undefined && prev.goalSummary.length > 0
                ? prev.goalSummary
                : (goalSummary ?? ''),
            known: prev?.known ?? [],
            tried: prev?.tried ?? [],
            next: prev?.next ?? [],
            never: prev?.never ?? [],
            modelWritten: prev?.modelWritten ?? false,
            version: (prev?.version ?? 0) + 1,
            createdAt: prev?.createdAt ?? now,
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
                  expectedVersion: existing?.version ?? 0,
                },
              ],
            });
            return next;
          } catch (err) {
            if (!isCasConflict(err) || attempt >= MAX_CAS_ATTEMPTS) throw err;
          }
        }
      },

      async updateState(ctx: RuntimeContext, input: UpdateWorkingStateInput): Promise<WorkingStateRecord> {
        const scopeId = requireScopeId(input.scopeId);
        const goalId = typeof input.goalId === 'string' && input.goalId.trim().length > 0 ? input.goalId.trim() : undefined;
        const taskId = typeof input.taskId === 'string' && input.taskId.trim().length > 0 ? input.taskId.trim() : undefined;
        const goalSummary =
          input.goalSummary !== undefined ? sanitizeText(ctx, input.goalSummary, 'goalSummary') : undefined;
        const knownReplace = input.known !== undefined ? sanitizeList(ctx, input.known, 'known') : undefined;
        const knownAdd = input.addKnown !== undefined ? sanitizeList(ctx, input.addKnown, 'addKnown') : undefined;
        const nextReplace = input.next !== undefined ? sanitizeList(ctx, input.next, 'next') : undefined;
        const neverAdd = input.appendNever !== undefined ? sanitizeList(ctx, input.appendNever, 'appendNever') : undefined;

        const incomingTried: Array<Omit<WorkingAttempt, 'attempt' | 'recordedAt'>> = [];
        if (input.appendTried !== undefined) {
          if (!Array.isArray(input.appendTried)) {
            throw codedError(CODE_WORKING_STATE_INVALID, 'appendTried must be an array.');
          }
          for (let i = 0; i < input.appendTried.length; i++) {
            const raw = input.appendTried[i] as Record<string, unknown> | null;
            if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
              throw codedError(CODE_WORKING_STATE_INVALID, `appendTried[${i}] must be an object.`);
            }
            const approach = sanitizeText(ctx, raw.approach, `appendTried[${i}].approach`);
            if (approach.length === 0) {
              throw codedError(CODE_WORKING_STATE_INVALID, `appendTried[${i}].approach must be non-empty.`);
            }
            if (typeof raw.outcome !== 'string' || !VALID_OUTCOMES.has(raw.outcome)) {
              throw codedError(
                CODE_WORKING_STATE_INVALID,
                `appendTried[${i}].outcome must be one of ${WORKING_ATTEMPT_OUTCOMES.join(', ')}.`
              );
            }
            const sawHash =
              raw.sawHash !== undefined ? sanitizeText(ctx, raw.sawHash, `appendTried[${i}].sawHash`) : undefined;
            const note = raw.note !== undefined ? sanitizeText(ctx, raw.note, `appendTried[${i}].note`) : undefined;
            const entryTaskId =
              raw.taskId !== undefined ? sanitizeText(ctx, raw.taskId, `appendTried[${i}].taskId`) : undefined;
            incomingTried.push({
              approach,
              outcome: raw.outcome as WorkingAttemptOutcome,
              ...(sawHash !== undefined && sawHash.length > 0 ? { sawHash } : {}),
              ...(note !== undefined && note.length > 0 ? { note } : {}),
              ...(entryTaskId !== undefined && entryTaskId.length > 0 ? { taskId: entryTaskId } : {}),
            });
          }
        }

        const fromModel = input.fromModel === true;
        const touchedContent =
          goalSummary !== undefined ||
          knownReplace !== undefined ||
          (knownAdd !== undefined && knownAdd.length > 0) ||
          nextReplace !== undefined ||
          incomingTried.length > 0 ||
          (neverAdd !== undefined && neverAdd.length > 0);

        const store = handles.storeFor(ctx);
        for (let attempt = 1; ; attempt++) {
          const existing = await store.get<WorkingStateRecord>(COLLECTION, scopeId);
          const now = ctx.nowIso();
          const prev = existing?.data;

          const baseKnown = knownReplace !== undefined ? knownReplace : [...(prev?.known ?? [])];
          const mergedKnown = dedupeStrings([...baseKnown, ...(knownAdd ?? [])], maxEntries);
          const mergedNext =
            nextReplace !== undefined ? dedupeStrings(nextReplace, maxEntries) : [...(prev?.next ?? [])];
          const mergedNever = dedupeStrings([...(prev?.never ?? []), ...(neverAdd ?? [])], maxEntries);

          const prevTried = [...(prev?.tried ?? [])];
          let nextAttemptNo = prevTried.reduce((m, t) => Math.max(m, t.attempt), 0);
          for (const entry of incomingTried) {
            nextAttemptNo++;
            prevTried.push({
              ...entry,
              attempt: nextAttemptNo,
              recordedAt: now,
            });
          }
          const mergedTried = prevTried.length > maxEntries ? prevTried.slice(prevTried.length - maxEntries) : prevTried;

          const next: WorkingStateRecord = {
            scopeId,
            tenantId: ctx.tenantId,
            ...(goalId !== undefined ? { goalId } : prev?.goalId !== undefined ? { goalId: prev.goalId } : {}),
            ...(taskId !== undefined ? { taskId } : prev?.taskId !== undefined ? { taskId: prev.taskId } : {}),
            ...(prev?.operatorGoalSummary !== undefined ? { operatorGoalSummary: prev.operatorGoalSummary } : {}),
            ...(prev?.fence !== undefined ? { fence: prev.fence } : {}),
            goalSummary: goalSummary !== undefined ? goalSummary : (prev?.goalSummary ?? ''),
            known: mergedKnown,
            tried: mergedTried,
            next: mergedNext,
            never: mergedNever,
            modelWritten: (prev?.modelWritten ?? false) || (fromModel && touchedContent),
            version: (prev?.version ?? 0) + 1,
            createdAt: prev?.createdAt ?? now,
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
                  expectedVersion: existing?.version ?? 0,
                },
              ],
            });
            return next;
          } catch (err) {
            if (!isCasConflict(err) || attempt >= MAX_CAS_ATTEMPTS) throw err;
          }
        }
      },
    };

    return {
      ports: {
        [WORKING_STATE_PORT]: workingStatePort,
      },
      start() {
        const tools = handles.getPort<ToolsPort>(TOOLS_PORT);
        if (!tools) return;

        if (!tools.getTool(WORKING_STATE_READ_TOOL)) {
          tools.registerTool({
            name: WORKING_STATE_READ_TOOL,
            description: 'Read the external working-state ledger for the current or specified scope.',
            effect: 'read',
            parallelSafe: true,
            inputSchema: {
              type: 'object',
              additionalProperties: false,
              properties: {
                scopeId: { type: 'string', minLength: 1 },
              },
            },
            async execute(args, env) {
              const explicitScope =
                typeof args.scopeId === 'string' && args.scopeId.trim().length > 0 ? args.scopeId.trim() : undefined;
              let scopeId = explicitScope;
              if (!scopeId && env.ctx.taskId !== undefined) {
                const task = await handles.requirePort<TasksPort>(TASKS_PORT).getTask(env.ctx, env.ctx.taskId);
                scopeId = task?.goalId ?? env.ctx.taskId;
              }
              if (!scopeId) {
                return { untrusted: false, data: { found: false, state: null } };
              }
              const state = await workingStatePort.getState(env.ctx, scopeId);
              return {
                untrusted: state?.modelWritten ?? false,
                data: { found: state !== undefined, state: state ?? null },
              };
            },
          });
        }

        if (!tools.getTool(WORKING_STATE_UPDATE_TOOL)) {
          tools.registerTool({
            name: WORKING_STATE_UPDATE_TOOL,
            description:
              'Update the external working-state ledger (known, next, monotonic append-only tried and never). Cannot modify operator-pinned frame or fence.',
            effect: 'draft',
            inputSchema: {
              type: 'object',
              additionalProperties: false,
              properties: {
                scopeId: { type: 'string', minLength: 1 },
                goalSummary: { type: 'string' },
                known: { type: 'array' },
                addKnown: { type: 'array' },
                next: { type: 'array' },
                appendTried: { type: 'array' },
                appendNever: { type: 'array' },
              },
            },
            async execute(args, env) {
              if ((env.ctx.mode ?? 'live') !== 'live') {
                return { untrusted: false, data: { status: 'skipped' } };
              }
              const explicitScope =
                typeof args.scopeId === 'string' && args.scopeId.trim().length > 0 ? args.scopeId.trim() : undefined;
              let resolvedGoalId: string | undefined;
              let scopeId = explicitScope;
              if (env.ctx.taskId !== undefined) {
                const task = await handles.requirePort<TasksPort>(TASKS_PORT).getTask(env.ctx, env.ctx.taskId);
                resolvedGoalId = task?.goalId;
                scopeId ??= task?.goalId ?? env.ctx.taskId;
              }
              if (!scopeId) {
                throw codedError(CODE_WORKING_STATE_INVALID, 'scopeId is required when no taskId is bound.');
              }
              const updated = await workingStatePort.updateState(env.ctx, {
                scopeId,
                ...(resolvedGoalId !== undefined ? { goalId: resolvedGoalId } : {}),
                ...(env.ctx.taskId !== undefined ? { taskId: env.ctx.taskId } : {}),
                ...(typeof args.goalSummary === 'string' ? { goalSummary: args.goalSummary } : {}),
                ...(Array.isArray(args.known) ? { known: args.known as string[] } : {}),
                ...(Array.isArray(args.addKnown) ? { addKnown: args.addKnown as string[] } : {}),
                ...(Array.isArray(args.next) ? { next: args.next as string[] } : {}),
                ...(Array.isArray(args.appendTried)
                  ? { appendTried: args.appendTried as Omit<WorkingAttempt, 'attempt' | 'recordedAt'>[] }
                  : {}),
                ...(Array.isArray(args.appendNever) ? { appendNever: args.appendNever as string[] } : {}),
                fromModel: true,
              });
              return {
                untrusted: updated.modelWritten,
                data: { scopeId: updated.scopeId, version: updated.version, triedCount: updated.tried.length, neverCount: updated.never.length },
              };
            },
          });
        }
      },
      collectors: {
        'working-state': async (ctx: RuntimeContext, input: ContextBuildInput): Promise<readonly ContextItem[]> => {
          const scopeId = input?.goalId ?? input?.taskId ?? ctx.taskId;
          if (!scopeId) return [];
          const state = await workingStatePort.getState(ctx, scopeId);
          if (!state) return [];
          const items: ContextItem[] = [];
          if (state.operatorGoalSummary !== undefined || state.fence !== undefined) {
            items.push({
              id: `working-state:frame:${scopeId}`,
              source: POLICY_SOURCE,
              tenantId: ctx.tenantId,
              kind: WORKING_STATE_FRAME_CONTEXT_KIND,
              tainted: false,
              content: {
                scopeId,
                ...(state.operatorGoalSummary !== undefined ? { goalSummary: state.operatorGoalSummary } : {}),
                ...(state.fence !== undefined ? { fence: state.fence } : {}),
              },
            });
          }
          items.push({
            id: `working-state:ledger:${scopeId}`,
            source: LEDGER_SOURCE,
            tenantId: ctx.tenantId,
            kind: WORKING_STATE_CONTEXT_KIND,
            tainted: state.modelWritten,
            content: {
              scopeId,
              goalSummary: state.goalSummary,
              known: state.known,
              tried: state.tried,
              next: state.next,
              never: state.never,
              version: state.version,
            },
          });
          return items;
        },
      },
      events: {
        [EVENT_TASK_CHANGED]: async (ev, ctx) => {
          if (!autoRecordTaskFailures) return;
          const payload = (ev.payload ?? {}) as Partial<TaskChangedPayload>;
          if (typeof payload.taskId !== 'string' || payload.status === undefined) return;
          if (payload.status !== 'failed' && payload.status !== 'halted' && payload.status !== 'blocked_output') return;
          const scopeId = payload.goalId ?? payload.scopeId ?? payload.taskId;
          if (!scopeId) return;
          const existing = await workingStatePort.getState(ctx, scopeId);
          if (!existing) return;
          if (existing.tried.some((t) => t.taskId === payload.taskId)) return;
          await workingStatePort
            .updateState(ctx, {
              scopeId,
              appendTried: [
                {
                  approach: `task:${payload.taskId}`,
                  outcome: 'failed',
                  note: payload.haltCode ?? payload.status,
                  taskId: payload.taskId,
                },
              ],
            })
            .catch(() => undefined);
        },
      },
    };
  },
};

export function createWorkingStateKit(): KitDefinition {
  return workingStateKit;
}

export default workingStateKit;
