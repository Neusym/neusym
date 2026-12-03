import type { CaptureLevel, ExecutionMode, PortContract, RuntimeContext } from '@neusym/sdk';
import contractJson from '../contract.json' with { type: 'json' };

export const JOBS_PORT = 'jobs@1' as const;

/**
 * Work a kit defers out of its event handlers (§1 invariant 6: handlers take milliseconds). A handler
 * decides what needs doing and defers it; the host's workers run it later (`workers@1` `runPending`,
 * which the CLI and server loops already call), under a context issued from the origin of the context
 * that deferred it. A failing job is retried with backoff and set aside as dead after its attempts,
 * so a slow or failing dependency (a model, an embedding service) never holds the event delivery
 * that started the work.
 *
 * Ownership: `registerRunner` returns the token that is the only way to defer into its kind, and
 * only that kind's runner runs its jobs. A kind is registered once per workspace process;
 * registration closes when the provider first runs pending work and when it stops. `defer` is a member
 * of this port and takes the caller's context first, so the kernel checks that context and pins what
 * only it may say (cause, event depth, clock) before the provider reads the job's origin from it.
 *
 * Trust model: processes that share one store must load the same kit set. A kind is trusted
 * store-wide: whichever process leases a job runs it with the runner that process registered for
 * the kind.
 */
export const JOBS_CONTRACT: PortContract = {
  port: JOBS_PORT,
  kind: 'kit',
  capabilities: contractJson.capabilities,
  /** None: every member writes or wires, so a guard's Phase 1 calls none of them. */
  readMembers: contractJson.readMembers,
  description: contractJson.description,
};

/** Prefix of the `queue@1` queue that holds one kind's jobs (`jobs:<kind>`). */
export const JOB_QUEUE_PREFIX = 'jobs:' as const;

/** The `queue@1` queue that holds `kind`'s jobs. */
export function jobQueueFor(kind: string): string {
  return `${JOB_QUEUE_PREFIX}${kind}`;
}

/**
 * A kind is `<kit id>/<name>`: the registering kit's id, a slash, and a name of its own. The provider
 * cannot see which kit calls it, so the prefix is a naming rule the kit keeps, and `JOB_KIND_TAKEN`
 * (a kind registered twice fails the boot) is what stops another kit from taking a kind over.
 */
export const JOB_KIND_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}\/[a-z0-9][a-z0-9._-]{0,63}$/;
/** Longest job key, in characters. Keys show in work reports: make them ids or digests, never content. */
export const MAX_JOB_KEY_CHARS = 200;
/** Largest job payload, as JSON, in bytes. A job names its work; the runner reads the rest when it runs. */
export const MAX_JOB_PAYLOAD_BYTES = 16_384;

/** `registerRunner` with a kind that is not `<kit id>/<name>`. */
export const CODE_JOB_KIND_INVALID = 'JOB_KIND_INVALID' as const;
/** `registerRunner` with a kind another registration holds. */
export const CODE_JOB_KIND_TAKEN = 'JOB_KIND_TAKEN' as const;
/** `registerRunner` after the provider began running pending work, or after it stopped. */
export const CODE_JOB_REGISTRATION_CLOSED = 'JOB_REGISTRATION_CLOSED' as const;
/** `defer` with a token that was released, or whose provider stopped. */
export const CODE_JOB_HANDLE_RELEASED = 'JOB_HANDLE_RELEASED' as const;
/** `defer` or `release` with something `registerRunner` did not return. */
export const CODE_JOB_TOKEN_INVALID = 'JOB_TOKEN_INVALID' as const;
/** `defer` with an empty or overlong key, or a payload that is not JSON or is too large. */
export const CODE_JOB_INPUT_INVALID = 'JOB_INPUT_INVALID' as const;

/**
 * Where a deferred job came from: read from the deferring context as the kernel checked and pinned it
 * on its way through this port, never from the payload. Its runner's context is issued from it: the same tenant (the job's) and actor, the
 * same trace, session and cause, a capture and a mode no wider, and the depth the deferring handler's
 * own events would have had, so a chain of jobs and events still stops at the kernel's `maxEventDepth`.
 */
export interface JobOrigin {
  readonly traceId: string;
  readonly actorId?: string;
  readonly causationId?: string;
  /** The `eventDepth` of the deferring context. */
  readonly depth: number;
  readonly sessionId?: string;
  readonly capture?: CaptureLevel;
  /** A `shadow` or `simulation` context's job runs in that mode, as its handler did. */
  readonly mode: ExecutionMode;
}

