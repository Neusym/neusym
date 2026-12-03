import {
  INTAKE_PORT,
  type IntakeDecision,
  type IntakePort,
  type TriggerInput,
} from '@neusym/contract-intake';
import { TASKS_PORT, type CreateTaskInput, type TaskRecord, type TasksPort } from '@neusym/contract-tasks';
import type { Kernel } from '@neusym/kernel';
import type { IdGenerator, RuntimeContext } from '@neusym/sdk';

/**
 * What a host may ask of a new task: the `tasks@1` `createTask` input, less what only the platform
 * sets (the task's id; an eval trial marker).
 */
export type TaskCreateRequest = Readonly<Omit<CreateTaskInput, 'id' | 'evalTrial'>>;

/** Request fields an `intake@1` trigger also has, which intake hands on to `tasks@1`. */
type CarriedField = keyof TaskCreateRequest & keyof TriggerInput;
/** Request fields an `intake@1` trigger has no field for. */
type UncarriedField = Exclude<keyof TaskCreateRequest, keyof TriggerInput>;

const INTAKE_CARRIED_TASK_FIELDS = [
  'prompt',
  'contextItems',
  'goalId',
  'workerRole',
  'priority',
  'urgency',
  'agentDefId',
  'procedureInput',
  'outputSchema',
] as const satisfies readonly CarriedField[];

/**
 * Request fields an admission through `intake@1` cannot carry: its trigger has no such field, so the
 * task it created would lack them without a word. A request naming one is refused while intake is
 * bound, rather than admitted without it or created around intake (which would let any caller skip
 * admission by adding the field). When the intake contract gains one of them, this list stops
 * compiling until the field moves to `INTAKE_CARRIED_TASK_FIELDS`.
 */
export const INTAKE_UNCARRIED_TASK_FIELDS = ['scopeId', 'acceptanceCriteria'] as const satisfies readonly UncarriedField[];

/** Every request field is in one of the two lists: a field `tasks@1` adds must be placed in one. */
type UnplacedField = Exclude<
  keyof TaskCreateRequest,
  (typeof INTAKE_CARRIED_TASK_FIELDS)[number] | (typeof INTAKE_UNCARRIED_TASK_FIELDS)[number]
>;
const everyRequestFieldPlaced: [UnplacedField] extends [never] ? true : UnplacedField = true;
void everyRequestFieldPlaced;

/** A request intake cannot carry (`INTAKE_UNCARRIED_TASK_FIELDS`). Thrown before anything is admitted. */
export const CODE_TASK_FIELD_NOT_ADMISSIBLE = 'TASK_FIELD_NOT_ADMISSIBLE' as const;
/** A port the call needs is not loaded. */
export const CODE_PORT_UNAVAILABLE = 'PORT_UNAVAILABLE' as const;

export class PortUnavailableError extends Error {
  readonly code = CODE_PORT_UNAVAILABLE;

  constructor(
    readonly port: string,
    message: string
  ) {
    super(message);
    this.name = 'PortUnavailableError';
  }
}

export class TaskFieldNotAdmissibleError extends Error {
  readonly code = CODE_TASK_FIELD_NOT_ADMISSIBLE;

  constructor(readonly fields: readonly string[]) {
    super(
      `${fields.map((f) => `"${f}"`).join(' and ')} cannot be admitted through ${INTAKE_PORT}, which has no such trigger field; leave ${fields.length === 1 ? 'it' : 'them'} out.`
    );
    this.name = 'TaskFieldNotAdmissibleError';
  }
}

/**
 * `intake@1` did not admit the request: its producer check, its `trigger.admit` guards or its own
 * checks refused it (`code` names why), or `tasks@1` refused the task input, whose refusal code
 * (`TASK_CREATE_REFUSAL_CODES`) it keeps, as a direct `createTask` would have thrown it.
 */
export class TaskAdmissionRejectedError extends Error {
  readonly code: string;
  readonly status: IntakeDecision['status'];
  readonly reason?: string;

  constructor(decision: IntakeDecision) {
    const code = decision.code ?? 'INTAKE_REJECTED';
    super(`Intake did not admit the task (${code}): ${decision.reason ?? decision.status}.`);
    this.name = 'TaskAdmissionRejectedError';
    this.code = code;
    this.status = decision.status;
    if (decision.reason !== undefined) this.reason = decision.reason;
  }
}

/** Who a host's task requests come from, as `intake@1` authenticates them. */
export interface TaskProducer {
  /** The intake source: `cli`, or one per tenant and actor on a server (`api:<tenant>:<actor>`). */
  readonly source: string;
  /**
   * The source's token in `ctx`'s tenant, registered there first (`registerTrustedProducer` with
   * `ctx`, which binds its tenant) when this process has not registered it on `intake` yet (a reload
   * boots a new kernel whose intake this process registered nothing on). Awaited, so the persisted
   * registration has landed before the token is presented. `createTrustedProducerTokens` makes these.
   */
  token(intake: IntakePort, ctx: RuntimeContext): string | Promise<string>;
  /**
   * Told when intake did not authenticate the token `token` gave (`UNKNOWN_PRODUCER`,
   * `SPOOFED_PRODUCER`): the next `token` call registers it again. Present, `admitOrCreateTask`
   * then asks for the token and admits once more.
   */
  forget?(intake: IntakePort, ctx: RuntimeContext): void;
}

