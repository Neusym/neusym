import assert from 'node:assert/strict';
import {
  EVIDENCE_FIELD_PATH_RE,
  type ActionEffectKind,
  type CaptureLevel,
  type EvidenceFieldCheck,
  type ExecutionMode,
  type ContextItem,
  type EventContract,
  type ExtensionPointContract,
  type JsonSchema,
  type PortContract,
  type RuntimeContext,
  type ToolObservationRequirement,
} from '@neusym/sdk';
import contractJson from '../contract.json' with { type: 'json' };

export type { ToolObservationRequirement };

export const TASKS_PORT = 'tasks@1' as const;

export const TASKS_CONTRACT: PortContract = {
  port: TASKS_PORT,
  kind: 'kit',
  capabilities: contractJson.capabilities,
  description: contractJson.description,
};

/** Guards checked before output is released to callers; run by `completeTask`. */
export const POINT_OUTPUT_RELEASE = 'output.release' as const;
/** Guards checked before a task transitions to completed; run by `completeTask`. */
export const POINT_TASK_COMPLETE = 'task.complete' as const;
export const EVENT_TASK_CHANGED = 'task.changed' as const;
/**
 * Resolves something a waiting task waits for. Published by whatever resolves the wait (approvals,
 * timers, child tasks) and consumed by `tasks@1`, which owns the wait/signal protocol.
 */
export const EVENT_SIGNAL_RESOLVED = 'signal.resolved' as const;

/**
 * Prefix of the signal kinds the host may resolve from outside (`TasksPort.resolveExternalSignal`).
 * A tool that waits for something that happens outside the workspace (a check that finishes
 * elsewhere) parks on `external.<name>`. Every other kind belongs to the kit that resolves it
 * (approvals, reviews, timers, delegations, operations and the rest) and is never resolved from outside.
 */
export const EXTERNAL_SIGNAL_KIND_PREFIX = 'external.' as const;
/** `resolveExternalSignal` input that is malformed (kind, ref, resolution id or task id). */
export const CODE_INVALID_SIGNAL = 'INVALID_SIGNAL' as const;
/** `resolveExternalSignal` for a kind outside `external.*`: a kit owns it. */
export const CODE_SIGNAL_KIND_RESERVED = 'SIGNAL_KIND_RESERVED' as const;
/** `resolveExternalSignal` with a resolution id already recorded for another kind, ref or task. */
export const CODE_SIGNAL_RESOLUTION_MISMATCH = 'SIGNAL_RESOLUTION_MISMATCH' as const;
/** `resolveExternalSignal` called by a kit: only the host resolves signals from outside. */
export const CODE_EXTERNAL_SIGNAL_HOST_ONLY = 'EXTERNAL_SIGNAL_HOST_ONLY' as const;

/**
 * Guard denial code returned on `task.complete` when an external operation for the task has an
 * unresolved (`UNKNOWN` or `PREPARED`) outcome. `tasks@1` `completeTask` transitions a running
 * task to `reconciling` on this code rather than failing or completing it.
 */
export const COMPLETION_NEEDS_RECONCILIATION = 'OPERATION_OUTCOME_UNKNOWN' as const;

/** A task id the tenant has no task for. */
export const CODE_TASK_NOT_FOUND = 'TASK_NOT_FOUND' as const;
/** `runTask` with a context that acts for another actor than the one the task was created for. */
export const CODE_TASK_ACTOR_MISMATCH = 'TASK_ACTOR_MISMATCH' as const;
/** `completeTask` refused: neither an output nor a structured output. */
export const CODE_EMPTY_OUTPUT = 'EMPTY_OUTPUT' as const;
/** `completeTask` refused: an evidence id that is no `ok` observation persisted on the run. */
export const CODE_EVIDENCE_NOT_OBSERVED = 'EVIDENCE_NOT_OBSERVED' as const;
/** `completeTask` refused: structured output that does not match the task's `outputSchema`. */
export const CODE_OUTPUT_SCHEMA_INVALID = 'OUTPUT_SCHEMA_INVALID' as const;
/** `completeTask` refused by a `task.complete` guard that named no code of its own. */
export const CODE_COMPLETION_BLOCKED = 'COMPLETION_BLOCKED' as const;
/** The output refused by an `output.release` guard that named no code of its own (`blocked_output`). */
export const CODE_OUTPUT_BLOCKED = 'OUTPUT_BLOCKED' as const;
/** What an executor halts a task with when `completeTask` refused it without a code. */
export const CODE_COMPLETION_DENIED = 'COMPLETION_DENIED' as const;

/**
 * Context item kind reserved for a task's own prompt, which the executor adds itself. `createTask`
 * refuses context items of this kind or with an id starting `TASK_PROMPT_ITEM_ID_PREFIX`, so no
 * context item can pose as the prompt.
 */
export const TASK_PROMPT_CONTEXT_KIND = 'prompt' as const;
export const TASK_PROMPT_ITEM_ID_PREFIX = 'prompt:' as const;

/**
 * Context item kind of a closed event envelope: what a kit stamped from a delivered event (its id,
 * type, source, time, actor, route, codes), never payload text. Its `content` is a flat object of
 * identifier-like scalars only (see `findUntrustedEnvelopeContent`), so it cannot carry
 * instructions, and `injection-guard` leaves one that passes the check clean. That check, not the
 * producer, is what makes it safe: an item that fails it is tainted wherever it came from.
 */
