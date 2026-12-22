import {
  CODE_UNTRUSTED_SCOPE_ID,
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

/** The request's fields, each one intake carries: what is handed on, through intake or not. */
const TASK_REQUEST_FIELDS = [
  'prompt',
  'contextItems',
  'goalId',
  'scopeId',
  'workerRole',
  'priority',
  'urgency',
  'agentDefId',
  'agentDefName',
  'procedureInput',
  'outputSchema',
  'acceptanceCriteria',
] as const satisfies readonly CarriedField[];

/**
 * Every request field is one intake carries: a field `tasks@1` adds and the `intake@1` trigger does
 * not have fails the build here. Admitting such a request through intake would create the task
 * without it, and creating it around intake would let any caller skip admission by adding the
 * field, so the trigger has to gain the field (or a request naming it be refused) first.
 */
type UncarriedField = Exclude<keyof TaskCreateRequest, (typeof TASK_REQUEST_FIELDS)[number]>;
const everyRequestFieldCarried: [UncarriedField] extends [never] ? true : UncarriedField = true;
void everyRequestFieldCarried;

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
    // A reason that ends its own sentence does not get a second period.
    super(`Intake did not admit the task (${code}): ${(decision.reason ?? decision.status).replace(/\.+$/, '')}.`);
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
   * `SPOOFED_PRODUCER`, or `UNTRUSTED_SCOPE_ID` from an intake that admits unregistered producers):
   * the next `token` call registers it again. Present, `admitOrCreateTask`
   * then asks for the token and admits once more.
   */
  forget?(intake: IntakePort, ctx: RuntimeContext): void;
}

/** Codes by which intake says it did not authenticate the producer's token. */
const PRODUCER_NOT_AUTHENTICATED: ReadonlySet<string> = new Set([
  'UNKNOWN_PRODUCER',
  'SPOOFED_PRODUCER',
  CODE_UNTRUSTED_SCOPE_ID,
]);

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
 * Throws `PortUnavailableError` without `tasks@1`, and `TaskAdmissionRejectedError` when intake
 * refuses (`UNTRUSTED_SCOPE_ID` for a `scopeId` from a producer intake did not authenticate).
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
    const input = pickDefined(request, TASK_REQUEST_FIELDS);
    return { task: await tasks.createTask(ctx, input), via: 'tasks', deduplicated: false };
  }

  const { producer } = options;
  const eventId = options.eventId ?? options.ids.next('task-request');
  const admit = async (): Promise<IntakeDecision> =>
    intake.admit(ctx, {
      ...pickDefined(request, TASK_REQUEST_FIELDS),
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
