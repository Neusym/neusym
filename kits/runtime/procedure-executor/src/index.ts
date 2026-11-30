import { ARTIFACTS_CONTRACT, ARTIFACTS_PORT, type ArtifactsPort } from '@neusym/contract-artifacts';
import {
  EXECUTOR_CONTRACT,
  EXECUTOR_POINTS,
  EXECUTOR_PORT,
  GUARD_COMMIT_CONFLICT,
  HALT_LEASE_LOST,
  POINT_HARNESS_STEP,
  type ExecutorPort,
  type HarnessStepInput,
} from '@neusym/contract-executor';
import {
  OPERATIONS_CONTRACT,
  OPERATIONS_PORT,
  type OperationRecord,
  type OperationsPort,
} from '@neusym/contract-operations';
import { SECRETS_CONTRACT, SECRETS_PORT, type SecretsPort } from '@neusym/contract-secrets';
import {
  TASKS_CONTRACT,
  TASKS_PORT,
  TERMINAL_TASK_STATUSES,
  type RunCheckpoint,
  type RunRecord,
  type TaskRecord,
  type TasksPort,
  type ToolObservation,
} from '@neusym/contract-tasks';
import { TOOLS_CONTRACT, TOOLS_PORT, type ToolsPort } from '@neusym/contract-tools';
import { stableHash, stableJson, type KitDefinition, type KitManifest, type RuntimeContext } from '@neusym/sdk';
import kitJson from '../kit.json' with { type: 'json' };

export const PROCEDURE_EXECUTOR_KIT: KitManifest = kitJson as KitManifest;

const STATE_FORMAT = 'procedure/1';
const MAX_TOKEN_REQUEUES = 10;
/** Tries of a tool call refused by GUARD_COMMIT_CONFLICT before the task is requeued instead. */
const MAX_GUARD_CONFLICT_RETRIES = 4;

/**
 * Pause before retry `n` of a call that lost a guard commit race: growing, with jitter from the task
 * id (not a random source: kits stay deterministic) so sibling runs do not collide again in step.
 */
function guardConflictPauseMs(taskId: string, n: number): number {
  const jitter = parseInt(stableHash([taskId, n]).slice(0, 8), 16) / 0xffffffff;
  return Math.round(10 * 2 ** n * (0.5 + jitter));
}
const HALT_TOKENS_RESERVED = 'TOKENS_RESERVED';
const HALT_REQUEUE_LIMIT_EXCEEDED = 'REQUEUE_LIMIT_EXCEEDED';

export const CODE_PROCEDURE_NOT_CONFIGURED = 'PROCEDURE_NOT_CONFIGURED' as const;
export const CODE_PROCEDURE_TOOL_NOT_FOUND = 'PROCEDURE_TOOL_NOT_FOUND' as const;
export const CODE_PROCEDURE_INVALID_ARGS = 'PROCEDURE_INVALID_ARGS' as const;

interface ProcedureState {
  readonly format: typeof STATE_FORMAT;
  readonly phase: 'invoked' | 'parked';
  readonly toolName: string;
  readonly callId: string;
  readonly opKey: string;
}

type ParsedProcedureState =
  | { readonly kind: 'fresh' }
  | { readonly kind: 'resumed'; readonly state: ProcedureState }
  | { readonly kind: 'unrecognized' };

function parseState(checkpoint: RunCheckpoint): ParsedProcedureState {
  const raw = checkpoint.executorState;
  if (raw === undefined) {
    return checkpoint.step === 0 ? { kind: 'fresh' } : { kind: 'unrecognized' };
  }
  if (
    raw.format !== STATE_FORMAT ||
    (raw.phase !== 'invoked' && raw.phase !== 'parked') ||
    typeof raw.toolName !== 'string' ||
    raw.toolName.length === 0 ||
    typeof raw.callId !== 'string' ||
    raw.callId.length === 0 ||
    typeof raw.opKey !== 'string' ||
    raw.opKey.length === 0
  ) {
    return { kind: 'unrecognized' };
  }
  return {
    kind: 'resumed',
    state: {
      format: STATE_FORMAT,
      phase: raw.phase,
      toolName: raw.toolName,
      callId: raw.callId,
      opKey: raw.opKey,
    },
  };
}

