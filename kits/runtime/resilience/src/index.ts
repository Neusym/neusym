import {
  EVENT_RESILIENCE_BREAKER_CLOSED,
  EVENT_RESILIENCE_BREAKER_OPENED,
  PLATFORM_EVENTS,
  type ResilienceBreakerClosedPayload,
  type ResilienceBreakerOpenedPayload,
} from '@neusym/contract-events';
import {
  EXECUTOR_POINTS,
  HALT_LEASE_LOST,
  type HarnessStepInput,
} from '@neusym/contract-executor';
import { IDENTITY_CONTRACT } from '@neusym/contract-identity';
import { QUEUE_CONTRACT, QUEUE_PORT, type QueueKitPort } from '@neusym/contract-queue';
import { REDACTOR_CONTRACT, REDACTOR_PORT, type RedactorPort } from '@neusym/contract-redactor';
import { TASKS_CONTRACT, TASKS_PORT, type TasksPort } from '@neusym/contract-tasks';
import {
  ACTION_OUTCOME_NOT_STARTED,
  isActionNotStarted,
  TOOLS_POINTS,
  type ActionExecuteInput,
  type ActionExecuteOutput,
} from '@neusym/contract-tools';
import { StoreError, type EventInput, type KitDefinition, type KitManifest, type RuntimeContext } from '@neusym/sdk';
import kitJson from '../kit.json' with { type: 'json' };

export const RESILIENCE_KIT: KitManifest = kitJson as KitManifest;

export const CIRCUIT_OPEN_CODE = 'CIRCUIT_OPEN' as const;
const QUARANTINE_COLLECTION = 'quarantine_records' as const;
const MAX_CAS_RETRIES = 6;
const FENCE_STALE_CODE = 'FENCE_STALE';
const OPERATION_REJECTED_CODE = 'OPERATION_REJECTED';

export interface QuarantineRecord {
  readonly id: string;
  readonly toolName: string;
  readonly state: 'closed' | 'open';
  readonly consecutiveFailures: number;
  readonly openUntilMs: number;
  readonly lastBackoffMs: number;
  readonly lastErrorCode?: string;
  readonly lastErrorMessage?: string;
  readonly updatedAt: string;
}

function quarantineDocId(toolName: string): string {
  return `tool:${toolName}`;
}

function isCasConflict(err: unknown): boolean {
  return err instanceof StoreError && err.code === 'CAS_CONFLICT';
}

function errorCodeOf(err: unknown): string | undefined {
  if (!err || typeof err !== 'object') return undefined;
  const code = (err as { code?: unknown }).code;
  return typeof code === 'string' && code.length > 0 ? code : undefined;
}

/**
 * Whether the error may be transient: a timeout, a dropped connection, an overloaded upstream.
 * Not so for an answer the target gave (`retryable: false`, as `mcp-bridge` marks a server's own
 * error verdict), a definitive rejection (code `OPERATION_REJECTED` or `outcome: 'rejected'`, as the
 * operation journal reads them), or this side's own fencing and breaker refusals. Only a transient
 * error is retried, and only a transient error counts against the tool's circuit breaker: a declined
 * payment says the target works, so it must not quarantine the tool for the whole tenant.
 */
function isRetryableError(err: unknown): boolean {
  if (err && typeof err === 'object') {
    const e = err as { retryable?: unknown; outcome?: unknown };
    if (e.retryable === false || e.outcome === 'rejected') return false;
  }
  const code = errorCodeOf(err);
  if (
    code === FENCE_STALE_CODE ||
    code === HALT_LEASE_LOST ||
    code === CIRCUIT_OPEN_CODE ||
    code === OPERATION_REJECTED_CODE
  ) {
    return false;
  }
  return true;
}

function isIdempotentCall(input: ActionExecuteInput): boolean {
  if (input.effect === 'read') return true;
  // Non-read actions are only safe to retry when the tool explicitly declares connector-side
  // idempotency by opKey (forwarding `env.opKey` to a remotely idempotent API) AND an opKey is set.
  return (
    input.idempotentByOpKey === true &&
    typeof input.opKey === 'string' &&
    input.opKey.trim().length > 0
  );
}

