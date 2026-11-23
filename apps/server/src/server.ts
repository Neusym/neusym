import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import {
  APPROVALS_PORT,
  type ApprovalStatus,
  type ApprovalsPort,
  type DecideApprovalInput,
} from '@nsym/contract-approvals';
import { AUDIT_PORT, type AuditPort } from '@nsym/contract-audit';
import { BUDGET_PORT, type BudgetPort } from '@nsym/contract-budget';
import {
  DIAGNOSTICS_PORT,
  FEEDBACK_SOURCES,
  REPORT_GROUPINGS,
  RUN_CATEGORIES,
  type DiagnosticsPort,
  type FeedbackSource,
  type PruneFeedbackResult,
  type ReportGrouping,
  type RunCategory,
} from '@nsym/contract-diagnostics';
import { EVALS_PORT, type EvalExpectation, type EvalsPort, type PruneRecordingsResult } from '@nsym/contract-evals';
import { IDENTITY_PORT, type IdentityEngine } from '@nsym/contract-identity';
import { INTAKE_PORT, type IntakePort } from '@nsym/contract-intake';
import {
  MEMORY_PORT,
  type MemoryClaimKind,
  type MemoryClaimStatus,
  type MemoryPort,
} from '@nsym/contract-memory';
import {
  OPERATIONS_PORT,
  type OperationStatus,
  type OperationsPort,
  type ReconcileOperationInput,
} from '@nsym/contract-operations';
import {
  PROPOSALS_PORT,
  PROPOSAL_STATES,
  type ProposalState,
  type ProposalsPort,
} from '@nsym/contract-proposals';
import {
  RELEASES_PORT,
  type ReleaseGateCriteria,
  type ReleaseState,
  type ReleasesPort,
} from '@nsym/contract-releases';
import { TASKS_PORT, type PruneTasksResult, type TasksPort } from '@nsym/contract-tasks';
import { TIMERS_PORT, type TimersPort } from '@nsym/contract-timers';
import { WORKERS_PORT, type WorkersPort } from '@nsym/contract-workers';
import { WORKSPACE_UI_PORT, type WorkspaceUiPort } from '@nsym/contract-workspace-ui';
import type { Kernel } from '@nsym/kernel';
import {
  isValidSessionId,
  type CaptureLevel,
  type Clock,
  type IdGenerator,
  type PruneEventsResult,
  type RuntimeContext,
  isCaptureLevel,
} from '@nsym/sdk';
import { matchRoutePolicy } from './route-policy.js';
import { collectWaitingSnapshot } from './waiting.js';
import { createServerIds, serverSystemClock } from './workspace.js';

export type ServerRole = 'operator' | 'approver' | 'client';

export interface ServerPrincipal {
  readonly tenantId: string;
  readonly actorId: string;
  readonly roles: readonly ServerRole[];
}

export interface WebhookSourceConfig {
  readonly secret: string;
  readonly tenantId: string;
  readonly producerToken: string;
  readonly actorId?: string;
  /** Optional server-side instruction prompt template (external webhook body stays in tainted contextItems). */
  readonly promptTemplate?: string;
}

export interface ServerWorkerLoopOptions {
  readonly enabled?: boolean;
  readonly intervalMs?: number;
  readonly limit?: number;
  readonly onError?: (err: unknown) => void;
}

export interface OperatorServerOptions {
  readonly kernel: Kernel;
  /** Bearer token -> authenticated principal mapping. */
  readonly tokens?: Readonly<Record<string, ServerPrincipal>>;
  /** Optional `identity@1` engine used when static `tokens` do not match a Bearer caller. */
  readonly identity?: IdentityEngine;
  /** Optional background tick loop driving due timers + queued workers automatically. */
  readonly workerLoop?: ServerWorkerLoopOptions;
  /** Registered HMAC-signed webhook sources keyed by `:source` path segment. */
  readonly webhooks?: Readonly<Record<string, WebhookSourceConfig>>;
  readonly clock?: Clock;
  readonly ids?: IdGenerator;
  /** Allowed clock skew / replay window for signed webhooks (default: 300_000 ms = 5 min). */
  readonly webhookReplayWindowMs?: number;
  /** Maximum request body size in bytes (default: 1 MiB). */
  readonly maxBodyBytes?: number;
  /** Session-owner bindings remembered per tenant before the least recently used goes (default 10_000). */
  readonly maxTrackedSessionsPerTenant?: number;
}

/** Runs one server worker pass: fires due scheduler timers first, then runs queued worker jobs. */
export async function runServerWorkerTick(
  kernel: Kernel,
  options?: { readonly limit?: number }
): Promise<{ readonly timersLeased: number; readonly tasksLeased: number }> {
  const timers = kernel.getPort<TimersPort>(TIMERS_PORT);
  const fired = timers ? await timers.fireDue() : undefined;
  if (fired && fired.leased > 0) {
    await kernel.settleEvents();
  }
  const workers = kernel.getPort<WorkersPort>(WORKERS_PORT);
  const summary = workers
    ? await workers.runPending(options?.limit !== undefined ? { limit: options.limit } : undefined)
    : undefined;
  if (summary && summary.leased > 0) {
    await kernel.settleEvents();
  }
  return {
    timersLeased: fired?.leased ?? 0,
    tasksLeased: summary?.leased ?? 0,
  };
}

export interface OperatorServerHandle {
  readonly server: Server;
  listen(port?: number, host?: string): Promise<{ host: string; port: number; url: string }>;
  close(): Promise<void>;
}

const DEFAULT_REPLAY_WINDOW_MS = 300_000;
const DEFAULT_MAX_BODY_BYTES = 1_048_576;

function sha256Buf(text: string): Buffer {
  return createHash('sha256').update(text, 'utf8').digest();
}

function safeStringEqual(a: string, b: string): boolean {
  return timingSafeEqual(sha256Buf(a), sha256Buf(b));
}

/**
 * Computes the canonical `sha256=<hex>` HMAC signature header for `POST /webhooks/:source`.
 * Binds `source`, `timestampMs`, `eventId`, and `rawBody` so a signed request cannot be replayed
 * under a different `X-Nsym-Event-Id` or webhook source path.
 */
export function signWebhookPayload(
  secret: string,
  timestampMs: number | string,
  rawBody: string,
  binding?: { readonly source?: string; readonly eventId?: string }
): string {
  // review #37: fields are joined with ".", so a source or event id holding one would let a signed
  // request be re-split (part of the body moved into the event id) and replayed under a new id.
  if (binding?.source?.includes('.') || binding?.eventId?.includes('.')) {
    throw new Error('Webhook source and event id must not contain ".".');
  }
  const prefix =
    binding?.source !== undefined || binding?.eventId !== undefined
      ? `${binding.source ?? ''}.${String(timestampMs)}.${binding.eventId ?? ''}`
      : String(timestampMs);
  const digest = createHmac('sha256', secret).update(`${prefix}.${rawBody}`, 'utf8').digest('hex');
  return `sha256=${digest}`;
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string
  ) {
    super(message);
  }
}

async function readRawBody(req: IncomingMessage, maxBytes: number): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : (chunk as Buffer);
    total += buf.length;
    if (total > maxBytes) {
      throw new HttpError(413, 'PAYLOAD_TOO_LARGE', `Request body exceeds ${maxBytes} bytes.`);
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function parseJsonBody(raw: string): Record<string, unknown> {
  if (raw.trim().length === 0) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new HttpError(400, 'INVALID_JSON', 'Request body must be a JSON object.');
    }
    return parsed as Record<string, unknown>;
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw new HttpError(400, 'INVALID_JSON', 'Request body is not valid JSON.');
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload, 'utf8'),
  });
  res.end(payload);
}

function headerValue(req: IncomingMessage, name: string): string | undefined {
  const v = req.headers[name.toLowerCase()];
  if (Array.isArray(v)) return v[0];
  return typeof v === 'string' ? v : undefined;
}