const ACTION_OUTPUT_ENVELOPE_KEYS: ReadonlySet<string> = new Set(['data', 'untrusted', 'fetchedAtMs', 'wait']);

/**
 * Extracts `{ data, untrusted, fetchedAtMs }` from a journaled `OperationRecord.result`.
 * Operations confirmed automatically by `operation-journal` store the `ActionExecuteOutput` envelope
 * `{ data, untrusted?, fetchedAtMs? }`, and its `untrusted` is the tool's own, as the gateway would
 * have judged it. A record a person settled through `reconcileOperation` is untrusted whatever its
 * result claims: the journal stores it so, and this check holds for a record settled before that
 * rule (or by another operations@1 provider), so a reconcile can never mint a trusted artifact.
 */
function extractConfirmedOutcome(op: OperationRecord): {
  readonly data: Record<string, unknown>;
  readonly untrusted: boolean;
  readonly fetchedAtMs?: number;
} {
  const reconciled =
    op.reconciledAt !== undefined || op.reconciledBy !== undefined || op.reconciledNote !== undefined;
  const raw = op.result;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { data: {}, untrusted: true };
  }
  const keys = Object.keys(raw);
  const looksLikeEnvelope =
    Object.hasOwn(raw, 'data') &&
    raw.data !== null &&
    typeof raw.data === 'object' &&
    !Array.isArray(raw.data) &&
    keys.every((k) => ACTION_OUTPUT_ENVELOPE_KEYS.has(k));
  if (looksLikeEnvelope) {
    const fetchedAtMs =
      typeof raw.fetchedAtMs === 'number' && Number.isFinite(raw.fetchedAtMs) ? raw.fetchedAtMs : undefined;
    return {
      data: raw.data as Record<string, unknown>,
      untrusted: reconciled || raw.untrusted !== false,
      ...(fetchedAtMs !== undefined ? { fetchedAtMs } : {}),
    };
  }
  return { data: { ...raw }, untrusted: true };
}