export const TASK_TRUSTED_ENVELOPE_CONTEXT_KIND = 'trusted_envelope' as const;
export const MAX_ENVELOPE_FIELDS = 24 as const;
export const MAX_ENVELOPE_ARRAY_ITEMS = 32 as const;
/** A string an envelope may hold: 1-128 identifier characters, no whitespace or free text. */
export const ENVELOPE_STRING_RE = /^[A-Za-z0-9._:@/+=,#~-]{1,128}$/;

/** Whether `value` may stand in an envelope: an identifier-like string, a finite number or a boolean. */
export function isEnvelopeScalar(value: unknown): boolean {
  return (
    (typeof value === 'string' && ENVELOPE_STRING_RE.test(value)) ||
    (typeof value === 'number' && Number.isFinite(value)) ||
    typeof value === 'boolean'
  );
}

/**
 * Why `content` is not a closed envelope (empty when it is): it must be a plain object of at most
 * `MAX_ENVELOPE_FIELDS` fields, each an envelope scalar or an array of at most
 * `MAX_ENVELOPE_ARRAY_ITEMS` identifier-like strings. Nested objects and free text are refused.
 */
export function findUntrustedEnvelopeContent(content: unknown): string[] {
  if (content === null || typeof content !== 'object' || Array.isArray(content)) {
    return ['envelope content must be a plain object'];
  }
  const issues: string[] = [];
  const entries = Object.entries(content);
  if (entries.length > MAX_ENVELOPE_FIELDS) issues.push(`envelope has ${entries.length} fields (max ${MAX_ENVELOPE_FIELDS})`);
  for (const [key, value] of entries) {
    if (!ENVELOPE_STRING_RE.test(key)) {
      issues.push(`envelope field name ${JSON.stringify(key.slice(0, 40))} is not an identifier`);
    } else if (Array.isArray(value)) {
      if (value.length > MAX_ENVELOPE_ARRAY_ITEMS) issues.push(`envelope field "${key}" has more than ${MAX_ENVELOPE_ARRAY_ITEMS} items`);
      if (!value.every((v) => typeof v === 'string' && ENVELOPE_STRING_RE.test(v))) {
        issues.push(`envelope field "${key}" holds something other than identifier strings`);
      }
    } else if (!isEnvelopeScalar(value)) {
      issues.push(`envelope field "${key}" is not an identifier-like scalar`);
    }
  }
  return issues;
}

/** Allowed worker role identifiers for per-role queue routing. */
export const WORKER_ROLE_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export const CODE_INVALID_WORKER_ROLE = 'INVALID_WORKER_ROLE' as const;
export const CODE_WORKER_ROLE_NOT_CREATABLE = 'WORKER_ROLE_NOT_CREATABLE' as const;
export const CODE_INVALID_PROCEDURE_INPUT = 'INVALID_PROCEDURE_INPUT' as const;
/** Refused by `runTask` when a trial-marked task reaches a workspace whose level is above `draft`. */
export const CODE_EVAL_TRIAL_LEVEL_DENIED = 'EVAL_TRIAL_LEVEL_DENIED' as const;
/** Refused when a live trial task pins a target version id that does not exist in the store. */
export const CODE_TRIAL_TARGET_NOT_FOUND = 'TRIAL_TARGET_NOT_FOUND' as const;
/**
 * `createTask` refused the rest of its input: an `outputSchema` it cannot enforce, a context item
 * posing as the prompt, a malformed `agentDefId` or `agentDefName`, or both of them.
 */
export const CODE_INVALID_TASK_INPUT = 'INVALID_TASK_INPUT' as const;
/** Largest `procedureInput`, as stable JSON, in bytes. */
export const MAX_PROCEDURE_INPUT_BYTES = 65_536;
/** Longest `agentDefId` `createTask` accepts. */
export const MAX_AGENT_DEF_ID_LENGTH = 128;
/** What an `agentDefName` must look like: an agent definition's name (`<name>` of `<name>@v<n>`). */
export const AGENT_DEF_NAME_RE = /^[A-Za-z0-9._-]{1,64}$/;

/**
 * The codes `createTask` and `checkCreateTask` refuse an input with. The refusal depends only on the
 * input and the tasks kit's configuration, so retrying the same input fails the same way: a producer
 * that gets one should record a failure, not retry.
 */
export const TASK_CREATE_REFUSAL_CODES: readonly string[] = Object.freeze([
  CODE_INVALID_WORKER_ROLE,
  CODE_WORKER_ROLE_NOT_CREATABLE,
  CODE_INVALID_PROCEDURE_INPUT,
  CODE_INVALID_TASK_INPUT,
]);

/**
 * A check this one task's completion must pass, on top of its goal's acceptance criteria (the
 * `task.complete` guards, such as the completion-gate kit, evaluate both). It lets tasks of one goal
 * differ: a plan's verification step can require trusted evidence its build step does not have.
 * The fields mean what they mean on a goal criterion.
 */
export interface TaskAcceptanceCriterion {
  readonly id: string;
  readonly description: string;
  readonly requiredEvidenceKinds?: readonly string[];
  readonly minEvidenceCount?: number;
  /** Every check must hold in one trusted (`trusted: true`) JSON evidence artifact of the task. */
  readonly requiredEvidenceFields?: readonly EvidenceFieldCheck[];
  /** Tool-observation trace checks enforced against persisted run observations. */
  readonly requiredToolObservations?: readonly ToolObservationRequirement[];
}

const MAX_TASK_CRITERIA = 16;
const MAX_TASK_EVIDENCE_FIELD_CHECKS = 16;
const MAX_TASK_TOOL_OBSERVATION_REQS = 16;

/**
 * Why `criteria` is not a valid `acceptanceCriteria` list, or `undefined` when it is. `createTask`
 * refuses an invalid list with `CODE_INVALID_TASK_INPUT`; producers (the planner) check theirs first.
 */
export function describeInvalidTaskCriteria(criteria: unknown): string | undefined {
  if (!Array.isArray(criteria)) return 'acceptanceCriteria must be an array.';
  if (criteria.length > MAX_TASK_CRITERIA) return `acceptanceCriteria cannot have more than ${MAX_TASK_CRITERIA} entries.`;
  const seen = new Set<string>();
  for (const c of criteria as unknown[]) {
    if (c === null || typeof c !== 'object' || Array.isArray(c)) return 'acceptanceCriteria entries must be objects.';
    const crit = c as Record<string, unknown>;
    if (typeof crit.id !== 'string' || crit.id.trim().length === 0 || seen.has(crit.id)) {
      return `acceptanceCriteria must have unique non-empty ids (invalid: "${String(crit.id)}").`;
    }
    seen.add(crit.id);
    if (typeof crit.description !== 'string') return `Criterion "${crit.id}" needs a description string.`;
    for (const key of Object.keys(crit)) {
      if (
        ![
          'id',
          'description',
          'requiredEvidenceKinds',
          'minEvidenceCount',
          'requiredEvidenceFields',
          'requiredToolObservations',
        ].includes(key)
      ) {
        return `Criterion "${crit.id}" has unknown field "${key}".`;
      }
    }
    if (
      crit.requiredEvidenceKinds !== undefined &&
      (!Array.isArray(crit.requiredEvidenceKinds) || crit.requiredEvidenceKinds.some((k) => typeof k !== 'string' || k.length === 0))
    ) {
      return `Criterion "${crit.id}" requiredEvidenceKinds must be an array of non-empty strings.`;
    }
    if (crit.minEvidenceCount !== undefined && (!Number.isInteger(crit.minEvidenceCount) || (crit.minEvidenceCount as number) < 0)) {
      return `Criterion "${crit.id}" minEvidenceCount must be a non-negative integer.`;
    }
    if (crit.requiredEvidenceFields !== undefined) {
      const checks = crit.requiredEvidenceFields;
      if (!Array.isArray(checks) || checks.length > MAX_TASK_EVIDENCE_FIELD_CHECKS) {
        return `Criterion "${crit.id}" requiredEvidenceFields must be an array of at most ${MAX_TASK_EVIDENCE_FIELD_CHECKS} checks.`;
      }
      for (const check of checks as unknown[]) {
        const ch = check as Record<string, unknown> | null;
        if (ch === null || typeof ch !== 'object' || Array.isArray(ch)) {
          return `Criterion "${crit.id}" requiredEvidenceFields entries must be objects.`;
        }
        if (typeof ch.path !== 'string' || !EVIDENCE_FIELD_PATH_RE.test(ch.path)) {
          return `Criterion "${crit.id}" has invalid evidence field path "${String(ch.path)}" (must match ${EVIDENCE_FIELD_PATH_RE}).`;
        }
        const eq = ch.equals;
        if (!(typeof eq === 'string' || typeof eq === 'boolean' || (typeof eq === 'number' && Number.isFinite(eq)))) {
          return `Criterion "${crit.id}" check "${ch.path}" equals must be a string, boolean, or finite number.`;
        }
      }
    }
    if (crit.requiredToolObservations !== undefined) {
      const reqs = crit.requiredToolObservations;
      if (!Array.isArray(reqs) || reqs.length > MAX_TASK_TOOL_OBSERVATION_REQS) {
        return `Criterion "${crit.id}" requiredToolObservations must be an array of at most ${MAX_TASK_TOOL_OBSERVATION_REQS} entries.`;
      }
      for (const item of reqs as unknown[]) {
        const r = item as Record<string, unknown> | null;
        if (r === null || typeof r !== 'object' || Array.isArray(r)) {
          return `Criterion "${crit.id}" requiredToolObservations entries must be objects.`;
        }
        for (const rk of Object.keys(r)) {
          if (!['toolName', 'minCount', 'trustedOnly', 'afterLastMutatingTool', 'mutatingToolNames'].includes(rk)) {
            return `Criterion "${crit.id}" requiredToolObservations entry has unknown field "${rk}".`;
          }
        }
        if (typeof r.toolName !== 'string' || r.toolName.trim().length === 0) {
          return `Criterion "${crit.id}" requiredToolObservations toolName must be a non-empty string.`;
        }
        if (r.minCount !== undefined && (!Number.isInteger(r.minCount) || (r.minCount as number) < 1)) {
          return `Criterion "${crit.id}" requiredToolObservations minCount must be a positive integer.`;
        }
        if (r.trustedOnly !== undefined && typeof r.trustedOnly !== 'boolean') {
          return `Criterion "${crit.id}" requiredToolObservations trustedOnly must be a boolean.`;
        }
        if (r.afterLastMutatingTool !== undefined && typeof r.afterLastMutatingTool !== 'boolean') {
          return `Criterion "${crit.id}" requiredToolObservations afterLastMutatingTool must be a boolean.`;
        }
        if (
          r.mutatingToolNames !== undefined &&
          (!Array.isArray(r.mutatingToolNames) ||
            r.mutatingToolNames.some((n) => typeof n !== 'string' || n.trim().length === 0))
        ) {
          return `Criterion "${crit.id}" requiredToolObservations mutatingToolNames must be an array of non-empty strings.`;
        }
      }
    }
  }
  return undefined;
}

/** True when `err` is a `createTask` input refusal (see `TASK_CREATE_REFUSAL_CODES`). */
export function isTaskCreateRefusal(err: unknown): err is Error & { readonly code: string } {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' && TASK_CREATE_REFUSAL_CODES.includes(code);
}

/** The extension points this contract owns. */
export const TASKS_POINTS: readonly ExtensionPointContract[] =
  contractJson.points as readonly ExtensionPointContract[];
/** The events this contract owns. */
export const TASKS_EVENTS: readonly EventContract[] = contractJson.events as readonly EventContract[];

/**
 * Where a task is. A run that stops short of an answer ends `halted` (stopped on purpose: loop, step
 * budget, kill switch, a refused step) or `failed` (it broke), with the reason in `haltCode`; new
 * executors and guards add codes, never statuses.
 */
export type TaskStatus =
  | 'queued'
  | 'running'
  | 'waiting'
  | 'reconciling'
  | 'completed'
  | 'halted'
  | 'blocked_output'
  | 'failed';

/** All valid task statuses. */
export const TASK_STATUSES: readonly TaskStatus[] = Object.freeze([
  'queued',
  'running',
  'waiting',
  'reconciling',
  'completed',
  'halted',
  'blocked_output',
  'failed',
] as const);

export function isTaskStatus(value: unknown): value is TaskStatus {
  return typeof value === 'string' && (TASK_STATUSES as readonly string[]).includes(value);
}

/** Statuses a task never leaves. */
export const TERMINAL_TASK_STATUSES: ReadonlySet<TaskStatus> = new Set<TaskStatus>([
  'completed',
  'halted',
  'blocked_output',
  'failed',
]);

export function isTerminalTaskStatus(status: TaskStatus): boolean {
  return TERMINAL_TASK_STATUSES.has(status);
}

/**
 * The task state machine every `tasks@1` provider implements (contract review #21): from each status,
 * the statuses a task may move to. Terminal statuses have no way out. `queued` -> `running` starts a
 * run; `running` -> `queued` requeues it (token contention, a lost lease); a signal wakes a `waiting`
 * task back to `queued`; a `reconciling` task goes back to `queued` once its operations settle; the
 * kill switch or a spent budget halts work that has not started or is parked. `completed` is
 * reached only through `completeTask`, and `blocked_output` only when its release guards refuse.
 */
export const TASK_TRANSITIONS: Readonly<Record<TaskStatus, readonly TaskStatus[]>> = Object.freeze({
  queued: Object.freeze(['running', 'halted', 'failed'] as const),
  running: Object.freeze(['queued', 'waiting', 'reconciling', 'completed', 'halted', 'blocked_output', 'failed'] as const),
  waiting: Object.freeze(['queued', 'running', 'halted', 'failed'] as const),
  reconciling: Object.freeze(['queued', 'running', 'halted', 'failed'] as const),
  completed: Object.freeze([] as const),
  halted: Object.freeze([] as const),
  blocked_output: Object.freeze([] as const),
  failed: Object.freeze([] as const),
}) as Readonly<Record<TaskStatus, readonly TaskStatus[]>>;

/** Whether `TASK_TRANSITIONS` allows a task in `from` to move to `to`. */
export function isAllowedTaskTransition(from: TaskStatus, to: TaskStatus): boolean {
  return Object.hasOwn(TASK_TRANSITIONS, from) && TASK_TRANSITIONS[from].includes(to);
}

/**
 * One tool result the run observed. Its `id` is the tool call id, which is what a completion cites
 * as evidence; the result content itself is the matching `tool` message in the checkpoint.
 */
export interface ToolObservation {
  id: string;
  toolName: string;
  /** Declared effect of the tool when recorded (`read` | `draft` | `execute` | `commit`). */
  readonly effect?: ActionEffectKind;
  /** The tool gateway's verdict (`ok`, `denied`, `quarantined`, ...), or `filtered` when context filters dropped it. */
  status: string;
  code?: string;
  /** When the connector fetched the data, if it said. */
  fetchedAtMs?: number;
  untrusted: boolean;
  /** Connector-declared scalar fields from a trusted result that survived context filtering unchanged. */
  evidence?: Readonly<Record<string, string | number | boolean | null>>;
  /** The harness step that made the call. */
  step: number;
}

export interface RunUsageSummary {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly costUsd: number;
  readonly modelCalls: number;
  readonly modelIds?: readonly string[];
}

/**
 * A run's progress. `tasks@1` reads only the envelope (`step`, `tainted`, `observations`); how the
 * executor resumes is its own business, kept in `executorState`.
 */
export interface RunCheckpoint {
  /** Steps the executor has finished. */
  step: number;
  /** Whether untrusted content has entered the run. It never goes back to `false`. */
  tainted: boolean;
  /** Tool results seen so far, in call order: what a completion may cite as evidence. */
  observations?: readonly ToolObservation[];
  /** Cumulative model usage and cost recorded on this run so far. */
  usage?: RunUsageSummary;
  /** Run manifest pinned for this run. */
  manifestId?: string;
  /** Agent definition pinned for this run, when loaded from `agent_defs`. */
  agentDefId?: string;
  /** Release id pinned for this run, when executed under an active release. */
  releaseId?: string;
  /**
   * The executor's resume state (for example its conversation), plain JSON. Opaque to `tasks@1` and
   * to every other reader. An executor marks its state with its own format and refuses to resume
   * from state it does not recognise.
   */
  executorState?: Readonly<Record<string, unknown>>;
}

export type EvalTrialTargetKind = 'agent_def' | 'skill' | 'rule_table' | 'model_route' | 'constraint_set';

export type TaskUrgency = 'low' | 'normal' | 'high' | 'critical';

export const TASK_URGENCIES: readonly TaskUrgency[] = Object.freeze([
  'low',
  'normal',
  'high',
  'critical',
] as const);

export interface EvalTrialTargetRef {
  readonly kind: EvalTrialTargetKind;
  readonly id: string;
}

/**
 * Trial marker set at creation on tasks started by `evals@1` live sandbox trials (inherited by
 * child tasks). Excludes the run from default diagnostics/proposals views and prevents workspaces
 * above level `draft` from executing the task (`EVAL_TRIAL_LEVEL_DENIED`).
 */
export interface EvalTrialRef {
  readonly evalRunId: string;
  readonly caseId: string;
  readonly attempt: number;
  readonly arm?: 'candidate' | 'baseline';
  /** Candidate or baseline non-agent version pinned exclusively for this trial task (immutable once set). */
  readonly target?: EvalTrialTargetRef;
}

/** An answer released to people but not accepted as a task's completion (`TaskRecord.refusedAnswer`). */
export interface RefusedAnswer {
  readonly output?: string;
  readonly structuredOutput?: unknown;
  /** The refusing guard's code and reason. */
  readonly code: string;
  readonly reason: string;
  /** When it was refused (ISO-8601). */
  readonly at: string;
}

export interface TaskRecord {
  id: string;
  tenantId: string;
  status: TaskStatus;
  prompt: string;
  contextItems: readonly ContextItem[];
  goalId?: string;
  scopeId?: string;
  /** The exact agent definition (`<name>@v<n>`) every run of the task uses. */
  agentDefId?: string;
  /**
   * The agent the task asks for by name: each run, when it starts, uses that name's active
   * definition, or the candidate of a canary that takes the task (`releases@1`), and pins it in its
   * run manifest, so a promotion reaches the next task that names it. A task names an agent by
   * `agentDefId` or by `agentDefName`, never both; an evaluation trial always pins an exact id.
   */
  agentDefName?: string;
  /** The worker role that runs the task. Set once; a task never changes role. */
  workerRole?: string;
  /** Optional explicit scheduling priority (`0..100`, higher runs first). */
  priority?: number;
  /** Optional semantic urgency mapped to queue priority by `worker-pool`. */
  urgency?: TaskUrgency;
  /**
   * Structured input the task's executor reads (tool arguments for a procedure, a session source
   * for a CLI run). Plain JSON. Supplied by the creator, never by a model.
   */
  procedureInput?: Readonly<Record<string, unknown>>;
  activeRunId?: string;
  output?: string;
  structuredOutput?: unknown;
  haltReason?: string;
  haltCode?: string;
  /**
   * The last answer that passed the `output.release` guards but was refused as the task's completion
   * by a `task.complete` guard, and why. It is what the agent said about work that does not meet the
   * task's checks, for a person to read next to `haltReason`: never the task's result. Written only by
   * `completeTask`, and dropped when the task completes.
   */
  refusedAnswer?: RefusedAnswer;
  /**
   * What a `waiting` task waits for. A `signal.resolved` with the same kind and ref (and task id, if it
   * names one) wakes it: it goes back to `queued`, keeping its open run, and is resumed from there.
   */
  waitingFor?: { kind: string; ref: string };
  /**
   * The signal that last woke the task, so its run can see the outcome (an approval's answer), and
   * `resolvedBy`, the actor the `signal.resolved` was committed for (the approver). The resolver is
   * on the record only: the woken run still acts for the task's own `actorId`. `resolutionId` names
   * the resolution (the `signal.resolved` event id), so a second resolution of the same kind and ref
   * reads as new. One resolution wakes a task once: a later park on the same kind and ref waits for
   * a new one.
   */
  signal?: { kind: string; ref: string; outcome?: string; resolvedBy?: string; resolutionId?: string };
  /**
   * The task's place in its event chain, kept the first time it waits: an event chain anchor of the
   * tasks provider, and the depth it was made at. Each wake continues from there, not from below the
   * event that woke it, so a task may wait any number of times without nearing the event depth limit.
   */
  chain?: { anchorId: string; depth: number };
  /**
   * How many times in a row the executor put the running task back in the queue on a transient
   * refusal (`running` -> `queued` with a `haltCode`, such as `TOKENS_RESERVED`), as it counted
   * them. Set only while the task is queued that way; a worker backs off longer each time.
   */
  requeues?: number;
  /**
   * The earliest time (ISO-8601) the task should run again, when its executor put it back in the
   * queue until then (a model provider's limit that resets at a known time). Set only while the task
   * is queued that way; a worker pool leases it no earlier, however far off it is.
   */
  notBefore?: string;
  /**
   * The actor the task was created for (from the creating context). Every run acts for this actor,
   * whoever resumes it: a worker running a task woken by someone else's `signal.resolved` acts for
   * the requester, never for the resolver, and `runTask` refuses a context for another actor
   * (`TASK_ACTOR_MISMATCH`).
   */
  actorId?: string;
  /**
   * JSON Schema (the subset `@neusym/sdk` `validateJsonValue` enforces) the structured output must
   * match. When set, `completeTask` refuses a completion without matching `structuredOutput`.
   */
  outputSchema?: JsonSchema;
  /** Checks this task's completion must pass besides its goal's (see `TaskAcceptanceCriterion`). */
  acceptanceCriteria?: readonly TaskAcceptanceCriterion[];
  /** Evidence the completion cited (tool call ids of observations in the run). */
  evidenceIds?: readonly string[];
  /**
   * The session the task was created in (from the creating context). Every run of the task, however
   * it is resumed, continues this session, so the task reads back from start to end as one session.
   */
  sessionId?: string;
  /**
   * The capture the task was created with, when below `content`. Every run of the task captures at
   * most this, whoever resumes it.
   */
  capture?: CaptureLevel;
  /**
   * The mode the task was created in, when not `live` (an `evals` replay is `shadow`). Every run of
   * the task runs in this mode, whoever resumes it, so a replay task resumed by a live caller still
   * has its tool calls answered from the recording and never reaches a live tool.
   */
  mode?: ExecutionMode;
  /** Live sandbox evaluation trial marker (set once at creation, inherited by children). */
  readonly evalTrial?: EvalTrialRef;
  createdAt: string;
  updatedAt: string;
}

export interface RunRecord {
  id: string;
  taskId: string;
  tenantId: string;
  status: 'running' | 'completed' | 'halted' | 'failed';
  checkpoint: RunCheckpoint;
  /**
   * Fence epoch of the latest `runTask` that claimed this run. Writes from an older claim are
   * refused, so two executors can never both advance one run.
   */
  claimEpoch?: number;
  createdAt: string;
  updatedAt: string;
}

export interface CreateTaskInput {
  id?: string;
  prompt: string;
  contextItems?: readonly ContextItem[];
  goalId?: string;
  scopeId?: string;
  /** The exact agent definition (`<name>@v<n>`) every run of the task uses. */
  agentDefId?: string;
  /**
   * The agent the task asks for by name: each run, when it starts, uses that name's active
   * definition, or the candidate of a canary that takes the task (`releases@1`), and pins it in its
   * run manifest, so a promotion reaches the next task that names it. A task names an agent by
   * `agentDefId` or by `agentDefName`, never both; an evaluation trial always pins an exact id.
   */
  agentDefName?: string;
  /** The worker role that runs the task. Set once; a task never changes role. */
  workerRole?: string;
  /** Optional explicit scheduling priority (`0..100`, higher runs first). */
  priority?: number;
  /** Optional semantic urgency mapped to queue priority by `worker-pool`. */
  urgency?: TaskUrgency;
  /**
   * Structured input the task's executor reads (tool arguments for a procedure, a session source
   * for a CLI run). Plain JSON. Supplied by the creator, never by a model.
   */
  procedureInput?: Readonly<Record<string, unknown>>;
  /** See `TaskRecord.outputSchema`. A schema using keywords that cannot be enforced is refused. */
  outputSchema?: JsonSchema;
  /** See `TaskRecord.acceptanceCriteria`. An invalid list is refused (`CODE_INVALID_TASK_INPUT`). */
  acceptanceCriteria?: readonly TaskAcceptanceCriterion[];
  /** Optional live sandbox evaluation trial marker (immutable once set). */
  evalTrial?: EvalTrialRef;
}

export interface CompleteTaskPayload {
  output?: string;
  structuredOutput?: unknown;
  evidenceIds?: readonly string[];
  /**
   * The run's last checkpoint (for example with the final assistant message). Written in the same
   * commit as the completion, so a restart never finds a finished answer in a still-running run.
   * Persisted `observations` and `tainted: true` are preserved and cannot be forged or cleared here.
   */
  finalCheckpoint?: RunCheckpoint;
}

export interface CompleteTaskResult {
  completed: boolean;
  /**
   * The task after the call: `completed`; `blocked_output` when release was refused; `reconciling`
   * when a `task.complete` guard denied with `COMPLETION_NEEDS_RECONCILIATION`; else still `running`,
   * holding the answer a `task.complete` guard refused (`refusedAnswer`).
   */
  task: TaskRecord;
  reason?: string;
  code?: string;
}

export interface OutputReleaseInput {
  readonly taskId?: string;
  readonly runId?: string;
  readonly text: string;
  readonly structured?: unknown;
  /** Whether untrusted content entered the run that produced this output. */
  readonly tainted?: boolean;
}

export interface TaskCompleteInput {
  readonly taskId: string;
  readonly goalId?: string;
  readonly output?: string;
  readonly structuredOutput?: unknown;
  readonly evidenceIds: readonly string[];
  /** Persisted run observations populated by `tasks@1.completeTask` (never caller-forged). */
  readonly observations?: readonly ToolObservation[];
  /** The task's own acceptance criteria, checked besides its goal's. */
  readonly acceptanceCriteria?: readonly TaskAcceptanceCriterion[];
}

export interface TaskChangedPayload {
  readonly taskId: string;
  readonly status: TaskStatus;
  readonly runId?: string;
  readonly haltCode?: string;
  /** The task's goal, if it has one (with `scopeId` and `taskId`, what `budgetScopeFor` charges the task to). */
  readonly goalId?: string;
  readonly scopeId?: string;
  /** For display only; worker-pool routes from the persisted task record. */
  readonly workerRole?: string;
  /** Present when the task belongs to a live sandbox evaluation trial run. */
  readonly evalRunId?: string;
}

export interface SignalResolvedPayload {
  readonly kind: string;
  readonly ref: string;
  readonly taskId?: string;
  readonly outcome?: string;
  /**
   * The signal was resolved by time passing (a timer fired, an approval expired), not by a person's
   * decision (contract review #19). The event still acts for the actor whose work it continues, but
   * no one is recorded as its resolver (`TaskRecord.signal.resolvedBy`).
   */
  readonly byClock?: boolean;
}

export interface ResolveExternalSignalInput {
  /** `external.<name>` (`EXTERNAL_SIGNAL_KIND_PREFIX`). */
  readonly kind: string;
  /** What the waiting task waits for, as its tool named it (`waitingFor.ref`). */
  readonly ref: string;
  /** The caller's id for this resolution: the same id again publishes nothing (idempotent). */
  readonly resolutionId: string;
  /** Wake only this task, if it waits on `kind` and `ref`; otherwise every task that does. */
  readonly taskId?: string;
}

export interface ResolveExternalSignalResult {
  readonly kind: string;
  readonly ref: string;
  readonly resolutionId: string;
  readonly taskId?: string;
  /** True when the resolution id was already recorded for this signal: nothing was published again. */
  readonly duplicate: boolean;
}

export type TaskExecutorFn = (ctx: RuntimeContext, task: TaskRecord, run: RunRecord) => Promise<TaskRecord>;

export interface PruneTasksOptions {
  /** Delete terminal tasks (and their runs/checkpoints) last updated more than this many days ago. */
  olderThanDays?: number;
  /** Delete terminal tasks (and their runs/checkpoints) strictly older than this ISO-8601 timestamp (`updatedAt < beforeIso`). */
  beforeIso?: string;
}

export interface PruneTasksResult {
  /** Cutoff timestamp used (`updatedAt < before`). */
  readonly before: string;
  /** Terminal tasks deleted for this tenant. */
  readonly removedTasks: number;
  /** Run/checkpoint records deleted alongside those tasks. */
  readonly removedRuns: number;
  /** Tasks still kept for this tenant (active tasks plus newer terminal tasks). */
  readonly keptTasks: number;
}

export interface ListTasksFilter {
  readonly status?: TaskStatus;
  readonly goalId?: string;
  readonly workerRole?: string;
  readonly actorId?: string;
  /** When true, includes live sandbox trial tasks (`evalTrial !== undefined`); defaults to false. */
  readonly includeTrials?: boolean;
  /**
   * When true, includes tasks created in a non-live mode (an `evals` replay of a held-out case is
   * `shadow`); defaults to false, so a held-out case's prompt never shows up in a task listing.
   */
  readonly includeShadow?: boolean;
  /** Maximum records returned (defaults to 50, capped at 200), ordered by descending `id`. */
  readonly limit?: number;
  /** Keyset cursor: returns only tasks with `id < afterId` in descending `id` order. */
  readonly afterId?: string;
}

export interface TasksPort {
  /**
   * Creates a queued task. An `id` that already names a task is refused with a `CAS_CONFLICT`-coded
   * error and the existing task is left as it is: producers (intake, planner) rely on that to make a
   * redelivered create idempotent (contract review #21).
   */
  createTask(ctx: RuntimeContext, input: CreateTaskInput): Promise<TaskRecord>;
  /**
   * Runs every input check `createTask` runs, writing nothing, and rejects with the same coded
   * refusal (`TASK_CREATE_REFUSAL_CODES`). Producers that write their own records before creating a
   * task (intake, delegation, planner) call it first, so a refused input never leaves a record
   * pointing at a task that can never exist.
   */
  checkCreateTask(ctx: RuntimeContext, input: CreateTaskInput): Promise<void>;
  getTask(ctx: RuntimeContext, taskId: string): Promise<TaskRecord | undefined>;
  /** Lists tenant tasks in descending `id` order with optional status, goal, role, actor, and keyset filters. */
  listTasks?(ctx: RuntimeContext, filter?: ListTasksFilter): Promise<readonly TaskRecord[]>;
  getRun(ctx: RuntimeContext, runId: string): Promise<RunRecord | undefined>;
  getLatestRunForTask(ctx: RuntimeContext, taskId: string): Promise<RunRecord | undefined>;
  /**
   * Persists a run's checkpoint. Only the executor currently running the run (inside `runTask`) may
   * write it, and only while the run is `running`; anything else throws.
   */
  saveCheckpoint(ctx: RuntimeContext, runId: string, checkpoint: RunCheckpoint): Promise<RunRecord>;
  /**
   * Moves a task along the task state machine. Illegal moves throw (terminal states never change),
   * and `completed` is not accepted here: completion goes through `completeTask` so the
   * `output.release` and `task.complete` guards always run. Output is never stored here either.
   * `requeues` (a non-negative integer) and `notBefore` (an ISO-8601 time) are accepted only with
   * `queued`.
   */
  transitionTask(
    ctx: RuntimeContext,
    taskId: string,
    status: TaskStatus,
    patch?: Partial<Pick<TaskRecord, 'haltReason' | 'haltCode' | 'waitingFor' | 'requeues' | 'notBefore'>>
  ): Promise<TaskRecord>;
  /**
   * The only way to finish a task with an answer. Refuses an empty answer, structured output that
   * does not match the task's `outputSchema`, evidence ids not persisted as `ok` observations on
   * the run, and anything the `task.complete` guards deny (the task stays `running`, except that a
   * `COMPLETION_NEEDS_RECONCILIATION` denial moves it to `reconciling`). Output the
   * `output.release` guards refuse moves the task to `blocked_output`.
   */
  completeTask(ctx: RuntimeContext, taskId: string, payload: CompleteTaskPayload): Promise<CompleteTaskResult>;
  /**
   * Registers the loop that runs or resumes a task, for hosts without an `executor@1` provider.
   * Throws if an executor is already registered.
   *
   * @hostSetup Called by the host while it wires the workspace, not per tenant.
   */
  registerExecutor(executor: TaskExecutorFn): void;
  /**
   * Runs a queued task or resumes an interrupted running task cleanly from its last persisted checkpoint.
   * Concurrent calls for one task share a single execution.
   */
  runTask(ctx: RuntimeContext, taskId: string): Promise<TaskRecord>;
  /**
   * Deletes terminal tasks (and their runs/checkpoints) for this tenant last updated before the
   * cutoff. Non-terminal tasks (`queued`, `running`, `waiting`, `reconciling`) are never deleted.
   */
  pruneTasks?(ctx: RuntimeContext, options: PruneTasksOptions): Promise<PruneTasksResult>;
  /**
   * Wakes the tasks waiting on an `external.*` signal: publishes `signal.resolved` for `kind` and
   * `ref` (and `taskId`), once per `resolutionId`. The signal carries no outcome, so the woken run
   * learns nothing from it and reads the real state again (a woken procedure step calls its tool
   * again). The caller is recorded as the resolver. Only the host may call it (an operator route, a
   * host-side adapter): a kit's call is refused (`EXTERNAL_SIGNAL_HOST_ONLY`), as is any kind
   * outside `external.*` (`SIGNAL_KIND_RESERVED`) and a resolution id reused for another signal
   * (`SIGNAL_RESOLUTION_MISMATCH`).
   */
  resolveExternalSignal?(ctx: RuntimeContext, input: ResolveExternalSignalInput): Promise<ResolveExternalSignalResult>;
  /**
   * Halts every non-terminal task (`queued`, `running`, `waiting`, `reconciling`) of this tenant
   * belonging to live sandbox trial `evalRunId` (top-level attempts and any spawned/delegated
   * sub-tasks), fencing active runs so they stop immediately. Returns halted task ids.
   */
  haltTrialTasks?(
    ctx: RuntimeContext,
    evalRunId: string,
    halt: { readonly haltCode: string; readonly haltReason: string }
  ): Promise<readonly string[]>;
}

export interface TasksContractFixture {
  tasks: TasksPort;
  ctx: RuntimeContext;
  cleanup?: () => Promise<void> | void;
}

export type TasksContractFixtureBuilder = () => Promise<TasksContractFixture> | TasksContractFixture;

export interface TasksContractCase {
  name: string;
  run(): Promise<void>;
}

export function buildTasksContractCases(
  createFixture: TasksContractFixtureBuilder
): readonly TasksContractCase[] {
  const withFixture = async (body: (f: TasksContractFixture) => Promise<void>): Promise<void> => {
    const fixture = await createFixture();
    try {
      await body(fixture);
    } finally {
      await fixture.cleanup?.();
    }
  };

  return [
    {
      name: 'creates tasks, runs registered executor, persists checkpoints, and resumes in-flight runs',
      run: () =>
        withFixture(async ({ tasks, ctx }) => {
          const created = await tasks.createTask(ctx, { prompt: 'Run test' });
          assert.equal(created.status, 'queued');
          assert.equal((await tasks.getTask(ctx, created.id))?.prompt, 'Run test');

          // Fails if no executor registered yet
          await assert.rejects(() => tasks.runTask(ctx, created.id));

          let seenRunIds: string[] = [];
          tasks.registerExecutor(async (runCtx, task, run) => {
            seenRunIds.push(run.id);
            if (run.checkpoint.step === 0) {
              await tasks.saveCheckpoint(runCtx, run.id, {
                step: 1,
                tainted: false,
                executorState: { format: 'contract-test/1', prompt: task.prompt },
              });
              throw new Error('INTERRUPTED');
            }
            // The executor's own state comes back untouched on resume.
            assert.deepEqual(run.checkpoint.executorState, { format: 'contract-test/1', prompt: task.prompt });
            const done = await tasks.completeTask(runCtx, task.id, { output: `resumed@${run.checkpoint.step}` });
            assert.equal(done.completed, true);
            return done.task;
          });

          await assert.rejects(() => tasks.runTask(ctx, created.id), /INTERRUPTED/);
          const resumed = await tasks.runTask(ctx, created.id);
          assert.equal(resumed.status, 'completed');
          assert.equal(resumed.output, 'resumed@1');
          assert.equal(seenRunIds.length, 2);
          assert.equal(seenRunIds[0], seenRunIds[1]);
          assert.equal((await tasks.getLatestRunForTask(ctx, created.id))?.status, 'completed');
        }),
    },
    {
      name: 'enforces the task state machine and refuses direct transition to completed',
      run: () =>
        withFixture(async ({ tasks, ctx }) => {
          const task = await tasks.createTask(ctx, { prompt: 'State machine test' });
          await assert.rejects(() => tasks.transitionTask(ctx, task.id, 'completed'), /completeTask/);
          await assert.rejects(() => tasks.completeTask(ctx, task.id, { output: 'too early' }), /Illegal/);

          await tasks.transitionTask(ctx, task.id, 'running');
          const res = await tasks.completeTask(ctx, task.id, { output: 'ok' });
          assert.equal(res.completed, true);
          assert.equal(res.task.status, 'completed');

          // Terminal states cannot transition
          await assert.rejects(() => tasks.transitionTask(ctx, task.id, 'running'), /Illegal/);
          await assert.rejects(() => tasks.transitionTask(ctx, task.id, 'failed'), /Illegal/);
        }),
    },
    {
      name: 'stores output only through completeTask, and refuses an empty answer',
      run: () =>
        withFixture(async ({ tasks, ctx }) => {
          const task = await tasks.createTask(ctx, { prompt: 'Output door test' });
          await tasks.transitionTask(ctx, task.id, 'running');
          await assert.rejects(
            () => tasks.transitionTask(ctx, task.id, 'failed', { output: 'smuggled' } as never),
            /output/
          );

          const empty = await tasks.completeTask(ctx, task.id, { output: '   ' });
          assert.equal(empty.completed, false);
          assert.equal(empty.code, CODE_EMPTY_OUTPUT);
          assert.equal((await tasks.getTask(ctx, task.id))?.status, 'running');

          // Citing evidence when no run observed anything is refused.
          const unverified = await tasks.completeTask(ctx, task.id, { output: 'claimed', evidenceIds: ['tc-1'] });
          assert.equal(unverified.completed, false);
          assert.equal(unverified.code, CODE_EVIDENCE_NOT_OBSERVED);

          const done = await tasks.completeTask(ctx, task.id, { output: 'real answer' });
          assert.equal(done.completed, true);
          assert.equal(done.task.output, 'real answer');
        }),
    },
    {
      name: 'verifies cited evidence strictly against persisted run observations and keeps observations and taint intact',
      run: () =>
        withFixture(async ({ tasks, ctx }) => {
          const task = await tasks.createTask(ctx, { prompt: 'Evidence check test' });
          tasks.registerExecutor(async (runCtx, t, run) => {
            await tasks.saveCheckpoint(runCtx, run.id, {
              ...run.checkpoint,
              step: 1,
              tainted: true,
              observations: [
                { id: 'tc-ok', toolName: 'inspect', status: 'ok', untrusted: false, step: 0 },
                { id: 'tc-drop', toolName: 'inspect', status: 'filtered', untrusted: true, step: 0 },
              ],
            });

            // Caller-supplied finalCheckpoint cannot forge an observation or clear taint.
            const forged = await tasks.completeTask(runCtx, t.id, {
              output: 'forged evidence',
              evidenceIds: ['tc-forged'],
              finalCheckpoint: {
                ...run.checkpoint,
                step: 2,
                tainted: false,
                observations: [{ id: 'tc-forged', toolName: 'inspect', status: 'ok', untrusted: false, step: 0 }],
              },
            });
            assert.equal(forged.completed, false);
            assert.equal(forged.code, CODE_EVIDENCE_NOT_OBSERVED);

            const filtered = await tasks.completeTask(runCtx, t.id, {
              output: 'filtered evidence',
              evidenceIds: ['tc-drop'],
            });
            assert.equal(filtered.completed, false);
            assert.equal(filtered.code, CODE_EVIDENCE_NOT_OBSERVED);

            const done = await tasks.completeTask(runCtx, t.id, {
              output: 'verified answer',
              // Citing an observation twice records it once (review #50).
              evidenceIds: ['tc-ok', 'tc-ok'],
              finalCheckpoint: {
                ...run.checkpoint,
                step: 2,
                tainted: false,
                observations: [],
              },
            });
            assert.equal(done.completed, true);
            return done.task;
          });

          const done = await tasks.runTask(ctx, task.id);
          assert.equal(done.status, 'completed');
          assert.deepEqual(done.evidenceIds, ['tc-ok']);
          const run = await tasks.getLatestRunForTask(ctx, task.id);
          assert.equal(run?.checkpoint.tainted, true);
          assert.deepEqual(
            run?.checkpoint.observations?.map((o) => o.id),
            ['tc-ok', 'tc-drop']
          );
        }),
    },
    {
      name: 'checks structured output against the task outputSchema and refuses schemas it cannot enforce',
      run: () =>
        withFixture(async ({ tasks, ctx }) => {
          await assert.rejects(
            () =>
              tasks.createTask(ctx, {
                prompt: 'p',
                outputSchema: { allOf: [{ type: 'string' }, { minLength: 1 }] },
              }),
            /allOf/
          );

          const task = await tasks.createTask(ctx, {
            prompt: 'Report the item status',
            outputSchema: {
              type: 'object',
              required: ['status'],
              properties: { status: { type: 'string', enum: ['ok', 'broken'] } },
              additionalProperties: false,
            },
          });
          await tasks.transitionTask(ctx, task.id, 'running');

          const missing = await tasks.completeTask(ctx, task.id, { output: 'it is ok' });
          assert.equal(missing.completed, false);
          assert.equal(missing.code, CODE_OUTPUT_SCHEMA_INVALID);

          const wrong = await tasks.completeTask(ctx, task.id, { structuredOutput: { status: 'fine' } });
          assert.equal(wrong.completed, false);
          assert.equal(wrong.code, CODE_OUTPUT_SCHEMA_INVALID);
          assert.equal((await tasks.getTask(ctx, task.id))?.structuredOutput, undefined);

          const ok = await tasks.completeTask(ctx, task.id, { structuredOutput: { status: 'ok' } });
          assert.equal(ok.completed, true);
          assert.deepEqual(ok.task.structuredOutput, { status: 'ok' });
        }),
    },
    {
      name: 'writes the final checkpoint in the same commit as the completion',
      run: () =>
        withFixture(async ({ tasks, ctx }) => {
          const task = await tasks.createTask(ctx, { prompt: 'Finalize test' });
          tasks.registerExecutor(async (runCtx, t, run) => {
            const finalCheckpoint: RunCheckpoint = {
              ...run.checkpoint,
              step: run.checkpoint.step + 1,
              executorState: { format: 'contract-test/1', lastAnswer: 'final answer', prompt: t.prompt },
            };
            const done = await tasks.completeTask(runCtx, t.id, { output: 'final answer', finalCheckpoint });
            assert.equal(done.completed, true);
            return done.task;
          });
          const done = await tasks.runTask(ctx, task.id);
          assert.equal(done.status, 'completed');
          const run = await tasks.getLatestRunForTask(ctx, task.id);
          assert.equal(run?.status, 'completed');
          assert.equal(run?.checkpoint.step, 1);
          assert.equal(run?.checkpoint.executorState?.lastAnswer, 'final answer');
        }),
    },
    {
      name: 'refuses a second executor, and checkpoints outside the running execution',
      run: () =>
        withFixture(async ({ tasks, ctx }) => {
          let finishedRunId: string | undefined;
          tasks.registerExecutor(async (runCtx, t, run) => {
            finishedRunId = run.id;
            const done = await tasks.completeTask(runCtx, t.id, { output: 'done' });
            return done.task;
          });
          assert.throws(() => tasks.registerExecutor(async (_c, t) => t), /already registered/);

          const task = await tasks.createTask(ctx, { prompt: 'Checkpoint door test' });
          await tasks.runTask(ctx, task.id);
          const blank: RunCheckpoint = { step: 9, tainted: false };
          await assert.rejects(() => tasks.saveCheckpoint(ctx, finishedRunId!, blank));
          assert.equal((await tasks.getRun(ctx, finishedRunId!))?.checkpoint.step, 0);
        }),
    },
    {
      name: 'contract review #21: the running execution checkpoints its run, and a finished run\'s checkpoint is final',
      run: () =>
        withFixture(async ({ tasks, ctx }) => {
          let runId: string | undefined;
          let midRunStep: number | undefined;
          tasks.registerExecutor(async (runCtx, t, run) => {
            runId = run.id;
            await tasks.saveCheckpoint(runCtx, run.id, { step: 3, tainted: false });
            midRunStep = (await tasks.getRun(runCtx, run.id))?.checkpoint.step;
            return (await tasks.completeTask(runCtx, t.id, { output: 'done' })).task;
          });
          const task = await tasks.createTask(ctx, { prompt: 'Live checkpoint test' });
          await tasks.runTask(ctx, task.id);
          assert.equal(midRunStep, 3, 'a checkpoint written while the run executes is stored');
          await assert.rejects(() => tasks.saveCheckpoint(ctx, runId!, { step: 9, tainted: false }));
          assert.equal((await tasks.getRun(ctx, runId!))?.checkpoint.step, 3);
        }),
    },
    {
      name: 'contract review #21: allows exactly the moves TASK_TRANSITIONS lists',
      run: () =>
        withFixture(async ({ tasks, ctx }) => {
          const targets: readonly TaskStatus[] = ['queued', 'running', 'waiting', 'reconciling', 'halted', 'failed'];
          let n = 0;
          const move = (taskId: string, to: TaskStatus) =>
            tasks.transitionTask(
              ctx,
              taskId,
              to,
              to === 'waiting' ? { waitingFor: { kind: 'contract-suite', ref: `ref-${taskId}` } } : {}
            );
          /** A fresh task moved along a legal path to `status`. */
          const reach = async (status: TaskStatus): Promise<string> => {
            const t = await tasks.createTask(ctx, { prompt: `Edge test ${++n}` });
            if (status === 'queued') return t.id;
            await move(t.id, 'running');
            if (status !== 'running') await move(t.id, status);
            return t.id;
          };
          for (const from of ['queued', 'running', 'waiting', 'reconciling', 'halted', 'failed'] as const) {
            for (const to of targets) {
              const id = await reach(from);
              if (isAllowedTaskTransition(from, to)) {
                const moved = await move(id, to);
                assert.equal(moved.status, to, `${from} -> ${to} is allowed`);
              } else {
                await assert.rejects(() => move(id, to), `${from} -> ${to} must be refused`);
                assert.equal((await tasks.getTask(ctx, id))?.status, from, `${from} -> ${to} changed nothing`);
              }
            }
          }
        }),
    },
    {
      name: 'contract review #21: refuses a second task under an existing id with CAS_CONFLICT, leaving the first intact',
      run: () =>
        withFixture(async ({ tasks, ctx }) => {
          const first = await tasks.createTask(ctx, { id: 'task-fixed-id', prompt: 'Original' });
          await tasks.transitionTask(ctx, first.id, 'running');
          await assert.rejects(
            () => tasks.createTask(ctx, { id: 'task-fixed-id', prompt: 'Replacement' }),
            (err: unknown) => (err as { code?: unknown }).code === 'CAS_CONFLICT'
          );
          const kept = await tasks.getTask(ctx, 'task-fixed-id');
          assert.equal(kept?.prompt, 'Original');
          assert.equal(kept?.status, 'running');
        }),
    },
    {
      name: 'shares one execution between concurrent runTask calls for the same task',
      run: () =>
        withFixture(async ({ tasks, ctx }) => {
          let executions = 0;
          let release!: () => void;
          const gate = new Promise<void>((resolve) => {
            release = resolve;
          });
          tasks.registerExecutor(async (runCtx, t) => {
            executions++;
            await gate;
            const done = await tasks.completeTask(runCtx, t.id, { output: `run ${executions}` });
            return done.task;
          });
          const task = await tasks.createTask(ctx, { prompt: 'Concurrency test' });
          const first = tasks.runTask(ctx, task.id);
          const second = tasks.runTask(ctx, task.id);
          release();
          const [a, b] = await Promise.all([first, second]);
          assert.equal(executions, 1);
          assert.equal(a.status, 'completed');
          assert.equal(b.output, a.output);
          assert.equal((await tasks.getLatestRunForTask(ctx, task.id))?.checkpoint.step, 0);
        }),
    },
    {
      name: 'validates and stores workerRole and procedureInput on createTask',
      run: () =>
        withFixture(async ({ tasks, ctx }) => {
          const ok = await tasks.createTask(ctx, {
            prompt: 'Routed task',
            workerRole: 'worker.v1-a_2',
            procedureInput: { target: 'demo', count: 3, nested: { flag: true } },
          });
          assert.equal(ok.workerRole, 'worker.v1-a_2');
          assert.deepEqual(ok.procedureInput, { target: 'demo', count: 3, nested: { flag: true } });
          const fetched = await tasks.getTask(ctx, ok.id);
          assert.equal(fetched?.workerRole, 'worker.v1-a_2');
          assert.deepEqual(fetched?.procedureInput, { target: 'demo', count: 3, nested: { flag: true } });

          for (const badRole of ['', 'Upper', 'has space', '-leading', 'a'.repeat(65)]) {
            await assert.rejects(
              () => tasks.createTask(ctx, { prompt: 'Bad role', workerRole: badRole }),
              (err: unknown) => (err as { code?: unknown }).code === CODE_INVALID_WORKER_ROLE
            );
          }

          await assert.rejects(
            () => tasks.createTask(ctx, { prompt: 'Non-object input', procedureInput: ['not-object'] as never }),
            /procedureInput/i
          );
          await assert.rejects(
            () =>
              tasks.createTask(ctx, {
                prompt: 'Oversized input',
                procedureInput: { big: 'x'.repeat(MAX_PROCEDURE_INPUT_BYTES + 1) },
              }),
            /procedureInput|bytes/i
          );
        }),
    },
    {
      name: 'checkCreateTask refuses what createTask refuses, with the same code, and writes nothing',
      run: () =>
        withFixture(async ({ tasks, ctx }) => {
          await tasks.checkCreateTask(ctx, { id: 'checked-only', prompt: 'Fine', procedureInput: { a: 1 } });
          assert.equal(await tasks.getTask(ctx, 'checked-only'), undefined);

          const bad: CreateTaskInput[] = [
            { prompt: 'Bad role', workerRole: 'Upper' },
            { prompt: 'Oversized input', procedureInput: { big: 'x'.repeat(MAX_PROCEDURE_INPUT_BYTES + 1) } },
          ];
          for (const input of bad) {
            let checkCode: unknown;
            await assert.rejects(
              () => tasks.checkCreateTask(ctx, input),
              (err: unknown) => {
                checkCode = (err as { code?: unknown }).code;
                return isTaskCreateRefusal(err);
              }
            );
            await assert.rejects(
              () => tasks.createTask(ctx, input),
              (err: unknown) => (err as { code?: unknown }).code === checkCode
            );
          }
        }),
    },
    {
      name: 'listTasks filters by status, goalId, workerRole, actorId, excludes trials and shadow tasks by default, and paginates with afterId',
      run: () =>
        withFixture(async ({ tasks, ctx }) => {
          if (!tasks.listTasks) return;
          const a = await tasks.createTask(ctx, { id: 'list-t-1', prompt: 'One', goalId: 'g-list-1' });
          const b = await tasks.createTask(ctx, { id: 'list-t-2', prompt: 'Two', goalId: 'g-list-2' });
          await tasks.transitionTask(ctx, b.id, 'halted', { haltCode: 'STOPPED', haltReason: 'done' });
          const trial = await tasks.createTask(ctx, {
            id: 'list-t-3',
            prompt: 'Trial task',
            evalTrial: { evalRunId: 'eval-list-1', caseId: 'c1', attempt: 1 },
          });

          const allDefault = await tasks.listTasks(ctx);
          assert.equal(allDefault.some((t) => t.id === a.id), true);
          assert.equal(allDefault.some((t) => t.id === b.id), true);
          assert.equal(allDefault.some((t) => t.id === trial.id), false, 'trials excluded by default');

          const withTrials = await tasks.listTasks(ctx, { includeTrials: true });
          assert.equal(withTrials.some((t) => t.id === trial.id), true);

          const halted = await tasks.listTasks(ctx, { status: 'halted' });
          assert.deepEqual(halted.map((t) => t.id), [b.id]);

          const byGoal = await tasks.listTasks(ctx, { goalId: 'g-list-1' });
          assert.deepEqual(byGoal.map((t) => t.id), [a.id]);

          const page1 = await tasks.listTasks(ctx, { includeTrials: true, limit: 2 });
          assert.equal(page1.length, 2);
          const page2 = await tasks.listTasks(ctx, { includeTrials: true, limit: 2, afterId: page1[1]!.id });
          assert.equal(page2.length, 1);
          assert.ok(page2[0]!.id < page1[1]!.id);

          // A held-out replay task (created in shadow mode) is not listed unless asked for.
          const shadow = await tasks.createTask({ ...ctx, mode: 'shadow' }, { id: 'list-t-4', prompt: 'Held-out case' });
          assert.equal((await tasks.listTasks(ctx)).some((t) => t.id === shadow.id), false, 'shadow excluded by default');
          assert.equal((await tasks.listTasks(ctx, { includeShadow: true })).some((t) => t.id === shadow.id), true);
        }),
    },
  ];
}