/** @internal Maps an error thrown by a port to the HTTP error the client sees (exported for tests). */
export function mapDomainError(err: unknown): HttpError {
  if (err instanceof HttpError) return err;
  const code =
    err && typeof err === 'object' && typeof (err as { code?: unknown }).code === 'string'
      ? (err as { code: string }).code
      : 'INTERNAL_ERROR';
  const msg = err instanceof Error ? err.message : String(err);

  switch (code) {
    case 'SELF_APPROVAL_FORBIDDEN':
    case 'TASK_ACTOR_MISMATCH':
      return new HttpError(403, code, msg);
    case 'APPROVAL_NOT_FOUND':
    case 'GOAL_NOT_FOUND':
    case 'MEMORY_CLAIM_NOT_FOUND':
    case 'OPERATION_NOT_FOUND':
    case 'PROPOSAL_NOT_FOUND':
    case 'RELEASE_NOT_FOUND':
    case 'TASK_NOT_FOUND':
      return new HttpError(404, code, msg);
    case 'APPROVAL_STALE':
    case 'APPROVAL_TARGET_STATE_CHANGED':
    case 'APPROVAL_NOT_PENDING':
    case 'APPROVAL_EXPIRED':
    case 'CAS_CONFLICT':
    case 'EVAL_GATE_REQUIRED':
    case 'OPERATION_ALREADY_TERMINAL':
    case 'PROPOSAL_CLAIM_LOST':
    case 'PROPOSAL_CLOSED':
    case 'PROPOSAL_RELEASE_REVOKED':
    case 'PROPOSAL_SUPERSEDED':
    case 'RELEASE_GATE_BLOCKED':
    case 'RESTORE_MODE_BLOCKED':
    case 'ROLLBACK_TARGET_INELIGIBLE':
    case 'AUDIT_CHAIN_INVALID':
      return new HttpError(409, code, msg);
    case 'EVAL_AGENT_DEF_MISMATCH':
    case 'INVALID_DECISION':
    case 'INVALID_APPROVAL_REQUEST':
    case 'INVALID_RECONCILE_STATUS':
    case 'PROPOSAL_CAPTURE_NOT_ALLOWED':
    case 'PROPOSAL_DRAFT_CONTAINS_SECRET':
    case 'PROPOSAL_DRAFT_INVALID':
    case 'PROPOSAL_DRAFT_TOO_LONG':
    case 'PROPOSAL_DRAFT_TRUNCATED':
    case 'PROPOSAL_DRAFT_UNCHANGED':
    case 'PROPOSAL_EXECUTOR_UNSUPPORTED':
    case 'PROPOSAL_HELD_OUT_SUITE_REQUIRED':
    case 'PROPOSAL_INPUT_TOO_LARGE':
    case 'PROPOSAL_MODE_NOT_LIVE':
    case 'PROPOSAL_NO_ACTIVE_DEFINITION':
    case 'PROPOSAL_NO_CORRECTIONS':
      return new HttpError(400, code, msg);
    default:
      // review #26: only the domain codes above reach the client. Anything else, such as a Node
      // ENOENT/EACCES or a SQLite error, is an internal failure whose message may carry paths or
      // internals, so it is never echoed.
      return new HttpError(500, 'INTERNAL_ERROR', 'Internal server error.');
  }
}

/**
 * Creates the operator HTTP server for a booted Neusym `Kernel`.
 *
 * Security invariants enforced:
 * - Bearer-token auth with constant-time comparison and role checks (`operator`, `approver`, `client`).
 * - Authenticated session-id binding (ARCHITECTURE §7 #17): every session id is bound to the
 *   authenticated caller that minted or first claimed it inside the tenant, refusing foreign callers
 *   with `403 SESSION_OWNER_MISMATCH`.
 * - HMAC-SHA256 signed, timestamp-windowed, replay-checked webhook intake (`POST /webhooks/:source`).
 */