/**
 * The payload of a job on a kind's queue (`jobQueueFor(kind)`): what it is, never what it carries.
 * Any kit bound to `queue@1` can put a job on any queue under any key, so the provider keeps each
 * job's payload, origin and key where only it can write them (its own collection), puts every job on
 * the queue under a fresh key of its own, and decides from its own records, never from the queue's
 * per-key deduplication, which job a defer joins. A job it holds no record of is never run.
 */
export interface KitJobPayload {
  readonly kind: string;
  /** The key the kit deferred it under (the job's queue key is a fresh one). */
  readonly key: string;
}

/** One run of a deferred job, as its runner gets it. */
export interface DeferredJob<T = unknown> {
  readonly kind: string;
  readonly key: string;
  readonly payload: T;
  readonly jobId: string;
  /** 1 on the first run. */
  readonly attempt: number;
  readonly maxAttempts: number;
}

/**
 * Runs one job under `ctx`, issued from the job's origin. Jobs run at least once, and a job may run
 * again (a retry, a worker that lost its lease), so a runner reads the current state and is idempotent.
 * Throwing fails the attempt: the job is retried after a backoff, and is dead once it used its
 * attempts. A runner that knows retrying cannot help (the work was refused) returns instead.
 */
export type JobRunner<T = unknown> = (ctx: RuntimeContext, job: DeferredJob<T>) => Promise<void>;

export interface DeferJobInput<T = unknown> {
  /**
   * What the job is about, 1 to `MAX_JOB_KEY_CHARS` characters. A key has at most two open jobs: one
   * that may be running and one waiting behind it. Deferring a key whose waiting job has not started
   * yet is absorbed by that job, which keeps the payload and origin it was deferred with; put into
   * the key whatever must not be merged (the actor the work must run as, say).
   */
  readonly key: string;
  /** A JSON value of at most `MAX_JOB_PAYLOAD_BYTES`. */
  readonly payload: T;
}

export interface DeferJobResult {
  readonly jobId: string;
  /** True when an open job of the key absorbed the call: it starts after the call, so it sees its change. */
  readonly deduplicated: boolean;
}

/**
 * What `registerRunner` returns: an opaque token, the only way to defer into its kind. The provider
 * recognizes the token object itself, so a copy or a look-alike defers nothing (`JOB_TOKEN_INVALID`).
 * The type parameter only ties `defer`'s payload to the runner's.
 */
export interface JobToken<T = unknown> {
  readonly kind: string;
  /** Never set: carries the payload type. */
  readonly __payload?: T;
}

export interface JobsPort {
  /**
   * Registers the runner for `kind` (`JOB_KIND_PATTERN`: `<kit id>/<name>`) and returns the token that
   * defers into it. A kit calls it from its `start()`. Throws `JOB_KIND_INVALID`, `JOB_KIND_TAKEN`
   * (registered already, in this process: the boot fails rather than one kit taking over another's
   * jobs) and `JOB_REGISTRATION_CLOSED` (the provider has begun running pending work, or stopped).
   *
   * @hostSetup Registrations are wired while the workspace starts, not per tenant.
   */
  registerRunner<T = unknown>(kind: string, runner: JobRunner<T>): JobToken<T>;
  /**
   * Puts a job of `token`'s kind on the queue for the host's workers, with its origin taken from
   * `ctx` as the kernel checked and pinned it. A context this kernel did not issue, or one copied onto
   * another tenant or actor, or widened, is refused as everywhere else; a cause or event depth set on
   * the copy is replaced by the kernel's own. It writes, so a guard's Phase 1 cannot call it
   * (`PHASE1_WRITE_FORBIDDEN`). Throws `JOB_TOKEN_INVALID`, `JOB_HANDLE_RELEASED` once the token is
   * released or the provider stopped, and `JOB_INPUT_INVALID` for a bad key or payload.
   */
  defer<T = unknown>(ctx: RuntimeContext, token: JobToken<T>, input: DeferJobInput<T>): Promise<DeferJobResult>;
  /**
   * Gives `token`'s kind up: `defer` throws from now on and the kind's jobs are no longer leased by
   * this process (jobs already queued stay queued). A kit calls it from its `stop()`. Idempotent.
   *
   * @hostSetup Lifecycle of the registration, not per tenant.
   */
  release(token: JobToken): void;
}
