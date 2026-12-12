import {
  ARTIFACT_METADATA_PRODUCED_BY_TOOL,
  ARTIFACTS_CONTRACT,
  ARTIFACTS_PORT,
  type ArtifactsPort,
} from '@neusym/contract-artifacts';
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
  CODE_OPERATION_OUTCOME_UNKNOWN,
  CODE_OPERATION_PARAMS_MISMATCH,
  CODE_OPERATION_REJECTED,
  OPERATIONS_CONTRACT,
  OPERATIONS_PORT,
  type OperationsPort,
} from '@neusym/contract-operations';
import { REDACTOR_CONTRACT, REDACTOR_PORT, type RedactorPort } from '@neusym/contract-redactor';
import {
  CODE_COMPLETION_DENIED,
  TASKS_CONTRACT,
  TASKS_PORT,
  TERMINAL_TASK_STATUSES,
  type RunCheckpoint,
  type RunRecord,
  type TaskRecord,
  type TasksPort,
  type ToolObservation,
} from '@neusym/contract-tasks';
import {
  CODE_ACTION_DENIED,
  CODE_APPROVAL_REQUIRED,
  CODE_OP_KEY_FIELD_MISSING,
  CODE_TOOL_EXECUTION_ERROR,
  businessOpKey,
  selectEvidenceFields,
  TOOLS_CONTRACT,
  TOOLS_PORT,
  type ToolsPort,
} from '@neusym/contract-tools';
import { stableJson, type KitDefinition, type RuntimeContext } from '@neusym/sdk';
import {
  CODE_PROCEDURE_INVALID_ARGS,
  CODE_PROCEDURE_NOT_CONFIGURED,
  CODE_PROCEDURE_TOOL_NOT_FOUND,
  HALT_REQUEUE_LIMIT_EXCEEDED,
  HALT_TOKENS_RESERVED,
  MAX_GUARD_CONFLICT_RETRIES,
  MAX_TOKEN_REQUEUES,
  PROCEDURE_EXECUTOR_KIT,
  RUNNER_UNAVAILABLE_CODE,
  RUNNER_UNAVAILABLE_FIRST_WAIT_MS,
  RUNNER_UNAVAILABLE_MAX_WAIT_MS,
  STATE_FORMAT,
} from './constants.js';
import { extractConfirmedOutcome, guardConflictPauseMs, marksInputTainted, paramsHashOf, parseState } from './helpers.js';
import type { ProcedureState, RequeuedProcedureState } from './types.js';

export {
  CODE_PROCEDURE_INVALID_ARGS,
  CODE_PROCEDURE_NOT_CONFIGURED,
  CODE_PROCEDURE_TOOL_NOT_FOUND,
  PROCEDURE_EXECUTOR_KIT,
  RUNNER_UNAVAILABLE_CODE,
} from './constants.js';