/** Codes by which intake says it did not authenticate the producer's token. */
const PRODUCER_NOT_AUTHENTICATED: ReadonlySet<string> = new Set(['UNKNOWN_PRODUCER', 'SPOOFED_PRODUCER']);

export interface AdmitOrCreateTaskOptions {
  /** Used only while `intake@1` is bound. */
  readonly producer: TaskProducer;
  /** Makes the request's event id when `eventId` is not given. */
  readonly ids: IdGenerator;
  /**
   * The request's id for intake's deduplication by (`producer.source`, `eventId`): a request repeated
   * with the same id (a client retrying with an idempotency key) gets the task the first one created,
   * whatever it asks this time. Default: a new id, so every request is a new task.
   */
  readonly eventId?: string;
}

export interface AdmittedTask {
  readonly task: TaskRecord;
  /**
   * `intake`: admitted through `intake@1` (producer check, `trigger.admit` guards, deduplication and
   * context stamping ran); `tasks`: created by `tasks@1` directly, since no intake is bound.
   */
  readonly via: 'intake' | 'tasks';
  /** Intake had admitted this request's event before: `task` is the task it created then. */
  readonly deduplicated: boolean;
}

/** What `admitOrCreateTask` uses of a kernel. */
export type AdmissionKernel = Pick<Kernel, 'getPort'>;

/**
 * The one way a host creates a task from a request (a CLI prompt, `POST /tasks`): through `intake@1`
 * when it is bound, so its producer check, admission guards, deduplication and context stamping
 * apply to every task a host creates, and through `tasks@1` `createTask` otherwise. Creates the task
 * only: running it is the host's (or the workers'). `ctx` is the context of the request, whose
 * tenant, actor and session the task gets.
 *
 * Throws `PortUnavailableError` without `tasks@1`; with intake bound, `TaskFieldNotAdmissibleError`
 * for a field intake cannot carry and `TaskAdmissionRejectedError` when intake refuses.
 */
export async function admitOrCreateTask(
  kernel: AdmissionKernel,
  ctx: RuntimeContext,
  request: TaskCreateRequest,
  options: AdmitOrCreateTaskOptions
): Promise<AdmittedTask> {
  const tasks = kernel.getPort<TasksPort>(TASKS_PORT);
  if (!tasks) throw new PortUnavailableError(TASKS_PORT, `Port "${TASKS_PORT}" is not loaded.`);
  const intake = kernel.getPort<IntakePort>(INTAKE_PORT);
  if (!intake) {
    const input = pickDefined(request, [...INTAKE_CARRIED_TASK_FIELDS, ...INTAKE_UNCARRIED_TASK_FIELDS]);
    return { task: await tasks.createTask(ctx, input), via: 'tasks', deduplicated: false };
  }

  const uncarried = INTAKE_UNCARRIED_TASK_FIELDS.filter((field) => request[field] !== undefined);
  if (uncarried.length > 0) throw new TaskFieldNotAdmissibleError(uncarried);
  const { producer } = options;
  const eventId = options.eventId ?? options.ids.next('task-request');
  const admit = async (): Promise<IntakeDecision> =>
    intake.admit(ctx, {
      ...pickDefined(request, INTAKE_CARRIED_TASK_FIELDS),
      source: producer.source,
      producerToken: await producer.token(intake, ctx),
      eventId,
      declaredTenantId: ctx.tenantId,
    });
  let decision = await admit();
  // Intake no longer knows the token this process registered (its live set moved past it, and the
  // intake no longer remembers its own): register it again and ask once more. A refused trigger
  // claimed nothing, so the second admission is the request's first.
  if (decision.code !== undefined && PRODUCER_NOT_AUTHENTICATED.has(decision.code) && producer.forget) {
    producer.forget(intake, ctx);
    decision = await admit();
  }
  if ((decision.status !== 'accepted' && decision.status !== 'deduplicated') || decision.taskId === undefined) {
    throw new TaskAdmissionRejectedError(decision);
  }
  const task = await tasks.getTask(ctx, decision.taskId);
  if (!task) throw new Error(`Task "${decision.taskId}", which intake admitted, was not found.`);
  return { task, via: 'intake', deduplicated: decision.status === 'deduplicated' };
}

/** The named fields of `request` that are set (anything else it holds is left behind). */
function pickDefined<K extends keyof TaskCreateRequest>(
  request: TaskCreateRequest,
  fields: readonly K[]
): Pick<TaskCreateRequest, K> {
  const picked: Partial<Record<K, unknown>> = {};
  for (const field of fields) {
    if (request[field] !== undefined) picked[field] = request[field];
  }
  return picked as Pick<TaskCreateRequest, K>;
}