export function createOperatorServer(options: OperatorServerOptions): OperatorServerHandle {
  const { kernel } = options;
  const clock = options.clock ?? serverSystemClock;
  const ids = options.ids ?? createServerIds();
  const replayWindowMs = options.webhookReplayWindowMs ?? DEFAULT_REPLAY_WINDOW_MS;
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const webhooks = options.webhooks ?? {};
  // review #37: the signed string joins source, timestamp and event id with ".", so every request to
  // a source named with one is refused. Such a configuration is refused at startup instead.
  for (const source of Object.keys(webhooks)) {
    if (source.length === 0 || source.includes('.') || source.includes('/')) {
      throw new Error(`Webhook source "${source}" must be a non-empty path segment without "." or "/".`);
    }
  }

  // Pre-hashed bearer tokens for constant-time auth checks (reject empty tokens)
  const tokenEntries = Object.entries(options.tokens ?? {})
    .filter(([token]) => token.trim().length > 0)
    .map(([token, principal]) => ({
      tokenHash: sha256Buf(token.trim()),
      principal,
    }));
  const validRoles = new Set<ServerRole>(['operator', 'approver', 'client']);

  // Authenticated session ownership (§7 #17): tenantId -> sessionId -> actorId. review #21: bounded
  // per tenant and evicted least-recently-used within it, so one tenant's traffic never evicts
  // another tenant's bindings. This is a cache: a session that did work is owned by the actor the
  // event log names (`loggedSessionOwner`), so a restart or an eviction hands no session over.
  const MAX_TRACKED_SESSIONS_PER_TENANT = Math.max(1, options.maxTrackedSessionsPerTenant ?? 10_000);
  // A binding is `confirmed` once a request bound to it succeeded; only an unconfirmed binding is
  // ever released.
  const sessionOwners = new Map<string, Map<string, { readonly actorId: string; confirmed: boolean }>>();
  // Webhook replay cache: `${source}\0${eventId}` -> seenAtMs
  const webhookSeen = new Map<string, number>();

  const authenticate = async (req: IncomingMessage): Promise<ServerPrincipal> => {
    const auth = headerValue(req, 'authorization');
    if (!auth || !auth.startsWith('Bearer ')) {
      throw new HttpError(401, 'UNAUTHORIZED', 'Missing or malformed Bearer token.');
    }
    const rawToken = auth.slice('Bearer '.length).trim();
    const candidateHash = sha256Buf(rawToken);
    let matched: ServerPrincipal | undefined;
    for (const entry of tokenEntries) {
      if (timingSafeEqual(candidateHash, entry.tokenHash)) {
        matched = entry.principal;
      }
    }
    if (!matched) {
      const identity = options.identity ?? kernel.getPort<IdentityEngine>(IDENTITY_PORT);
      if (identity) {
        const verified = await identity.verifyBearer(rawToken);
        if (verified.authenticated) {
          matched = {
            tenantId: verified.principal.tenantId,
            actorId: verified.principal.actorId,
            roles: verified.principal.roles.filter((r): r is ServerRole => validRoles.has(r as ServerRole)),
          };
        }
      }
    }
    if (!matched) {
      throw new HttpError(401, 'UNAUTHORIZED', 'Invalid Bearer token.');
    }
    return matched;
  };

  const requireRole = (principal: ServerPrincipal, allowed: readonly ServerRole[]): void => {
    if (!principal.roles.some((r) => allowed.includes(r))) {
      throw new HttpError(403, 'FORBIDDEN', `Actor "${principal.actorId}" lacks required role (${allowed.join(' or ')}).`);
    }
  };

  /**
   * The actor that started `sessionId`, from the event log: the kernel stamps every event with the
   * session and actor of the context that committed it, and a session's first event that names an
   * actor is its owner's. Undefined for a session that never did work (or with sessions off).
   */
  const loggedSessionOwner = async (tenantId: string, sessionId: string): Promise<string | undefined> => {
    let after: number | undefined;
    for (;;) {
      const page = await kernel.readEvents(tenantId, { sessionId, limit: 50, ...(after !== undefined ? { after } : {}) });
      const named = page.find((e) => e.actorId !== undefined);
      if (named) return named.actorId;
      if (page.length < 50) return undefined;
      after = page[page.length - 1]!.seq;
    }
  };

  /**
   * Binds the request to a session the caller owns. The request calls `confirm` once it succeeded,
   * or `release` if it failed, which undoes a binding this request made (review #21: a failed
   * request leaves no owner behind) unless another request on the session has since succeeded.
   * Minted ids are 128 random bits, never a guessable sequence.
   */
  const bindSessionId = async (
    principal: ServerPrincipal,
    requested?: string
  ): Promise<{ readonly sessionId: string; confirm(): void; release(): void }> => {
    let sessionId: string;
    if (requested === undefined || requested.trim().length === 0) {
      sessionId = `sess_${randomBytes(16).toString('hex')}`;
    } else {
      sessionId = requested.trim();
      if (!isValidSessionId(sessionId)) {
        throw new HttpError(400, 'INVALID_SESSION_ID', `Session id "${sessionId}" is invalid.`);
      }
    }
    // Not remembered here (a restart, an eviction): the event log says who started it. A minted id
    // is new, so it has nothing logged.
    const logged =
      requested !== undefined && sessionOwners.get(principal.tenantId)?.has(sessionId) !== true
        ? await loggedSessionOwner(principal.tenantId, sessionId)
        : undefined;
    let owners = sessionOwners.get(principal.tenantId);
    if (!owners) {
      owners = new Map();
      sessionOwners.set(principal.tenantId, owners);
    }
    // Read after the lookup: another request may have bound the session while it ran.
    const owner = owners.get(sessionId) ?? (logged !== undefined ? { actorId: logged, confirmed: true } : undefined);
    if (owner !== undefined && owner.actorId !== principal.actorId) {
      throw new HttpError(
        403,
        'SESSION_OWNER_MISMATCH',
        `Session "${sessionId}" belongs to another authenticated caller.`
      );
    }
    // Re-inserting marks the binding most recently used; only this tenant's oldest is evicted.
    owners.delete(sessionId);
    if (owners.size >= MAX_TRACKED_SESSIONS_PER_TENANT) {
      const oldest = owners.keys().next().value;
      if (oldest !== undefined) owners.delete(oldest);
    }
    const binding = owner ?? { actorId: principal.actorId, confirmed: false };
    owners.set(sessionId, binding);
    const tenantOwners = owners;
    return {
      sessionId,
      confirm: () => {
        binding.confirmed = true;
      },
      release: () => {
        if (owner === undefined && !binding.confirmed && tenantOwners.get(sessionId) === binding) {
          tenantOwners.delete(sessionId);
        }
      },
    };
  };

  const parseCapture = (req: IncomingMessage): CaptureLevel | undefined => {
    const raw = headerValue(req, 'x-capture');
    if (raw === undefined) return undefined;
    if (!isCaptureLevel(raw)) {
      throw new HttpError(400, 'INVALID_CAPTURE', `Invalid capture level "${raw}".`);
    }
    return raw;
  };

  const makeContext = (
    principal: ServerPrincipal,
    req: IncomingMessage,
    opts?: { sessionId?: string }
  ): RuntimeContext => {
    const capture = parseCapture(req);
    return kernel.createContext({
      tenantId: principal.tenantId,
      actorId: principal.actorId,
      ...(opts?.sessionId !== undefined ? { sessionId: opts.sessionId } : {}),
      ...(capture !== undefined ? { capture } : {}),
    });
  };

  const pruneWebhookReplayCache = (nowMs: number): void => {
    for (const [k, seenAt] of webhookSeen) {
      if (nowMs - seenAt > replayWindowMs * 2) webhookSeen.delete(k);
    }
  };

  const handleWebhook = async (req: IncomingMessage, res: ServerResponse, source: string): Promise<void> => {
    const cfg = Object.hasOwn(webhooks, source) ? webhooks[source] : undefined;
    if (!cfg || typeof cfg.secret !== 'string' || cfg.secret.trim().length === 0) {
      throw new HttpError(404, 'UNKNOWN_WEBHOOK_SOURCE', `Unknown webhook source "${source}".`);
    }
    const intake = kernel.getPort<IntakePort>(INTAKE_PORT);
    if (!intake) {
      throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${INTAKE_PORT}" is not loaded.`);
    }

    const tsHeader = headerValue(req, 'x-nsym-timestamp');
    const sigHeader = headerValue(req, 'x-nsym-signature');
    const eventId = headerValue(req, 'x-nsym-event-id')?.trim();

    if (!tsHeader || !/^\d+$/.test(tsHeader)) {
      throw new HttpError(401, 'WEBHOOK_TIMESTAMP_INVALID', 'Missing or invalid X-Nsym-Timestamp header.');
    }
    const tsMs = Number(tsHeader);
    const nowMs = clock.nowMs();
    if (!Number.isFinite(tsMs) || Math.abs(nowMs - tsMs) > replayWindowMs) {
      throw new HttpError(401, 'WEBHOOK_TIMESTAMP_EXPIRED', 'Webhook timestamp is outside the allowed replay window.');
    }

    if (!sigHeader || !sigHeader.startsWith('sha256=')) {
      throw new HttpError(401, 'WEBHOOK_SIGNATURE_INVALID', 'Missing or malformed X-Nsym-Signature header.');
    }
    if (!eventId) {
      throw new HttpError(400, 'MISSING_EVENT_ID', 'Missing required X-Nsym-Event-Id header.');
    }
    // review #37: the signed string joins source, timestamp and event id with "."; none may hold one.
    if (eventId.includes('.') || source.includes('.')) {
      throw new HttpError(400, 'INVALID_WEBHOOK_EVENT_ID', 'Webhook source and X-Nsym-Event-Id must not contain ".".');
    }

    const rawBody = await readRawBody(req, maxBodyBytes);
    const boundSig = signWebhookPayload(cfg.secret, tsHeader, rawBody, { source, eventId });
    if (!safeStringEqual(sigHeader, boundSig)) {
      throw new HttpError(401, 'WEBHOOK_SIGNATURE_INVALID', 'Webhook HMAC signature verification failed.');
    }

    pruneWebhookReplayCache(nowMs);
    const replayKey = `${source}\u0000${eventId}`;
    if (webhookSeen.has(replayKey)) {
      throw new HttpError(409, 'WEBHOOK_REPLAY', `Webhook event "${eventId}" for "${source}" was already processed.`);
    }

    const body = parseJsonBody(rawBody);
    // External webhook content never becomes the untainted task instruction prompt (Invariant 6).
    const prompt = cfg.promptTemplate ?? `Webhook event ${eventId} from ${source}`;
    const goalId = typeof body.goalId === 'string' ? body.goalId : undefined;
    const webhookActorId = cfg.actorId ?? `webhook:${source}`;
    // A minted id no other request can name: there is nothing to release, so it is confirmed now.
    const webhookSession = await bindSessionId({ tenantId: cfg.tenantId, actorId: webhookActorId, roles: [] });
    webhookSession.confirm();
    const { sessionId } = webhookSession;

    const ctx = kernel.createContext({
      tenantId: cfg.tenantId,
      actorId: webhookActorId,
      sessionId,
    });

    const payloadContent = body.payload !== undefined ? body.payload : body;
    const decision = await intake.admit(ctx, {
      source,
      eventId,
      producerToken: cfg.producerToken,
      declaredTenantId: cfg.tenantId,
      eventTimestampMs: tsMs,
      prompt,
      ...(goalId !== undefined ? { goalId } : {}),
      contextItems: [
        {
          id: `webhook:${source}:${eventId}`,
          source: `webhook:${source}`,
          tenantId: cfg.tenantId,
          kind: 'external_doc',
          content: payloadContent,
          tainted: true,
        },
      ],
    });
    await kernel.settleEvents();

    if (decision.status === 'deduplicated') {
      throw new HttpError(409, 'WEBHOOK_REPLAY', decision.reason ?? 'Duplicate webhook event.');
    }
    if (decision.status !== 'accepted') {
      throw new HttpError(403, decision.code ?? 'INTAKE_REJECTED', decision.reason ?? 'Webhook trigger rejected.');
    }

    webhookSeen.set(replayKey, nowMs);
    sendJson(res, 202, { accepted: true, taskId: decision.taskId, eventId, source });
  };

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const method = (req.method ?? 'GET').toUpperCase();
    const parsedUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    let segments: string[];
    try {
      segments = parsedUrl.pathname.split('/').filter(Boolean).map(decodeURIComponent);
    } catch {
      throw new HttpError(400, 'INVALID_URL', 'Malformed URL encoding in request path.');
    }

    const matched = matchRoutePolicy(method, segments);
    if (!matched) {
      throw new HttpError(404, 'NOT_FOUND', `Route ${method} ${parsedUrl.pathname} not found.`);
    }
    const { policy, params } = matched;

    if (policy.auth === 'public') {
      sendJson(res, 200, {
        status: 'ok',
        level: kernel.level,
        kits: kernel.plan.kits,
      });
      return;
    }

    if (policy.auth === 'webhook_hmac') {
      await handleWebhook(req, res, params.source!);
      return;
    }

    // All remaining endpoints require Bearer auth and any roles declared in SERVER_ROUTES.
    const principal = await authenticate(req);
    if (policy.roles && policy.roles.length > 0) {
      requireRole(principal, policy.roles);
    }

    switch (policy.id) {
      case 'tasks.create': {
        const tasks = kernel.getPort<TasksPort>(TASKS_PORT);
        if (!tasks) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${TASKS_PORT}" is not loaded.`);
        const body = parseJsonBody(await readRawBody(req, maxBodyBytes));
        if (typeof body.prompt !== 'string' || body.prompt.trim().length === 0) {
          throw new HttpError(400, 'INVALID_TASK', 'Task prompt must be a non-empty string.');
        }
        const requestedSession =
          (typeof body.sessionId === 'string' ? body.sessionId : undefined) ?? headerValue(req, 'x-session-id');
        const session = await bindSessionId(principal, requestedSession);
        const sessionId = session.sessionId;
        const ctx = makeContext(principal, req, { sessionId });

        let created: Awaited<ReturnType<TasksPort['createTask']>>;
        try {
          created = await tasks.createTask(ctx, {
            prompt: body.prompt,
            ...(typeof body.goalId === 'string' ? { goalId: body.goalId } : {}),
          });
        } catch (err) {
          session.release();
          throw err;
        }
        session.confirm();
        let task = created;
        if (body.run === true) {
          task = await tasks.runTask(ctx, created.id);
        }
        await kernel.settleEvents();
        sendJson(res, 201, { task, sessionId });
        return;
      }

      case 'tasks.get': {
        const tasks = kernel.getPort<TasksPort>(TASKS_PORT);
        if (!tasks) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${TASKS_PORT}" is not loaded.`);
        const ctx = makeContext(principal, req);
        const task = await tasks.getTask(ctx, params.id!);
        if (!task) throw new HttpError(404, 'TASK_NOT_FOUND', `Task "${params.id}" was not found.`);
        sendJson(res, 200, { task });
        return;
      }

      case 'tasks.run': {
        const tasks = kernel.getPort<TasksPort>(TASKS_PORT);
        if (!tasks) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${TASKS_PORT}" is not loaded.`);
        const ctx = makeContext(principal, req);
        const task = await tasks.runTask(ctx, params.id!);
        await kernel.settleEvents();
        sendJson(res, 200, { task });
        return;
      }

      case 'workers.run_pending': {
        const workers = kernel.getPort<WorkersPort>(WORKERS_PORT);
        if (!workers) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${WORKERS_PORT}" is not loaded.`);
        // Due timers fire first (when a scheduler is loaded): a timer's signal wakes the task parked
        // on it, and the woken task reaches the queue as events deliver.
        const timers = kernel.getPort<TimersPort>(TIMERS_PORT);
        const fired = timers ? await timers.fireDue() : undefined;
        if (fired && fired.leased > 0) await kernel.settleEvents();
        const summary = await workers.runPending();
        await kernel.settleEvents();
        const tenantOutcomes = summary.outcomes.filter((o) => o.tenantId === principal.tenantId);
        sendJson(res, 200, {
          summary: {
            leased: tenantOutcomes.length,
            outcomes: tenantOutcomes,
          },
          ...(fired
            ? { timers: { outcomes: fired.outcomes.filter((o) => o.tenantId === principal.tenantId) } }
            : {}),
        });
        return;
      }

      case 'approvals.list': {
        const approvals = kernel.getPort<ApprovalsPort>(APPROVALS_PORT);
        if (!approvals) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${APPROVALS_PORT}" is not loaded.`);
        const ctx = makeContext(principal, req);
        const status = parsedUrl.searchParams.get('status') as ApprovalStatus | null;
        const goalId = parsedUrl.searchParams.get('goalId');
        const taskId = parsedUrl.searchParams.get('taskId');
        const list = await approvals.listApprovals(ctx, {
          ...(status ? { status } : {}),
          ...(goalId ? { goalId } : {}),
          ...(taskId ? { taskId } : {}),
        });
        sendJson(res, 200, { approvals: list });
        return;
      }

      case 'approvals.get': {
        const approvals = kernel.getPort<ApprovalsPort>(APPROVALS_PORT);
        if (!approvals) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${APPROVALS_PORT}" is not loaded.`);
        const ctx = makeContext(principal, req);
        const approval = await approvals.getApproval(ctx, params.id!);
        if (!approval) throw new HttpError(404, 'APPROVAL_NOT_FOUND', `Approval "${params.id}" was not found.`);
        sendJson(res, 200, { approval });
        return;
      }

      case 'approvals.decide': {
        const approvals = kernel.getPort<ApprovalsPort>(APPROVALS_PORT);
        if (!approvals) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${APPROVALS_PORT}" is not loaded.`);
        const body = parseJsonBody(await readRawBody(req, maxBodyBytes));
        const input: DecideApprovalInput = {
          decision: body.decision as 'approved' | 'rejected',
          ...(typeof body.reason === 'string' ? { reason: body.reason } : {}),
          ...(typeof body.currentTargetStateHash === 'string'
            ? { currentTargetStateHash: body.currentTargetStateHash }
            : {}),
        };
        const ctx = makeContext(principal, req);
        const approval = await approvals.decideApproval(ctx, params.id!, input);
        await kernel.settleEvents();
        sendJson(res, 200, { approval });
        return;
      }

      case 'operations.list': {
        const operations = kernel.getPort<OperationsPort>(OPERATIONS_PORT);
        if (!operations) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${OPERATIONS_PORT}" is not loaded.`);
        const ctx = makeContext(principal, req);
        const status = parsedUrl.searchParams.get('status') as OperationStatus | null;
        const taskId = parsedUrl.searchParams.get('taskId');
        const list = await operations.listOperations(ctx, {
          ...(status ? { status } : {}),
          ...(taskId ? { taskId } : {}),
        });
        sendJson(res, 200, { operations: list });
        return;
      }

      case 'operations.reconcile': {
        const operations = kernel.getPort<OperationsPort>(OPERATIONS_PORT);
        if (!operations) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${OPERATIONS_PORT}" is not loaded.`);
        const body = parseJsonBody(await readRawBody(req, maxBodyBytes));
        const input: ReconcileOperationInput = {
          status: body.status as 'CONFIRMED' | 'REJECTED',
          ...(body.result !== undefined && typeof body.result === 'object' && body.result !== null
            ? { result: body.result as Readonly<Record<string, unknown>> }
            : {}),
          ...(typeof body.errorCode === 'string' ? { errorCode: body.errorCode } : {}),
          ...(typeof body.errorMessage === 'string' ? { errorMessage: body.errorMessage } : {}),
          ...(typeof body.note === 'string' ? { note: body.note } : {}),
        };
        const ctx = makeContext(principal, req);
        const operation = await operations.reconcileOperation(ctx, params.opKey!, input);
        await kernel.settleEvents();
        sendJson(res, 200, { operation });
        return;
      }

      case 'audit.verify': {
        const audit = kernel.getPort<AuditPort>(AUDIT_PORT);
        if (!audit) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${AUDIT_PORT}" is not loaded.`);
        const ctx = makeContext(principal, req);
        // review #95: `?anchor=<seq>:<hash>` (repeatable) names heads the caller kept outside the store.
        const anchors = parsedUrl.searchParams.getAll('anchor').map((raw) => {
          const match = /^([1-9]\d{0,15}):([0-9a-f]{64})$/.exec(raw);
          if (!match) throw new HttpError(400, 'INVALID_ANCHOR', 'An anchor is "<seq>:<64 hex digits>".');
          return { tenantId: principal.tenantId, seq: Number(match[1]), hash: match[2]! };
        });
        const verification = await audit.verifyChain(ctx, anchors.length > 0 ? { anchors } : undefined);
        sendJson(res, 200, { verification });
        return;
      }

      case 'audit.anchor': {
        const audit = kernel.getPort<AuditPort>(AUDIT_PORT);
        if (!audit) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${AUDIT_PORT}" is not loaded.`);
        const anchor = await audit.getAnchor(makeContext(principal, req));
        sendJson(res, 200, { anchor: anchor ?? null });
        return;
      }

      case 'audit.list': {
        const audit = kernel.getPort<AuditPort>(AUDIT_PORT);
        if (!audit) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${AUDIT_PORT}" is not loaded.`);
        const ctx = makeContext(principal, req);
        const taskId = parsedUrl.searchParams.get('taskId');
        const eventType = parsedUrl.searchParams.get('eventType');
        const limitRaw = parsedUrl.searchParams.get('limit');
        const entries = await audit.listEntries(ctx, {
          ...(taskId ? { taskId } : {}),
          ...(eventType ? { eventType } : {}),
          ...(limitRaw && /^\d+$/.test(limitRaw) ? { limit: Number(limitRaw) } : {}),
        });
        sendJson(res, 200, { entries });
        return;
      }

      case 'waiting.list': {
        const ctx = makeContext(principal, req);
        const snapshot = await collectWaitingSnapshot(kernel, ctx);
        sendJson(res, 200, snapshot);
        return;
      }

      case 'workspace.snapshot': {
        const ui = kernel.getPort<WorkspaceUiPort>(WORKSPACE_UI_PORT);
        if (!ui) {
          throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${WORKSPACE_UI_PORT}" is not loaded.`);
        }
        const ctx = makeContext(principal, req);
        const limitRaw = parsedUrl.searchParams.get('limit');
        const limit = limitRaw && /^\d+$/.test(limitRaw) ? Number(limitRaw) : undefined;
        const snapshot = await ui.getWorkspaceSnapshot(ctx, limit !== undefined ? { limit } : undefined);
        if (parsedUrl.searchParams.get('format') === 'html') {
          const html = await ui.renderSnapshotHtml(ctx, snapshot);
          res.writeHead(200, {
            'content-type': 'text/html; charset=utf-8',
            'content-length': Buffer.byteLength(html, 'utf8'),
          });
          res.end(html);
          return;
        }
        sendJson(res, 200, snapshot);
        return;
      }

      case 'workspace.run': {
        const ui = kernel.getPort<WorkspaceUiPort>(WORKSPACE_UI_PORT);
        if (!ui) {
          throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${WORKSPACE_UI_PORT}" is not loaded.`);
        }
        const ctx = makeContext(principal, req);
        const view = await ui.getRunView(ctx, params.id!);
        if (!view) {
          throw new HttpError(404, 'RUN_NOT_FOUND', `Run "${params.id}" was not found.`);
        }
        sendJson(res, 200, view);
        return;
      }

      // proposals@1
      case 'proposals.list': {
        const proposals = kernel.getPort<ProposalsPort>(PROPOSALS_PORT);
        if (!proposals) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${PROPOSALS_PORT}" is not loaded.`);
        const agentDefName = parsedUrl.searchParams.get('agentDefName');
        const stateRaw = parsedUrl.searchParams.get('state');
        if (stateRaw !== null && !PROPOSAL_STATES.includes(stateRaw as ProposalState)) {
          throw new HttpError(400, 'INVALID_PROPOSAL', `Invalid proposal state "${stateRaw}".`);
        }
        const list = await proposals.listProposals(makeContext(principal, req), {
          ...(agentDefName ? { agentDefName } : {}),
          ...(stateRaw ? { state: stateRaw as ProposalState } : {}),
        });
        sendJson(res, 200, { proposals: list });
        return;
      }

      case 'proposals.get': {
        const proposals = kernel.getPort<ProposalsPort>(PROPOSALS_PORT);
        if (!proposals) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${PROPOSALS_PORT}" is not loaded.`);
        const proposal = await proposals.getProposal(makeContext(principal, req), params.id!);
        if (!proposal) throw new HttpError(404, 'PROPOSAL_NOT_FOUND', `Proposal "${params.id}" was not found.`);
        sendJson(res, 200, { proposal });
        return;
      }

      case 'proposals.draft': {
        const proposals = kernel.getPort<ProposalsPort>(PROPOSALS_PORT);
        if (!proposals) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${PROPOSALS_PORT}" is not loaded.`);
        const body = parseJsonBody(await readRawBody(req, maxBodyBytes));
        if (typeof body.agentDefName !== 'string' || body.agentDefName.trim().length === 0) {
          throw new HttpError(400, 'INVALID_PROPOSAL', 'agentDefName must be a non-empty string.');
        }
        const maxRuns =
          typeof body.maxRuns === 'number' && Number.isInteger(body.maxRuns) && body.maxRuns > 0
            ? body.maxRuns
            : undefined;
        const proposal = await proposals.draftProposal(makeContext(principal, req), {
          agentDefName: body.agentDefName.trim(),
          ...(maxRuns !== undefined ? { maxRuns } : {}),
        });
        await kernel.settleEvents();
        sendJson(res, 201, { proposal });
        return;
      }

      case 'proposals.reject': {
        const proposals = kernel.getPort<ProposalsPort>(PROPOSALS_PORT);
        if (!proposals) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${PROPOSALS_PORT}" is not loaded.`);
        const body = parseJsonBody(await readRawBody(req, maxBodyBytes));
        if (typeof body.reason !== 'string' || body.reason.trim().length === 0) {
          throw new HttpError(400, 'INVALID_PROPOSAL', 'Rejection reason must be a non-empty string.');
        }
        const proposal = await proposals.rejectProposal(makeContext(principal, req), {
          proposalId: params.id!,
          reason: body.reason.trim(),
        });
        await kernel.settleEvents();
        sendJson(res, 200, { proposal });
        return;
      }

      // releases@1
      case 'releases.list': {
        const releases = kernel.getPort<ReleasesPort>(RELEASES_PORT);
        if (!releases) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${RELEASES_PORT}" is not loaded.`);
        const name = parsedUrl.searchParams.get('name');
        const stateRaw = parsedUrl.searchParams.get('state');
        const validStates: readonly ReleaseState[] = [
          'candidate',
          'active',
          'blocked',
          'superseded',
          'rolled_back',
          'revoked',
        ];
        if (stateRaw !== null && !validStates.includes(stateRaw as ReleaseState)) {
          throw new HttpError(400, 'INVALID_RELEASE', `Invalid release state "${stateRaw}".`);
        }
        const list = await releases.listReleases(makeContext(principal, req), {
          ...(name ? { name } : {}),
          ...(stateRaw ? { state: stateRaw as ReleaseState } : {}),
        });
        sendJson(res, 200, { releases: list });
        return;
      }

      case 'releases.active': {
        const releases = kernel.getPort<ReleasesPort>(RELEASES_PORT);
        if (!releases) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${RELEASES_PORT}" is not loaded.`);
        const name = parsedUrl.searchParams.get('name') ?? undefined;
        const release = await releases.getActiveRelease(makeContext(principal, req), name);
        sendJson(res, 200, { release: release ?? null });
        return;
      }

      case 'releases.get': {
        const releases = kernel.getPort<ReleasesPort>(RELEASES_PORT);
        if (!releases) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${RELEASES_PORT}" is not loaded.`);
        const release = await releases.getRelease(makeContext(principal, req), params.id!);
        if (!release) throw new HttpError(404, 'RELEASE_NOT_FOUND', `Release "${params.id}" was not found.`);
        sendJson(res, 200, { release });
        return;
      }

      case 'releases.create': {
        const releases = kernel.getPort<ReleasesPort>(RELEASES_PORT);
        if (!releases) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${RELEASES_PORT}" is not loaded.`);
        const body = parseJsonBody(await readRawBody(req, maxBodyBytes));
        if (typeof body.agentDefId !== 'string' || body.agentDefId.trim().length === 0) {
          throw new HttpError(400, 'INVALID_RELEASE', 'agentDefId must be a non-empty string.');
        }
        const release = await releases.createCandidate(makeContext(principal, req), {
          agentDefId: body.agentDefId.trim(),
          ...(typeof body.name === 'string' && body.name.trim().length > 0 ? { name: body.name.trim() } : {}),
          ...(typeof body.minCompatibleVersion === 'number' && Number.isInteger(body.minCompatibleVersion)
            ? { minCompatibleVersion: body.minCompatibleVersion }
            : {}),
          ...(typeof body.description === 'string' ? { description: body.description } : {}),
        });
        await kernel.settleEvents();
        sendJson(res, 201, { release });
        return;
      }

      case 'releases.rollback': {
        const releases = kernel.getPort<ReleasesPort>(RELEASES_PORT);
        if (!releases) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${RELEASES_PORT}" is not loaded.`);
        const body = parseJsonBody(await readRawBody(req, maxBodyBytes));
        const release = await releases.rollback(makeContext(principal, req), {
          ...(typeof body.name === 'string' ? { name: body.name } : {}),
          ...(typeof body.toReleaseId === 'string' ? { toReleaseId: body.toReleaseId } : {}),
          ...(typeof body.reason === 'string' ? { reason: body.reason } : {}),
        });
        await kernel.settleEvents();
        sendJson(res, 200, { release });
        return;
      }

      case 'releases.evaluate': {
        const releases = kernel.getPort<ReleasesPort>(RELEASES_PORT);
        if (!releases) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${RELEASES_PORT}" is not loaded.`);
        const body = parseJsonBody(await readRawBody(req, maxBodyBytes));
        if (typeof body.suite !== 'string' || body.suite.trim().length === 0) {
          throw new HttpError(400, 'INVALID_RELEASE', 'suite must be a non-empty string.');
        }
        const release = await releases.evaluateRelease(makeContext(principal, req), {
          releaseId: params.id!,
          suite: body.suite.trim(),
          ...(typeof body.repeats === 'number' && Number.isInteger(body.repeats) && body.repeats > 0
            ? { repeats: body.repeats }
            : {}),
          ...(body.criteria && typeof body.criteria === 'object' && !Array.isArray(body.criteria)
            ? { criteria: body.criteria as ReleaseGateCriteria }
            : {}),
          ...(typeof body.maxJudgeCostUsd === 'number' && Number.isFinite(body.maxJudgeCostUsd)
            ? { maxJudgeCostUsd: body.maxJudgeCostUsd }
            : {}),
        });
        await kernel.settleEvents();
        sendJson(res, 200, { release });
        return;
      }

      case 'releases.promote': {
        const releases = kernel.getPort<ReleasesPort>(RELEASES_PORT);
        if (!releases) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${RELEASES_PORT}" is not loaded.`);
        const body = parseJsonBody(await readRawBody(req, maxBodyBytes));
        const release = await releases.promote(makeContext(principal, req), {
          releaseId: params.id!,
          ...(typeof body.evalRunId === 'string' ? { evalRunId: body.evalRunId } : {}),
          ...(body.criteria && typeof body.criteria === 'object' && !Array.isArray(body.criteria)
            ? { criteria: body.criteria as ReleaseGateCriteria }
            : {}),
          ...(body.allowCostIncrease === true ? { allowCostIncrease: true } : {}),
          ...(body.bootstrap === true ? { bootstrap: true } : {}),
        });
        await kernel.settleEvents();
        sendJson(res, 200, { release });
        return;
      }

      case 'releases.revoke': {
        const releases = kernel.getPort<ReleasesPort>(RELEASES_PORT);
        if (!releases) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${RELEASES_PORT}" is not loaded.`);
        const body = parseJsonBody(await readRawBody(req, maxBodyBytes));
        if (typeof body.reason !== 'string' || body.reason.trim().length === 0) {
          throw new HttpError(400, 'INVALID_RELEASE', 'Revoke reason must be a non-empty string.');
        }
        const release = await releases.revokeRelease(makeContext(principal, req), {
          releaseId: params.id!,
          reason: body.reason.trim(),
        });
        await kernel.settleEvents();
        sendJson(res, 200, { release });
        return;
      }

      // evals@1
      case 'evals.suites.list': {
        const evals = kernel.getPort<EvalsPort>(EVALS_PORT);
        if (!evals) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${EVALS_PORT}" is not loaded.`);
        const suites = await evals.listSuites(makeContext(principal, req));
        sendJson(res, 200, { suites });
        return;
      }

      case 'evals.cases.list': {
        const evals = kernel.getPort<EvalsPort>(EVALS_PORT);
        if (!evals) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${EVALS_PORT}" is not loaded.`);
        const cases = await evals.listCases(makeContext(principal, req), params.suite!);
        sendJson(res, 200, { cases });
        return;
      }

      case 'evals.capture': {
        const evals = kernel.getPort<EvalsPort>(EVALS_PORT);
        if (!evals) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${EVALS_PORT}" is not loaded.`);
        const body = parseJsonBody(await readRawBody(req, maxBodyBytes));
        if (typeof body.suite !== 'string' || body.suite.trim().length === 0) {
          throw new HttpError(400, 'INVALID_EVAL_CAPTURE', 'suite must be a non-empty string.');
        }
        if (typeof body.runId !== 'string' && typeof body.taskId !== 'string') {
          throw new HttpError(400, 'INVALID_EVAL_CAPTURE', 'Either runId or taskId is required.');
        }
        const evalCase = await evals.captureCase(makeContext(principal, req), {
          suite: body.suite.trim(),
          ...(typeof body.runId === 'string' ? { runId: body.runId } : {}),
          ...(typeof body.taskId === 'string' ? { taskId: body.taskId } : {}),
          ...(typeof body.name === 'string' ? { name: body.name } : {}),
          ...(body.heldOut === true ? { heldOut: true } : {}),
          ...(body.expect && typeof body.expect === 'object' && !Array.isArray(body.expect)
            ? { expect: body.expect as EvalExpectation }
            : {}),
        });
        await kernel.settleEvents();
        sendJson(res, 201, { evalCase });
        return;
      }

      case 'evals.suites.run': {
        const evals = kernel.getPort<EvalsPort>(EVALS_PORT);
        if (!evals) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${EVALS_PORT}" is not loaded.`);
        const body = parseJsonBody(await readRawBody(req, maxBodyBytes));
        const report = await evals.runSuite(makeContext(principal, req), params.suite!, {
          ...(typeof body.repeats === 'number' && Number.isInteger(body.repeats) && body.repeats > 0
            ? { repeats: body.repeats }
            : {}),
          ...(typeof body.agentDefId === 'string' ? { agentDefId: body.agentDefId } : {}),
          ...(typeof body.maxJudgeCostUsd === 'number' && Number.isFinite(body.maxJudgeCostUsd)
            ? { maxJudgeCostUsd: body.maxJudgeCostUsd }
            : {}),
        });
        await kernel.settleEvents();
        sendJson(res, 200, { report });
        return;
      }

      case 'evals.runs.get': {
        const evals = kernel.getPort<EvalsPort>(EVALS_PORT);
        if (!evals) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${EVALS_PORT}" is not loaded.`);
        const report = await evals.getReport(makeContext(principal, req), params.id!);
        if (!report) throw new HttpError(404, 'EVAL_RUN_NOT_FOUND', `Eval run "${params.id}" was not found.`);
        sendJson(res, 200, { report });
        return;
      }

      // diagnostics@1
      case 'diagnostics.runs.list': {
        const diagnostics = kernel.getPort<DiagnosticsPort>(DIAGNOSTICS_PORT);
        if (!diagnostics) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${DIAGNOSTICS_PORT}" is not loaded.`);
        const status = parsedUrl.searchParams.get('status') ?? undefined;
        const category = parsedUrl.searchParams.get('category') ?? undefined;
        const feedback = parsedUrl.searchParams.get('feedback') ?? undefined;
        const limitRaw = parsedUrl.searchParams.get('limit');
        const includeShadow = parsedUrl.searchParams.get('includeShadow') === 'true';
        const runs = await diagnostics.listRuns(makeContext(principal, req), {
          ...(status ? { status } : {}),
          ...(category && RUN_CATEGORIES.includes(category as RunCategory)
            ? { category: category as RunCategory }
            : {}),
          ...(feedback === 'up' || feedback === 'down' ? { feedback } : {}),
          ...(limitRaw && /^\d+$/.test(limitRaw) ? { limit: Number(limitRaw) } : {}),
          includeShadow,
        });
        sendJson(res, 200, { runs });
        return;
      }

      case 'diagnostics.runs.get': {
        const diagnostics = kernel.getPort<DiagnosticsPort>(DIAGNOSTICS_PORT);
        if (!diagnostics) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${DIAGNOSTICS_PORT}" is not loaded.`);
        const ctx = makeContext(principal, req);
        const summary = await diagnostics.getRun(ctx, params.id!);
        if (!summary) throw new HttpError(404, 'RUN_NOT_FOUND', `Run "${params.id}" was not found.`);
        const feedback = await diagnostics.listFeedback(ctx, params.id!);
        sendJson(res, 200, { summary, feedback });
        return;
      }

      case 'diagnostics.reports.get': {
        const diagnostics = kernel.getPort<DiagnosticsPort>(DIAGNOSTICS_PORT);
        if (!diagnostics) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${DIAGNOSTICS_PORT}" is not loaded.`);
        const by = parsedUrl.searchParams.get('by') ?? 'category';
        if (!REPORT_GROUPINGS.includes(by as ReportGrouping)) {
          throw new HttpError(400, 'INVALID_REPORT_GROUPING', `Invalid report grouping "${by}".`);
        }
        const includeShadow = parsedUrl.searchParams.get('includeShadow') === 'true';
        const report = await diagnostics.report(makeContext(principal, req), by as ReportGrouping, { includeShadow });
        sendJson(res, 200, { report });
        return;
      }

      case 'diagnostics.feedback.create': {
        const diagnostics = kernel.getPort<DiagnosticsPort>(DIAGNOSTICS_PORT);
        if (!diagnostics) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${DIAGNOSTICS_PORT}" is not loaded.`);
        const body = parseJsonBody(await readRawBody(req, maxBodyBytes));
        if (body.rating !== 'up' && body.rating !== 'down') {
          throw new HttpError(400, 'INVALID_FEEDBACK', 'Feedback rating must be "up" or "down".');
        }
        if (typeof body.runId !== 'string' && typeof body.taskId !== 'string') {
          throw new HttpError(400, 'INVALID_FEEDBACK', 'Either runId or taskId is required.');
        }
        const source = typeof body.source === 'string' ? body.source : 'person';
        if (!FEEDBACK_SOURCES.includes(source as FeedbackSource)) {
          throw new HttpError(400, 'INVALID_FEEDBACK', `Invalid feedback source "${source}".`);
        }
        const labels = Array.isArray(body.labels)
          ? body.labels.filter((l): l is string => typeof l === 'string')
          : undefined;
        const record = await diagnostics.recordFeedback(makeContext(principal, req), {
          ...(typeof body.runId === 'string' ? { runId: body.runId } : {}),
          ...(typeof body.taskId === 'string' ? { taskId: body.taskId } : {}),
          rating: body.rating,
          ...(typeof body.comment === 'string' ? { comment: body.comment } : {}),
          ...(typeof body.correction === 'string' ? { correction: body.correction } : {}),
          ...(labels !== undefined ? { labels } : {}),
          source: source as FeedbackSource,
        });
        await kernel.settleEvents();
        sendJson(res, 201, { feedback: record });
        return;
      }

      case 'diagnostics.sessions.list': {
        const diagnostics = kernel.getPort<DiagnosticsPort>(DIAGNOSTICS_PORT);
        if (!diagnostics) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${DIAGNOSTICS_PORT}" is not loaded.`);
        const limitRaw = parsedUrl.searchParams.get('limit');
        const sessions = await diagnostics.listSessions(
          makeContext(principal, req),
          limitRaw && /^\d+$/.test(limitRaw) ? { limit: Number(limitRaw) } : {}
        );
        sendJson(res, 200, { sessions });
        return;
      }

      case 'diagnostics.sessions.get': {
        const diagnostics = kernel.getPort<DiagnosticsPort>(DIAGNOSTICS_PORT);
        if (!diagnostics) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${DIAGNOSTICS_PORT}" is not loaded.`);
        const session = await diagnostics.getSession(makeContext(principal, req), params.id!);
        if (!session) throw new HttpError(404, 'SESSION_NOT_FOUND', `Session "${params.id}" was not found.`);
        sendJson(res, 200, { session });
        return;
      }

      // memory@1
      case 'memory.claims.list': {
        const memory = kernel.getPort<MemoryPort>(MEMORY_PORT);
        if (!memory) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${MEMORY_PORT}" is not loaded.`);
        const query = parsedUrl.searchParams.get('query') ?? undefined;
        const sourceId = parsedUrl.searchParams.get('sourceId') ?? undefined;
        const limitRaw = parsedUrl.searchParams.get('limit');
        const kinds = parsedUrl.searchParams
          .getAll('kind')
          .filter((k): k is MemoryClaimKind => k === 'fact' || k === 'episode' || k === 'preference');
        const statuses = parsedUrl.searchParams
          .getAll('status')
          .filter((s): s is MemoryClaimStatus => s === 'candidate' || s === 'verified' || s === 'invalidated');
        const claims = await memory.queryClaims(makeContext(principal, req), {
          ...(query !== undefined ? { query } : {}),
          ...(kinds.length > 0 ? { kinds } : {}),
          ...(statuses.length > 0 ? { statuses } : {}),
          ...(sourceId !== undefined ? { sourceId } : {}),
          ...(limitRaw && /^\d+$/.test(limitRaw) ? { limit: Number(limitRaw) } : {}),
        });
        sendJson(res, 200, { claims });
        return;
      }

      case 'memory.claims.get': {
        const memory = kernel.getPort<MemoryPort>(MEMORY_PORT);
        if (!memory) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${MEMORY_PORT}" is not loaded.`);
        const claim = await memory.getClaim(makeContext(principal, req), params.id!);
        if (!claim) throw new HttpError(404, 'MEMORY_CLAIM_NOT_FOUND', `Memory claim "${params.id}" was not found.`);
        sendJson(res, 200, { claim });
        return;
      }

      case 'memory.claims.verify': {
        const memory = kernel.getPort<MemoryPort>(MEMORY_PORT);
        if (!memory) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${MEMORY_PORT}" is not loaded.`);
        const claim = await memory.verifyClaim(makeContext(principal, req), params.id!);
        await kernel.settleEvents();
        sendJson(res, 200, { claim });
        return;
      }

      case 'memory.claims.invalidate': {
        const memory = kernel.getPort<MemoryPort>(MEMORY_PORT);
        if (!memory) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${MEMORY_PORT}" is not loaded.`);
        const body = parseJsonBody(await readRawBody(req, maxBodyBytes));
        const reason = typeof body.reason === 'string' ? body.reason : undefined;
        const claim = await memory.invalidateClaim(makeContext(principal, req), params.id!, reason);
        await kernel.settleEvents();
        sendJson(res, 200, { claim });
        return;
      }

      // budget@1
      case 'budget.kill_switch.get': {
        const budget = kernel.getPort<BudgetPort>(BUDGET_PORT);
        if (!budget) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${BUDGET_PORT}" is not loaded.`);
        const enabled = await budget.isKillSwitchEnabled(makeContext(principal, req));
        sendJson(res, 200, { tenantId: principal.tenantId, enabled });
        return;
      }

      case 'budget.kill_switch.set': {
        const budget = kernel.getPort<BudgetPort>(BUDGET_PORT);
        if (!budget) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${BUDGET_PORT}" is not loaded.`);
        const body = parseJsonBody(await readRawBody(req, maxBodyBytes));
        if (typeof body.enabled !== 'boolean') {
          throw new HttpError(400, 'INVALID_KILL_SWITCH', 'Field "enabled" must be a boolean.');
        }
        const reason = typeof body.reason === 'string' ? body.reason : undefined;
        await budget.setKillSwitch(makeContext(principal, req), body.enabled, reason);
        await kernel.settleEvents();
        sendJson(res, 200, {
          tenantId: principal.tenantId,
          enabled: body.enabled,
          ...(reason !== undefined ? { reason } : {}),
        });
        return;
      }

      case 'retention.prune': {
        const body = parseJsonBody(await readRawBody(req, maxBodyBytes));
        const hasDays = body.olderThanDays !== undefined;
        const hasBefore = body.beforeIso !== undefined;
        if (hasDays && hasBefore) {
          throw new HttpError(400, 'INVALID_RETENTION', 'Provide either "olderThanDays" or "beforeIso", not both.');
        }
        if (!hasDays && !hasBefore) {
          throw new HttpError(400, 'INVALID_RETENTION', 'Field "olderThanDays" or "beforeIso" is required.');
        }
        const ctx = makeContext(principal, req);
        let beforeIso: string;
        if (hasBefore) {
          if (typeof body.beforeIso !== 'string' || !Number.isFinite(Date.parse(body.beforeIso))) {
            throw new HttpError(400, 'INVALID_RETENTION', 'Field "beforeIso" must be a valid ISO-8601 timestamp.');
          }
          beforeIso = new Date(Date.parse(body.beforeIso)).toISOString();
        } else {
          if (typeof body.olderThanDays !== 'number' || !Number.isFinite(body.olderThanDays) || body.olderThanDays < 0) {
            throw new HttpError(400, 'INVALID_RETENTION', 'Field "olderThanDays" must be a non-negative finite number.');
          }
          beforeIso = new Date(ctx.nowMs() - body.olderThanDays * 24 * 60 * 60 * 1000).toISOString();
        }

        type RetentionTarget = 'tasks' | 'feedback' | 'evals' | 'events';
        const validTargets: readonly RetentionTarget[] = ['tasks', 'feedback', 'evals', 'events'];
        let explicit = false;
        let selected: Set<RetentionTarget>;
        if (body.targets !== undefined) {
          if (
            !Array.isArray(body.targets) ||
            body.targets.length === 0 ||
            !body.targets.every((t): t is RetentionTarget => typeof t === 'string' && validTargets.includes(t as RetentionTarget))
          ) {
            throw new HttpError(
              400,
              'INVALID_RETENTION',
              `Field "targets" must be a non-empty array of ${validTargets.join(', ')}.`
            );
          }
          explicit = true;
          selected = new Set(body.targets);
        } else {
          selected = new Set(validTargets);
        }

        let tasksResult: PruneTasksResult | undefined;
        let feedbackResult: PruneFeedbackResult | undefined;
        let evalsResult: PruneRecordingsResult | undefined;
        let eventsResult: PruneEventsResult | undefined;

        if (selected.has('tasks')) {
          const tasks = kernel.getPort<TasksPort>(TASKS_PORT);
          if (tasks?.pruneTasks) {
            tasksResult = await tasks.pruneTasks(ctx, { beforeIso });
          } else if (explicit) {
            throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${TASKS_PORT}" does not support pruneTasks.`);
          }
        }
        if (selected.has('feedback')) {
          const diagnostics = kernel.getPort<DiagnosticsPort>(DIAGNOSTICS_PORT);
          if (diagnostics?.pruneFeedback) {
            feedbackResult = await diagnostics.pruneFeedback(ctx, { beforeIso });
          } else if (explicit) {
            throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${DIAGNOSTICS_PORT}" does not support pruneFeedback.`);
          }
        }
        if (selected.has('evals')) {
          const evals = kernel.getPort<EvalsPort>(EVALS_PORT);
          if (evals) {
            evalsResult = await evals.pruneRecordings(ctx, { beforeIso });
          } else if (explicit) {
            throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${EVALS_PORT}" is not loaded.`);
          }
        }
        if (selected.has('events')) {
          await kernel.settleEvents();
          eventsResult = await kernel.pruneEvents(principal.tenantId, { beforeIso });
        }

        sendJson(res, 200, {
          tenantId: principal.tenantId,
          before: beforeIso,
          ...(tasksResult ? { tasks: tasksResult } : {}),
          ...(feedbackResult ? { feedback: feedbackResult } : {}),
          ...(evalsResult ? { evals: evalsResult } : {}),
          ...(eventsResult ? { events: eventsResult } : {}),
        });
        return;
      }

      case 'health':
      case 'webhooks.receive':
        throw new HttpError(404, 'NOT_FOUND', `Route ${method} ${parsedUrl.pathname} not found.`);

      default: {
        const _never: never = policy.id;
        throw new HttpError(404, 'NOT_FOUND', `Unhandled route ${String(_never)}.`);
      }
    }
  };

  const server = createServer((req, res) => {
    void handleRequest(req, res).catch((err) => {
      const httpErr = mapDomainError(err);
      if (!res.headersSent) {
        sendJson(res, httpErr.status, { error: httpErr.code, message: httpErr.message });
      } else {
        res.end();
      }
    });
  });

  let workerTimer: ReturnType<typeof setInterval> | undefined;
  let workerTickInFlight: Promise<void> | undefined;
  let closing = false;

  return {
    server,
    listen(port = 0, host = '127.0.0.1') {
      return new Promise((resolvePromise, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          server.removeListener('error', reject);
          if (options.workerLoop?.enabled && !closing && workerTimer === undefined) {
            const intervalMs = Math.max(10, Math.floor(options.workerLoop.intervalMs ?? 500));
            const limit = options.workerLoop.limit;
            const onError = options.workerLoop.onError;
            const runTick = () => {
              if (closing || workerTickInFlight) return;
              workerTickInFlight = runServerWorkerTick(kernel, limit !== undefined ? { limit } : undefined)
                .then(() => undefined)
                .catch((err) => {
                  onError?.(err);
                })
                .finally(() => {
                  workerTickInFlight = undefined;
                });
            };
            workerTimer = setInterval(runTick, intervalMs);
            workerTimer.unref?.();
          }
          const addr = server.address() as { address: string; port: number };
          resolvePromise({
            host: addr.address,
            port: addr.port,
            url: `http://${addr.address}:${addr.port}`,
          });
        });
      });
    },
    async close() {
      closing = true;
      if (workerTimer !== undefined) {
        clearInterval(workerTimer);
        workerTimer = undefined;
      }
      if (workerTickInFlight !== undefined) {
        await workerTickInFlight;
      }
      return new Promise<void>((resolvePromise, reject) => {
        if (!server.listening) {
          resolvePromise();
          return;
        }
        server.close((err) => (err ? reject(err) : resolvePromise()));
      });
    },
  };
}