export const procedureExecutorKit: KitDefinition = {
  manifest: PROCEDURE_EXECUTOR_KIT,
  contracts: {
    ports: [
      TASKS_CONTRACT,
      TOOLS_CONTRACT,
      OPERATIONS_CONTRACT,
      ARTIFACTS_CONTRACT,
      REDACTOR_CONTRACT,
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
      const secrets = handles.getPort<RedactorPort>(REDACTOR_PORT);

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

      // Input provenance: a task whose procedureInput was written from tainted context carries a
      // marker (see `marksInputTainted`), and its tool call is tainted from the start, so the
      // `action.authorize` taint guard sees it. A run checkpointed as tainted stays tainted.
      const tainted = run.checkpoint.tainted === true || (task.contextItems ?? []).some(marksInputTainted);

      const args: Record<string, unknown> = task.procedureInput ? { ...task.procedureInput } : {};
      const callId = `proc:${run.id}`;
      // The operation key. A tool that names its business operation (`opKeyFields`) is keyed on it,
      // exactly as the gateway keys it (`businessOpKey`), so a plan retry of the same operation (a new
      // task, a new run) finds the first attempt's journal record instead of doing it again. Any
      // other call is keyed on this run. A resumed run keeps the key it was checkpointed with, so a
      // run started before its tool declared `opKeyFields` still finds its own record.
      const business = parsedState.kind === 'resumed' ? undefined : businessOpKey(toolDesc, args);
      if (business !== undefined && 'missing' in business) {
        return tasks.transitionTask(ctx, task.id, 'failed', {
          haltCode: CODE_OP_KEY_FIELD_MISSING,
          haltReason: `Tool "${toolName}" is keyed on ${business.missing.map((f) => `"${f}"`).join(', ')}, which the task's procedureInput lacks.`,
        });
      }
      const opKey =
        parsedState.kind === 'resumed' ? parsedState.state.opKey : business !== undefined ? business.opKey : callId;
      const priorObservations = [...(run.checkpoint.observations ?? [])];

      /**
       * Puts the task back in the queue on a transient refusal, or halts it past MAX_TOKEN_REQUEUES
       * in a row. The run starts afresh next time (nothing it did is kept as invoked), and the count
       * stays on the run, since the task's own `requeues` is cleared when its run resumes.
       */
      const requeueOrHalt = async (input: {
        readonly haltCode: string;
        readonly haltReason?: string;
        /** Says what happened, for the halt reason ("Procedure step refused"). */
        readonly what: string;
        /** The wait before the task may run again, from the requeue count. */
        readonly waitMs?: (requeues: number) => number;
      }): Promise<TaskRecord> => {
        const requeues = (parsedState.kind === 'fresh' ? (parsedState.requeues ?? 0) : 0) + 1;
        if (requeues > MAX_TOKEN_REQUEUES) {
          return tasks.transitionTask(ctx, task.id, 'halted', {
            haltCode: HALT_REQUEUE_LIMIT_EXCEEDED,
            haltReason: `${input.what} ${requeues} times in a row (limit ${MAX_TOKEN_REQUEUES}): ${input.haltReason ?? input.haltCode}`,
          });
        }
        const requeuedState: RequeuedProcedureState = { format: STATE_FORMAT, phase: 'requeued', requeues };
        await tasks.saveCheckpoint(ctx, run.id, {
          step: 0,
          tainted,
          observations: priorObservations,
          executorState: requeuedState as unknown as Readonly<Record<string, unknown>>,
        });
        const waitMs = input.waitMs?.(requeues);
        return tasks.transitionTask(ctx, task.id, 'queued', {
          haltCode: input.haltCode,
          ...(input.haltReason !== undefined ? { haltReason: input.haltReason } : {}),
          requeues,
          ...(waitMs !== undefined ? { notBefore: new Date(ctx.nowMs() + waitMs).toISOString() } : {}),
        });
      };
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
            return requeueOrHalt({
              haltCode,
              ...(stepGuard.reason !== undefined ? { haltReason: stepGuard.reason } : {}),
              what: 'Procedure step refused',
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
        // The declared evidence fields of a trusted result, recorded only when redaction left them as
        // the tool returned them (as the harness records only fields its context filters kept).
        const evidenceFields = toolDesc.dataContract?.evidenceFields;
        const sourceEvidence = isUntrusted ? undefined : selectEvidenceFields(evidenceFields, outcome.data);
        const evidence = sourceEvidence !== undefined ? selectEvidenceFields(evidenceFields, safeData) : undefined;
        const obs: ToolObservation = {
          ...(evidence !== undefined && stableJson(evidence) === stableJson(sourceEvidence) ? { evidence } : {}),
          id: callId,
          toolName,
          effect: toolDesc.effect,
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
          tainted: tainted || isUntrusted,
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
            metadata: { [ARTIFACT_METADATA_PRODUCED_BY_TOOL]: toolName },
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
          haltCode: completion.code ?? CODE_COMPLETION_DENIED,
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
        // A business key is shared across tasks: a record of the same operation made with other
        // arguments is another call's outcome, never this one's (the gateway refuses that reuse too).
        if (op.toolName !== toolName || op.paramsHash !== paramsHashOf(toolName, args)) {
          return {
            action: 'return',
            task: await tasks.transitionTask(ctx, task.id, 'failed', {
              haltCode: CODE_OPERATION_PARAMS_MISMATCH,
              haltReason: `Operation key "${opKey}" is already recorded for "${op.toolName}" with other arguments.`,
            }),
          };
        }
        if (op.status === 'CONFIRMED') {
          return { action: 'return', task: await finishWithEvidence(extractConfirmedOutcome(op)) };
        }
        if (op.status === 'REJECTED') {
          return {
            action: 'return',
            task: await tasks.transitionTask(ctx, task.id, 'failed', {
              haltCode: op.errorCode ?? CODE_OPERATION_REJECTED,
              haltReason: op.errorMessage ?? `Journaled operation "${opKey}" was rejected.`,
            }),
          };
        }
        // UNKNOWN or PREPARED -> move to reconciling until settled.
        return {
          action: 'return',
          task: await tasks.transitionTask(ctx, task.id, 'reconciling', {
            haltCode: op.errorCode ?? CODE_OPERATION_OUTCOME_UNKNOWN,
            haltReason: op.errorMessage ?? `Operation "${opKey}" is "${op.status}" and awaits reconciliation.`,
          }),
        };
      };

      const preCheck = await checkJournal();
      if (preCheck.action === 'return') return preCheck.task;

      // 4. Invoke: save checkpoint (`phase: 'invoked'`) before calling tools.invoke.
      const invokedState: ProcedureState = {
        format: STATE_FORMAT,
        phase: 'invoked',
        toolName,
        callId,
        opKey,
      };
      await tasks.saveCheckpoint(ctx, run.id, {
        step: 0,
        tainted,
        observations: priorObservations,
        executorState: invokedState as unknown as Readonly<Record<string, unknown>>,
      });

      const invokeTool = () =>
        tools.invoke(ctx, {
          toolName,
          args,
          ...(task.goalId !== undefined ? { goalId: task.goalId } : {}),
          ...(task.scopeId !== undefined ? { scopeId: task.scopeId } : {}),
          tainted,
          callId,
          opKey,
          // A procedure step's tool comes from its template, never from a model.
          modelFree: true,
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
        return requeueOrHalt({
          haltCode: GUARD_COMMIT_CONFLICT,
          ...(result.reason !== undefined ? { haltReason: result.reason } : {}),
          what: `Tool "${toolName}" was refused`,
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
          tainted,
          observations: priorObservations,
          executorState: parkedState as unknown as Readonly<Record<string, unknown>>,
        });
        return tasks.transitionTask(ctx, task.id, 'waiting', { waitingFor: result.wait });
      }

      if (result.status === 'require_approval') {
        return tasks.transitionTask(ctx, task.id, 'halted', {
          haltCode: result.code ?? CODE_APPROVAL_REQUIRED,
          haltReason: result.reason ?? `Tool "${toolName}" requires approval and opened no wait target.`,
        });
      }

      if (result.status === 'denied') {
        return tasks.transitionTask(ctx, task.id, 'halted', {
          haltCode: result.code ?? CODE_ACTION_DENIED,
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
              haltCode: result.code ?? op.errorCode ?? CODE_OPERATION_OUTCOME_UNKNOWN,
              haltReason: result.reason ?? op.errorMessage ?? `Operation "${opKey}" ended in "${op.status}".`,
            });
          }
          if (op?.status === 'CONFIRMED') {
            return finishWithEvidence(extractConfirmedOutcome(op));
          }
        }
        // The runner could not start the step's command (its Docker daemon is down): nothing ran, so
        // there is no outcome to record. The step waits in the queue and runs again, with a growing
        // pause, instead of failing as if its command had (a verify step's retry would rerun the
        // build it judges). Past MAX_TOKEN_REQUEUES it halts. A journaled effect keeps the
        // journal's say (above).
        if (result.code === RUNNER_UNAVAILABLE_CODE && !isJournaledEffect) {
          return requeueOrHalt({
            haltCode: RUNNER_UNAVAILABLE_CODE,
            ...(result.reason !== undefined ? { haltReason: result.reason } : {}),
            what: `Tool "${toolName}" found its runner unavailable`,
            waitMs: (n) => Math.min(RUNNER_UNAVAILABLE_MAX_WAIT_MS, RUNNER_UNAVAILABLE_FIRST_WAIT_MS * 2 ** (n - 1)),
          });
        }
        return tasks.transitionTask(ctx, task.id, 'failed', {
          haltCode: result.code ?? CODE_TOOL_EXECUTION_ERROR,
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