export const procedureExecutorKit: KitDefinition = {
  manifest: PROCEDURE_EXECUTOR_KIT,
  contracts: {
    ports: [
      TASKS_CONTRACT,
      TOOLS_CONTRACT,
      OPERATIONS_CONTRACT,
      ARTIFACTS_CONTRACT,
      SECRETS_CONTRACT,
      EXECUTOR_CONTRACT,
    ],
    points: EXECUTOR_POINTS,
  },
  create(handles, config) {
    const roleTools = (config.tools as Readonly<Record<string, string>> | undefined) ?? {};
    const defaultTool = config.defaultTool as string | undefined;

    const executeTask = async (ctx: RuntimeContext, task: TaskRecord, run: RunRecord): Promise<TaskRecord> => {
      const tasks = handles.requirePort<TasksPort>(TASKS_PORT);
      const tools = handles.requirePort<ToolsPort>(TOOLS_PORT);
      const operations = handles.getPort<OperationsPort>(OPERATIONS_PORT);
      const artifacts = handles.getPort<ArtifactsPort>(ARTIFACTS_PORT);
      const secrets = handles.getPort<SecretsPort>(SECRETS_PORT);

      // Validate checkpoint executorState before doing anything else.
      const parsedState = parseState(run.checkpoint);
      if (parsedState.kind === 'unrecognized') {
        return tasks.transitionTask(ctx, task.id, 'failed', {
          haltCode: 'EXECUTOR_STATE_UNRECOGNIZED',
          haltReason: `Run "${run.id}" was checkpointed in a format "${PROCEDURE_EXECUTOR_KIT.id}" does not recognise.`,
        });
      }

      // 1. Resolve tool name from role map (or defaultTool ONLY when task has no workerRole).
      const toolName =
        task.workerRole !== undefined
          ? Object.hasOwn(roleTools, task.workerRole)
            ? roleTools[task.workerRole]
            : undefined
          : defaultTool;
      if (!toolName) {
        return tasks.transitionTask(ctx, task.id, 'failed', {
          haltCode: CODE_PROCEDURE_NOT_CONFIGURED,
          haltReason:
            task.workerRole !== undefined
              ? `No procedure tool configured for workerRole "${task.workerRole}".`
              : 'No defaultTool configured on procedure-executor.',
        });
      }
      const toolDesc = tools.getTool(toolName);
      if (!toolDesc) {
        return tasks.transitionTask(ctx, task.id, 'failed', {
          haltCode: CODE_PROCEDURE_TOOL_NOT_FOUND,
          haltReason: `Configured procedure tool "${toolName}" is not registered on tools@1.`,
        });
      }

      const args: Record<string, unknown> = task.procedureInput ? { ...task.procedureInput } : {};
      const callId = `proc:${run.id}`;
      const opKey = callId;
      const priorObservations = [...(run.checkpoint.observations ?? [])];
      const isJournaledEffect = toolDesc.effect === 'execute' || toolDesc.effect === 'commit';

      // 2. Run `harness.step` guards on a fresh run only (resumed runs do not re-bill a step).
      if (parsedState.kind === 'fresh') {
        const stepInput: HarnessStepInput = {
          taskId: task.id,
          ...(task.goalId !== undefined ? { goalId: task.goalId } : {}),
          ...(task.scopeId !== undefined ? { scopeId: task.scopeId } : {}),
          step: 0,
          ...(run.claimEpoch !== undefined ? { claimEpoch: run.claimEpoch } : {}),
          skipReservation: true,
        };
        const stepGuard = await handles.runGuards(POINT_HARNESS_STEP, ctx, stepInput);
        if (stepGuard.decision !== 'allow') {
          const haltCode = stepGuard.code ?? 'STEP_DENIED';
          if (haltCode === HALT_LEASE_LOST) {
            throw Object.assign(new Error(stepGuard.reason ?? 'Run lease lost.'), { code: HALT_LEASE_LOST });
          }
          if (haltCode === HALT_TOKENS_RESERVED || haltCode === GUARD_COMMIT_CONFLICT) {
            const requeues = (task.requeues ?? 0) + 1;
            if (requeues > MAX_TOKEN_REQUEUES) {
              return tasks.transitionTask(ctx, task.id, 'halted', {
                haltCode: HALT_REQUEUE_LIMIT_EXCEEDED,
                haltReason: `Procedure step refused ${requeues} times in a row (limit ${MAX_TOKEN_REQUEUES}): ${stepGuard.reason ?? haltCode}`,
              });
            }
            return tasks.transitionTask(ctx, task.id, 'queued', {
              haltCode,
              haltReason: stepGuard.reason,
              requeues,
            });
          }
          return tasks.transitionTask(ctx, task.id, 'halted', {
            haltCode,
            haltReason: stepGuard.reason,
          });
        }
      }

      // Helper for Steps 6 & 7: record evidence observation, save artifact, and completeTask.
      const finishWithEvidence = async (outcome: {
        readonly data: Record<string, unknown>;
        readonly untrusted: boolean;
        readonly fetchedAtMs?: number;
      }): Promise<TaskRecord> => {
        const safeData = (secrets ? secrets.redactValue(ctx, outcome.data) : outcome.data) as Record<string, unknown>;
        const isUntrusted = outcome.untrusted;
        const obs: ToolObservation = {
          id: callId,
          toolName,
          status: 'ok',
          ...(outcome.fetchedAtMs !== undefined ? { fetchedAtMs: outcome.fetchedAtMs } : {}),
          untrusted: isUntrusted,
          step: 0,
        };
        const finalState: ProcedureState = {
          format: STATE_FORMAT,
          phase: 'invoked',
          toolName,
          callId,
          opKey,
        };
        const finalCheckpoint: RunCheckpoint = {
          step: 1,
          tainted: isUntrusted,
          observations: [...priorObservations.filter((o) => o.id !== callId), obs],
          executorState: finalState as unknown as Readonly<Record<string, unknown>>,
        };
        await tasks.saveCheckpoint(ctx, run.id, finalCheckpoint);

        const serialized = stableJson(safeData);
        if (artifacts) {
          await artifacts.saveArtifact(ctx, {
            key: `procedure/${run.id}`,
            kind: 'evidence',
            content: serialized,
            contentType: 'application/json',
            taskId: task.id,
            runId: run.id,
            ...(task.goalId !== undefined ? { goalId: task.goalId } : {}),
            evidenceIds: [callId],
            trusted: !isUntrusted,
          });
        }

        const completion = await tasks.completeTask(ctx, task.id, {
          structuredOutput: safeData,
          output: serialized,
          evidenceIds: [callId],
          finalCheckpoint,
        });
        if (
          completion.completed ||
          TERMINAL_TASK_STATUSES.has(completion.task.status) ||
          completion.task.status === 'reconciling'
        ) {
          return completion.task;
        }
        return tasks.transitionTask(ctx, task.id, 'failed', {
          haltCode: completion.code ?? 'COMPLETION_DENIED',
          haltReason: completion.reason ?? 'Completion was refused.',
        });
      };

      // 3. Journal first: check existing operation outcome before invoking execute/commit tools.
      const checkJournal = async (): Promise<
        | { readonly action: 'continue' }
        | { readonly action: 'return'; readonly task: TaskRecord }
      > => {
        if (!operations || !isJournaledEffect) return { action: 'continue' };
        const op = await operations.getByOpKey(ctx, opKey);
        if (!op) return { action: 'continue' };
        if (op.status === 'CONFIRMED') {
          return { action: 'return', task: await finishWithEvidence(extractConfirmedOutcome(op)) };
        }
        if (op.status === 'REJECTED') {
          return {
            action: 'return',
            task: await tasks.transitionTask(ctx, task.id, 'failed', {
              haltCode: op.errorCode ?? 'OPERATION_REJECTED',
              haltReason: op.errorMessage ?? `Journaled operation "${opKey}" was rejected.`,
            }),
          };
        }
        // UNKNOWN or PREPARED -> move to reconciling until settled.
        return {
          action: 'return',
          task: await tasks.transitionTask(ctx, task.id, 'reconciling', {
            haltCode: op.errorCode ?? 'OPERATION_OUTCOME_UNKNOWN',
            haltReason: op.errorMessage ?? `Operation "${opKey}" is "${op.status}" and awaits reconciliation.`,
          }),
        };
      };

      const preCheck = await checkJournal();
      if (preCheck.action === 'return') return preCheck.task;

      // 4. Invoke: save checkpoint (`phase: 'invoked'`, `tainted: false`) before calling tools.invoke.
      const invokedState: ProcedureState = {
        format: STATE_FORMAT,
        phase: 'invoked',
        toolName,
        callId,
        opKey,
      };
      await tasks.saveCheckpoint(ctx, run.id, {
        step: 0,
        tainted: false,
        observations: priorObservations,
        executorState: invokedState as unknown as Readonly<Record<string, unknown>>,
      });

      const invokeTool = () =>
        tools.invoke(ctx, {
          toolName,
          args,
          ...(task.goalId !== undefined ? { goalId: task.goalId } : {}),
          ...(task.scopeId !== undefined ? { scopeId: task.scopeId } : {}),
          tainted: false,
          callId,
          opKey,
        });
      let result = await invokeTool();
      // A guard commit that kept losing compare-and-set races to sibling runs (the action budget of a
      // goal several runs share) refused the call before the tool ran: try it again after a short
      // pause; if it keeps losing, put the checkpoint back as it was and requeue the task like any
      // transient refusal. The tool never runs twice: a refused call did not run.
      for (
        let retry = 1;
        retry <= MAX_GUARD_CONFLICT_RETRIES && result.status === 'denied' && result.code === GUARD_COMMIT_CONFLICT;
        retry++
      ) {
        await new Promise((resolve) => setTimeout(resolve, guardConflictPauseMs(task.id, retry)));
        result = await invokeTool();
      }
      if (result.status === 'denied' && result.code === GUARD_COMMIT_CONFLICT) {
        await tasks.saveCheckpoint(ctx, run.id, run.checkpoint);
        const requeues = (task.requeues ?? 0) + 1;
        if (requeues > MAX_TOKEN_REQUEUES) {
          return tasks.transitionTask(ctx, task.id, 'halted', {
            haltCode: HALT_REQUEUE_LIMIT_EXCEEDED,
            haltReason: `Tool "${toolName}" was refused ${requeues} times in a row (limit ${MAX_TOKEN_REQUEUES}): ${result.reason ?? GUARD_COMMIT_CONFLICT}`,
          });
        }
        return tasks.transitionTask(ctx, task.id, 'queued', {
          haltCode: GUARD_COMMIT_CONFLICT,
          ...(result.reason !== undefined ? { haltReason: result.reason } : {}),
          requeues,
        });
      }

      // 5. Handle tool invocation result.
      if ((result.status === 'ok' || result.status === 'require_approval') && result.wait !== undefined) {
        const parkedState: ProcedureState = {
          format: STATE_FORMAT,
          phase: 'parked',
          toolName,
          callId,
          opKey,
        };
        await tasks.saveCheckpoint(ctx, run.id, {
          step: 0,
          tainted: false,
          observations: priorObservations,
          executorState: parkedState as unknown as Readonly<Record<string, unknown>>,
        });
        return tasks.transitionTask(ctx, task.id, 'waiting', { waitingFor: result.wait });
      }

      if (result.status === 'require_approval') {
        return tasks.transitionTask(ctx, task.id, 'halted', {
          haltCode: result.code ?? 'APPROVAL_REQUIRED',
          haltReason: result.reason ?? `Tool "${toolName}" requires approval and opened no wait target.`,
        });
      }

      if (result.status === 'denied') {
        return tasks.transitionTask(ctx, task.id, 'halted', {
          haltCode: result.code ?? 'ACTION_DENIED',
          haltReason: result.reason ?? `Tool "${toolName}" was denied.`,
        });
      }

      if (result.status === 'invalid_args') {
        return tasks.transitionTask(ctx, task.id, 'failed', {
          haltCode: CODE_PROCEDURE_INVALID_ARGS,
          haltReason: result.reason ?? `Arguments for tool "${toolName}" failed validation.`,
        });
      }

      if (result.status === 'quarantined') {
        return tasks.transitionTask(ctx, task.id, 'failed', {
          haltCode: result.code ?? 'ACTION_QUARANTINED',
          haltReason: result.reason ?? `Output from tool "${toolName}" was quarantined.`,
        });
      }

      if (result.status === 'error') {
        if (operations && isJournaledEffect) {
          const op = await operations.getByOpKey(ctx, opKey);
          if (op?.status === 'UNKNOWN' || op?.status === 'PREPARED') {
            return tasks.transitionTask(ctx, task.id, 'reconciling', {
              haltCode: result.code ?? op.errorCode ?? 'OPERATION_OUTCOME_UNKNOWN',
              haltReason: result.reason ?? op.errorMessage ?? `Operation "${opKey}" ended in "${op.status}".`,
            });
          }
          if (op?.status === 'CONFIRMED') {
            return finishWithEvidence(extractConfirmedOutcome(op));
          }
        }
        return tasks.transitionTask(ctx, task.id, 'failed', {
          haltCode: result.code ?? 'TOOL_EXECUTION_ERROR',
          haltReason: result.reason ?? `Tool "${toolName}" failed.`,
        });
      }

      // 6 & 7. Status === 'ok' (without wait): record evidence and complete.
      return finishWithEvidence({
        data: result.data ?? {},
        untrusted: result.untrusted !== false,
        ...(result.fetchedAtMs !== undefined ? { fetchedAtMs: result.fetchedAtMs } : {}),
      });
    };

    const executorPort: ExecutorPort = {
      executeTask,
    };

    return {
      ports: { [EXECUTOR_PORT]: executorPort },
    };
  },
};

export function createProcedureExecutorKit(): KitDefinition {
  return procedureExecutorKit;
}

export default procedureExecutorKit;
