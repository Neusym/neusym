import type { IncomingMessage, ServerResponse } from 'node:http';
import type { TaskRecord, TasksPort } from '@neusym/contract-tasks';
import type { Kernel } from '@neusym/kernel';
import type { TrustedProducerTokens } from '@neusym/operator';
import type { IdGenerator, RuntimeContext } from '@neusym/sdk';
import type { RESPONSE_TAKEN } from '../http.js';
import type { OperatorServerOptions, ServerPrincipal } from '../options.js';
import type { ServerRoutePolicy } from '../route-policy.js';

// What the server hands its route modules (`routes/*.ts`). Each module turns its routes of the closed
// policy table (`SERVER_ROUTES` in route-policy.ts) into handlers; the server authenticates, checks
// roles and permissions, onboards the tenant, and only then calls the handler for the route matched.

/** A route's id in the closed policy table. */
export type RouteId = ServerRoutePolicy['id'];

/** One authenticated request, as its route's handler gets it. */
export interface RouteCall {
  readonly principal: ServerPrincipal;
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
  readonly parsedUrl: URL;
  /** The path parameters the route names (`:id`). */
  readonly params: Readonly<Record<string, string>>;
  readonly method: string;
}

/** Answers one route: `RESPONSE_TAKEN` when the handler keeps the response open itself (a stream). */
export type RouteHandler = (call: RouteCall) => Promise<void | typeof RESPONSE_TAKEN>;

/** Handlers by route id; the server holds one for every route. */
export type RouteHandlers = { readonly [K in RouteId]?: RouteHandler };

/** A request's claim on a session id (see `RouteScope.bindSessionId`). */
export interface SessionBinding {
  readonly sessionId: string;
  /** The request succeeded: the binding stays. */
  confirm(): void;
  /** The request failed: a binding it made goes, unless another request on the session succeeded. */
  release(): void;
}

/** What the routes share with the server. */
export interface RouteScope {
  readonly options: OperatorServerOptions;
  /**
   * Stands for the kernel the request runs on: the one current when it started, to its end, even
   * when a reload swaps in another meanwhile. Work that outlives the request takes its kernel along.
   */
  readonly kernel: Kernel;
  readonly ids: IdGenerator;
  /** Largest request body read, in bytes. */
  readonly maxBodyBytes: number;
  /** Longest task prompt a body may carry, in characters. */
  readonly maxPromptChars: number;
  /** Largest artifact body `GET /artifacts/:id/content` serves, in bytes. */
  readonly maxArtifactResponseBytes: number;
  /** The intake producers of the server's own callers (`apiSourceOf`), with their tokens. */
  readonly apiProducers: TrustedProducerTokens;
  /**
   * A context for the request in the principal's tenant, as the principal (or `opts.actorId`; `null`
   * for none), joining the request's trace, with its `X-Capture` level.
   */
  makeContext(
    principal: ServerPrincipal,
    req: IncomingMessage,
    opts?: { sessionId?: string; actorId?: string | null }
  ): RuntimeContext;
  /** Binds the request to a session the caller owns: `requested`, or a new one (403 `SESSION_OWNER_MISMATCH`). */
  bindSessionId(principal: ServerPrincipal, requested?: string): Promise<SessionBinding>;
  /** An operator or approver: one who may act on other actors' records in the tenant. */
  isPrivilegedPrincipal(principal: ServerPrincipal): boolean;
  /** The target-state hash an approval decision is checked against, read live. */
  liveTargetStateHash(ctx: RuntimeContext, approvalId: string, shownHash: string | undefined): Promise<string | undefined>;
  /** Waits for a run the request started at most `syncRunWaitMs`: its task, or `undefined` while it goes on. */
  awaitRun(req: IncomingMessage, run: Promise<TaskRecord>): Promise<TaskRecord | undefined>;
  /** Answers `202` for a run that outlasted `syncRunWaitMs`. */
  sendRunGoingOn(
    res: ServerResponse,
    tasks: TasksPort,
    ctx: RuntimeContext,
    taskId: string,
    extra?: Readonly<Record<string, unknown>>
  ): Promise<void>;
  /** Makes `next` the kernel new requests and worker ticks start on (after a reload). */
  useKernel(next: Kernel): void;
}

/** Starts the source an authenticated `POST /events/ingest` caller ingests under by default. */
export const API_SOURCE_PREFIX = 'api:';

/**
 * The producer an authenticated `POST /events/ingest` caller ingests as by default, and every
 * `POST /tasks` caller's tasks are admitted as: one per tenant and actor, so two tenants' actors of
 * one name never share a producer or its token. The tenant is escaped (`:` among others), so no
 * other tenant and actor pair names the same source.
 */
export function apiSourceOf(principal: { readonly tenantId: string; readonly actorId: string }): string {
  return `${API_SOURCE_PREFIX}${encodeURIComponent(principal.tenantId)}:${principal.actorId}`;
}