export const resilienceKit: KitDefinition = {
  manifest: RESILIENCE_KIT,
  contracts: {
    ports: [TASKS_CONTRACT, QUEUE_CONTRACT, IDENTITY_CONTRACT, REDACTOR_CONTRACT],
    points: [...TOOLS_POINTS, ...EXECUTOR_POINTS],
    events: PLATFORM_EVENTS,
  },
  create(handles, config) {
    const tasks = handles.requirePort<TasksPort>(TASKS_PORT);
    const queue = handles.requirePort<QueueKitPort>(QUEUE_PORT);
    const maxRetries = typeof config.maxRetries === 'number' ? config.maxRetries : 3;
    const baseBackoffMs = typeof config.baseBackoffMs === 'number' ? config.baseBackoffMs : 250;
    const failureThreshold = typeof config.failureThreshold === 'number' ? config.failureThreshold : 3;
    const quarantineMs = typeof config.quarantineMs === 'number' ? config.quarantineMs : 30_000;
    const taskQueue = typeof config.taskQueue === 'string' ? config.taskQueue : 'tasks';

    const updateQuarantine = async (
      ctx: RuntimeContext,
      toolName: string,
      mutate: (existing: QuarantineRecord | undefined) => QuarantineRecord | undefined
    ): Promise<void> => {
      const store = handles.storeFor(ctx);
      const docId = quarantineDocId(toolName);
      for (let attempt = 0; attempt < MAX_CAS_RETRIES; attempt++) {
        const doc = await store.get<QuarantineRecord>(QUARANTINE_COLLECTION, docId);
        const prevState = doc?.data.state;
        const next = mutate(doc?.data);
        if (!next) return;
        const events: EventInput[] = [];
        if (prevState !== 'open' && next.state === 'open') {
          const payload: ResilienceBreakerOpenedPayload = {
            toolName: next.toolName,
            consecutiveFailures: next.consecutiveFailures,
            openUntilMs: next.openUntilMs,
            ...(next.lastErrorCode !== undefined ? { lastErrorCode: next.lastErrorCode } : {}),
          };
          events.push({
            type: EVENT_RESILIENCE_BREAKER_OPENED,
            source: RESILIENCE_KIT.id,
            traceId: ctx.traceId,
            payload,
          });
        } else if (prevState === 'open' && next.state === 'closed') {
          const payload: ResilienceBreakerClosedPayload = { toolName: next.toolName };
          events.push({
            type: EVENT_RESILIENCE_BREAKER_CLOSED,
            source: RESILIENCE_KIT.id,
            traceId: ctx.traceId,
            payload,
          });
        }
        try {
          await store.commit({
            writes: [
              {
                kind: 'put',
                collection: QUARANTINE_COLLECTION,
                id: docId,
                data: next as unknown as Record<string, unknown>,
                expectedVersion: doc?.version ?? 0,
              },
            ],
            ...(events.length > 0 ? { events } : {}),
          });
          return;
        } catch (err) {
          if (!isCasConflict(err) || attempt + 1 >= MAX_CAS_RETRIES) throw err;
        }
      }
    };

    return {
      intercepts: {
        'retry-and-breaker': async (
          ctx: RuntimeContext,
          input: ActionExecuteInput,
          next
        ): Promise<ActionExecuteOutput> => {
          const store = handles.storeFor(ctx);
          const docId = quarantineDocId(input.toolName);
          const existing = await store.get<QuarantineRecord>(QUARANTINE_COLLECTION, docId);
          if (existing?.data.state === 'open' && existing.data.openUntilMs > ctx.nowMs()) {
            throw Object.assign(
              new Error(
                `Circuit breaker for tool "${input.toolName}" is open until ${existing.data.openUntilMs}.`
              ),
              // Nothing ran: an operation journal may drop its write-ahead record (review #45).
              { code: CIRCUIT_OPEN_CODE, retryable: false, outcome: ACTION_OUTCOME_NOT_STARTED }
            );
          }

          const attemptsAllowed = isIdempotentCall(input) ? 1 + maxRetries : 1;
          let lastError: unknown;
          let lastBackoffMs = 0;

          for (let attempt = 1; attempt <= attemptsAllowed; attempt++) {
            try {
              const result = await next(ctx, input);
              if (
                existing !== undefined &&
                (existing.data.consecutiveFailures > 0 || existing.data.state !== 'closed')
              ) {
                await updateQuarantine(ctx, input.toolName, (curr) =>
                  curr
                    ? {
                        ...curr,
                        state: 'closed',
                        consecutiveFailures: 0,
                        openUntilMs: 0,
                        lastBackoffMs: 0,
                        updatedAt: ctx.nowIso(),
                      }
                    : undefined
                );
              }
              return result;
            } catch (err) {
              if (isActionNotStarted(err)) {
                throw err;
              }
              lastError = err;
              if (attempt < attemptsAllowed && isRetryableError(err)) {
                lastBackoffMs = baseBackoffMs * 2 ** (attempt - 1);
                // review #54: back off before the next try, on the kernel's clock.
                if (lastBackoffMs > 0) await ctx.sleep?.(lastBackoffMs);
                continue;
              }
              break;
            }
          }

          // The target answered: it is reachable, so its breaker is left as it was.
          if (!isRetryableError(lastError)) throw lastError;

          const errCode = errorCodeOf(lastError);
          const rawErrMessage = lastError instanceof Error ? lastError.message : String(lastError);
          const secrets = handles.getPort<RedactorPort>(REDACTOR_PORT);
          const errMessage = secrets ? secrets.redactText(ctx, rawErrMessage) : rawErrMessage;
          await updateQuarantine(ctx, input.toolName, (curr) => {
            const failures = (curr?.consecutiveFailures ?? 0) + 1;
            const opened = failures >= failureThreshold;
            return {
              id: docId,
              toolName: input.toolName,
              state: opened ? 'open' : 'closed',
              consecutiveFailures: failures,
              openUntilMs: opened ? ctx.nowMs() + quarantineMs : 0,
              lastBackoffMs,
              ...(errCode !== undefined ? { lastErrorCode: errCode } : {}),
              lastErrorMessage: errMessage,
              updatedAt: ctx.nowIso(),
            };
          });

          throw lastError;
        },
      },

      guards: {
        'run-lease': async ({ ctx }, input: HarnessStepInput) => {
          const taskId = input?.taskId ?? ctx.taskId;
          const runId = ctx.runId;
          if (!taskId || !runId) return { decision: 'abstain' };

          const run = await tasks.getRun(ctx, runId);
          if (!run) return { decision: 'abstain' };

          if (run.status !== 'running') {
            return {
              decision: 'deny',
              code: HALT_LEASE_LOST,
              reason: `Run "${runId}" is no longer running (status "${run.status}").`,
            };
          }
          if (input.claimEpoch !== undefined && run.claimEpoch !== undefined && run.claimEpoch !== input.claimEpoch) {
            return {
              decision: 'deny',
              code: HALT_LEASE_LOST,
              reason: `Run "${runId}" claim epoch ${input.claimEpoch} was superseded by epoch ${run.claimEpoch}.`,
            };
          }

          const task = await tasks.getTask(ctx, taskId);
          if (task && task.activeRunId !== undefined && task.activeRunId !== runId) {
            return {
              decision: 'deny',
              code: HALT_LEASE_LOST,
              reason: `Task "${taskId}" active run switched from "${runId}" to "${task.activeRunId}".`,
            };
          }

          // review #2: bound to the context's tenant and keyed to taskId so every step is O(1).
          const leasedJobs = await queue.listJobs(ctx, taskQueue, {
            tenantId: ctx.tenantId,
            status: 'leased',
            key: taskId,
          });
          const currentJob = leasedJobs.find((j) => j.key === taskId);
          if (
            currentJob &&
            currentJob.leaseExpiresAtMs !== undefined &&
            ctx.nowMs() >= currentJob.leaseExpiresAtMs
          ) {
            return {
              decision: 'deny',
              code: HALT_LEASE_LOST,
              reason: `Queue lease on task "${taskId}" expired at ${currentJob.leaseExpiresAtMs} (now ${ctx.nowMs()}).`,
            };
          }

          return { decision: 'abstain' };
        },
      },
    };
  },
};

export function createResilienceKit(): KitDefinition {
  return resilienceKit;
}

export default resilienceKit;
