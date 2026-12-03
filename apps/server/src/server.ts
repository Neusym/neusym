import { AsyncLocalStorage } from 'node:async_hooks';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type RequestListener, type Server, type ServerResponse } from 'node:http';
import { createServer as createTlsServer, type Server as TlsServer } from 'node:https';
import { A2A_PORT, type A2aPort } from '@neusym/contract-a2a';
import type { A2aMessage } from '@neusym/contract-a2a-transport';
import {
  APPROVALS_PORT,
  type ApprovalsPort,
} from '@neusym/contract-approvals';
import {
  EVENT_ROUTER_PORT,
  type EventRouteDefinition,
  type EventRouteMode,
  type EventRouterPort,
  type RoutingDecisionStatus,
} from '@neusym/contract-event-router';
import {
  CODE_WEBHOOK_REPLAY_RECORD_FULL,
  createWebhookReplayRecord,
  IDENTITY_PORT,
  type IdentityDriver,
} from '@neusym/contract-identity';
import { INTAKE_PORT, type IntakePort } from '@neusym/contract-intake';
import {
  OPERATIONS_PORT,
  type OperationsPort,
} from '@neusym/contract-operations';
import { QUEUE_PORT, type QueueDriver } from '@neusym/contract-queue';
import {
  WORKER_ROLE_RE,
  type TaskRecord,
  type TasksPort,
} from '@neusym/contract-tasks';
import { TOOLS_PORT, type ToolsPort } from '@neusym/contract-tools';
import {
  TASK_QUEUE,
  taskQueueForRole,
} from '@neusym/contract-workers';
import type { Kernel, KernelReadiness } from '@neusym/kernel';
import {
  isValidSessionId,
  readEventPath,
  type CaptureLevel,
  type RuntimeContext,
  type StoredEvent,
  isCaptureLevel,
} from '@neusym/sdk';
import {
  deriveRoutePermission,
  EVENT_STREAM_FIELDS,
  matchRoutePolicy,
  principalHasPermission,
} from './route-policy.js';
import {
  createTrustedProducerTokens,
  onboardTenant,
  runWorkerSweepTick,
  WorkerSweepState,
  type WorkerSweepKernel,
  type WorkerSweepReport,
} from '@neusym/operator';
import {
  headerValue,
  HttpError,
  mapDomainError,
  parseJsonBody,
  readRawBody,
  RESPONSE_TAKEN,
  safeStringEqual,
  SECURITY_HEADERS,
  sendJson,
  sha256Buf,
} from './http.js';
import type {
  OperatorServerHandle,
  OperatorServerOptions,
  ReadinessFailure,
  ServerPrincipal,
  ServerRole,
} from './options.js';
import { API_SOURCE_PREFIX, apiSourceOf, type RouteHandlers, type RouteScope } from './routes/scope.js';
import { createAdminRoutes } from './routes/admin.js';
import { createTaskRoutes } from './routes/tasks.js';
import { createGovernanceRoutes } from './routes/governance.js';
import { createKnowledgeRoutes } from './routes/knowledge.js';
import { createReleaseRoutes } from './routes/releases.js';
import { createClientAddressResolver } from './client-address.js';
import { PROMETHEUS_CONTENT_TYPE, ServerMetrics } from './metrics.js';
import { createMemoryRateLimiter, type RateLimitDecision, type ServerRateLimiter } from './rate-limit.js';
import { createServerIds, serverSystemClock } from './workspace.js';

export { mapDomainError } from './http.js';
export * from './options.js';

/**
 * Runs one server worker pass: drains pending cross-process events, fires due timers, sweeps unknown
 * ops & stalled sagas, then runs queued worker jobs. `runWorkerSweepTick` from `@neusym/operator`,
 * which the CLI's `work` runs too; `tasksLeased` is its `jobsLeased` under the name this had.
 */
export async function runServerWorkerTick(
  kernel: WorkerSweepKernel,
  options?: {
    readonly limit?: number;
    readonly refill?: boolean;
    readonly tenantIds?: readonly string[];
    /** Told when one tenant's sweep fails; the other tenants are still swept. */
    readonly onTenantError?: (tenantId: string, err: unknown) => void;
  }
): Promise<WorkerSweepReport & { readonly tasksLeased: number }> {
  const report = await runWorkerSweepTick(kernel, {
    ...(options?.limit !== undefined ? { limit: options.limit } : {}),
    ...(options?.refill !== undefined ? { refill: options.refill } : {}),
    ...(options?.tenantIds !== undefined ? { tenantIds: options.tenantIds } : {}),
    ...(options?.onTenantError !== undefined ? { onTenantError: options.onTenantError } : {}),
  });
  return { ...report, tasksLeased: report.jobsLeased };
}

const DEFAULT_REPLAY_WINDOW_MS = 300_000;
const DEFAULT_MAX_WEBHOOK_REPLAY_ENTRIES_PER_SOURCE = 10_000;
const DEFAULT_MAX_BODY_BYTES = 1_048_576;
const DEFAULT_MAX_PROMPT_CHARS = 32_768;
/**
 * Below the 60 s a load balancer or reverse proxy commonly allows a response (nginx, AWS ALB), so a
 * long run is answered `202` by the server rather than cut off by the proxy.
 */
const DEFAULT_SYNC_RUN_WAIT_MS = 30_000;
const DEFAULT_MAX_CONCURRENT_REQUESTS = 256;
const DEFAULT_RATE_LIMIT_WINDOW_MS = 60_000;
const DEFAULT_RATE_LIMIT_MAX_REQUESTS = 600;
const DEFAULT_RATE_LIMIT_MAX_BUCKETS = 10_000;
const DEFAULT_HEADERS_TIMEOUT_MS = 15_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;
const DEFAULT_KEEP_ALIVE_TIMEOUT_MS = 5_000;
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_ARTIFACT_RESPONSE_BYTES = 1_048_576;
/** The oldest TLS version a `tls` server accepts, with its first certificate and every renewed one. */
const TLS_MIN_VERSION = 'TLSv1.2';
/** Events one read of a stream takes; a full page is followed by another read at once. */
const EVENT_STREAM_PAGE = 200;
/** A stream reads when the kernel says its tenant's log changed; this poll only catches what no hint named. */
const DEFAULT_EVENT_STREAM_POLL_MS = 15_000;
const DEFAULT_READINESS_TIMEOUT_MS = 2_000;
/** An `X-Request-Id` a caller sends is kept when it looks like an id; otherwise the server makes one. */
const REQUEST_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
/** A readiness answer younger than this is reused: probes from many load balancers cost one check. */
const READINESS_REUSE_MS = 1_000;
/** The `UNKNOWN` operations count is read again at most this often, and for at most this many tenants. */
const OPERATIONS_UNKNOWN_REUSE_MS = 15_000;
const OPERATIONS_UNKNOWN_MAX_TENANTS = 200;
const DEFAULT_MAX_EVENT_STREAMS = 64;
const DEFAULT_MAX_EVENT_STREAMS_PER_TENANT = 8;
const DEFAULT_MAX_EVENT_STREAM_SECONDS = 900;
const DEFAULT_EVENT_STREAM_KEEPALIVE_MS = 15_000;
const DEFAULT_EVENT_STREAM_DRAIN_TIMEOUT_MS = 30_000;
const EVENT_CURSOR_RE = /^\d{1,15}$/;
/**
 * Computes the canonical `sha256=<hex>` HMAC signature header for `POST /webhooks/:source`.
 * Binds `source`, `timestampMs`, `eventId`, and `rawBody` so a signed request cannot be replayed
 * under a different `X-Neusym-Event-Id` or webhook source path.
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

function projectStreamEvent(ev: StoredEvent): Record<string, unknown> {
  const out: Record<string, unknown> = {
    seq: ev.seq,
    id: ev.id,
    type: ev.type,
    source: ev.source,
    occurredAt: ev.occurredAt,
    ...(ev.taskId !== undefined ? { taskId: ev.taskId } : {}),
    ...(ev.runId !== undefined ? { runId: ev.runId } : {}),
    ...(ev.actorId !== undefined ? { actorId: ev.actorId } : {}),
    ...(ev.sessionId !== undefined ? { sessionId: ev.sessionId } : {}),
  };
  const allowedFields = EVENT_STREAM_FIELDS[ev.type];
  if (allowedFields && ev.payload !== null && typeof ev.payload === 'object' && !Array.isArray(ev.payload)) {
    const raw = ev.payload as Record<string, unknown>;
    const projected: Record<string, string | number | boolean> = {};
    for (const field of allowedFields) {
      if (!Object.hasOwn(raw, field)) continue;
      const val = raw[field];
      if (typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean') {
        projected[field] = val;
      }
    }
    out.payload = projected;
  }
  return out;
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
  /** The kernel new requests and worker ticks start on; a reload swaps it (`useKernel`). */
  let activeKernel = options.workspace ? options.workspace.kernel : options.getKernel ? options.getKernel() : options.kernel;
  // A request (and a worker tick) runs on the kernel that was current when it started, to its end,
  // even when a reload swaps in another meanwhile: a context one kernel issued is refused by another
  // (CONTEXT_NOT_ISSUED). `kernel` stands for that kernel: inside a request it resolves to the one
  // the request runs on (`pinnedKernel`), elsewhere to the active one.
  const pinnedKernel = new AsyncLocalStorage<Kernel>();
  const kernel = new Proxy({} as Kernel, {
    get(_target, prop) {
      const target = pinnedKernel.getStore() ?? activeKernel;
      const value: unknown = Reflect.get(target, prop, target);
      return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
    has(_target, prop) {
      return prop in (pinnedKernel.getStore() ?? activeKernel);
    },
  });
  /** Leases the current kernel for one request or worker tick (a no-op lease without `workspace`). */
  const leaseKernel = (): { readonly kernel: Kernel; release(): void } => {
    if (options.workspace) {
      const lease = options.workspace.acquire();
      useKernel(lease.kernel);
      return lease;
    }
    if (options.getKernel) useKernel(options.getKernel());
    return { kernel: activeKernel, release: () => undefined };
  };
  const clock = options.clock ?? serverSystemClock;
  const ids = options.ids ?? createServerIds();
  const publicAgentCardTenantId = options.publicAgentCardTenantId?.trim() || undefined;
  if (options.exposePublicAgentCard === true && publicAgentCardTenantId === undefined) {
    throw new Error('exposePublicAgentCard needs publicAgentCardTenantId: the tenant whose agent card is served without a token.');
  }
  const replayWindowMs = options.webhookReplayWindowMs ?? DEFAULT_REPLAY_WINDOW_MS;
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const maxPromptChars = Math.max(1, options.maxPromptChars ?? DEFAULT_MAX_PROMPT_CHARS);
  const syncRunWaitMs = Math.max(0, options.syncRunWaitMs ?? DEFAULT_SYNC_RUN_WAIT_MS);
  const maxConcurrentRequests = Math.max(1, options.maxConcurrentRequests ?? DEFAULT_MAX_CONCURRENT_REQUESTS);
  const shutdownTimeoutMs = Math.max(50, options.shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS);
  const maxArtifactResponseBytes = Math.max(
    1,
    options.maxArtifactResponseBytes ?? DEFAULT_MAX_ARTIFACT_RESPONSE_BYTES
  );
  const eventStreamPollMs = Math.max(10, options.eventStreamPollMs ?? DEFAULT_EVENT_STREAM_POLL_MS);
  const maxEventStreams = Math.max(1, options.maxEventStreams ?? DEFAULT_MAX_EVENT_STREAMS);
  const maxEventStreamsPerTenant = Math.max(
    1,
    options.maxEventStreamsPerTenant ?? DEFAULT_MAX_EVENT_STREAMS_PER_TENANT
  );
  const maxEventStreamMs = Math.max(1, options.maxEventStreamSeconds ?? DEFAULT_MAX_EVENT_STREAM_SECONDS) * 1_000;
  const eventStreamKeepAliveMs = Math.max(100, options.eventStreamKeepAliveMs ?? DEFAULT_EVENT_STREAM_KEEPALIVE_MS);
  const eventStreamDrainTimeoutMs = Math.max(
    100,
    options.eventStreamDrainTimeoutMs ?? DEFAULT_EVENT_STREAM_DRAIN_TIMEOUT_MS
  );
  interface ActiveEventStream {
    readonly tenantId: string;
    close(destroySocket?: boolean): void;
  }
  const activeStreams = new Set<ActiveEventStream>();
  const activeStreamsByTenant = new Map<string, Set<ActiveEventStream>>();
  // Streams to wake when the kernel says their tenant's log changed, by tenant. The kernel can be
  // swapped by a reload, so the hint is followed on whichever kernel is current.
  const streamWakers = new Map<string, Set<() => void>>();
  let watchedKernel: Kernel | undefined;
  let unwatchKernel: (() => void) | undefined;
  const followKernel = (): void => {
    if (watchedKernel === activeKernel) return;
    unwatchKernel?.();
    const watched = activeKernel;
    watchedKernel = watched;
    unwatchKernel =
      typeof watched.watchEvents === 'function'
        ? watched.watchEvents((tenantId) => {
            for (const wake of [...(streamWakers.get(tenantId) ?? [])]) wake();
          })
        : undefined;
  };
  /** Moves the worker loop's queue wakeups to the current kernel (set while the loop runs). */
  let followQueues: (() => void) | undefined;
  const useKernel = (next: Kernel): void => {
    if (next === activeKernel) return;
    activeKernel = next;
    // The last /readyz answer was the old kernel's.
    readinessReuse = undefined;
    if (watchedKernel !== undefined) followKernel();
    followQueues?.();
  };
  // A reload made outside any request (SIGHUP) moves the streams and queue wakeups at the swap.
  const stopFollowingSwaps = options.workspace?.onSwap?.((next) => useKernel(next.kernel));
  let closing = false;
  const rateLimiter: ServerRateLimiter | undefined =
    options.rateLimit === false
      ? undefined
      : (options.rateLimiter ??
        createMemoryRateLimiter({
          windowMs: Math.max(1, options.rateLimit?.windowMs ?? DEFAULT_RATE_LIMIT_WINDOW_MS),
          maxRequests: Math.max(1, options.rateLimit?.maxRequests ?? DEFAULT_RATE_LIMIT_MAX_REQUESTS),
          maxBuckets: Math.max(1, options.rateLimit?.maxBuckets ?? DEFAULT_RATE_LIMIT_MAX_BUCKETS),
        }));
  const clientAddress = createClientAddressResolver(options.trustedProxies ?? []);
  let inFlightRequests = 0;
  const metrics = new ServerMetrics();
  const metricsTokenHash =
    options.metricsToken !== undefined && options.metricsToken.trim().length > 0 ? sha256Buf(options.metricsToken.trim()) : undefined;
  /** The route each request matched, for the request counter. */
  const routeOfRequest = new WeakMap<IncomingMessage, string>();
  const requestIdOf = new WeakMap<IncomingMessage, string>();
  /** The trace a request's contexts share (the first one's, minted by the kernel), and its tenant. */
  const traceIdOf = new WeakMap<IncomingMessage, string>();
  const tenantOf = new WeakMap<IncomingMessage, string>();
  /** Work a request left running past its response (a run past `syncRunWaitMs`): its lease waits for it. */
  const outlivedBy = new WeakMap<IncomingMessage, Promise<unknown>[]>();
  /** The worker loop: whether it runs, and whether its latest tick failed. */
  let workerLoopRunning = false;
  let lastWorkerTickFailed = false;

  const checkRateLimit = async (bucketKey: string, req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (!rateLimiter) return;
    let decision: RateLimitDecision;
    try {
      decision = await rateLimiter.hit(bucketKey, clock.nowMs());
    } catch (err) {
      // A limiter that cannot answer (its shared store is down) lets the request through: the limit
      // guards against floods, and refusing everyone would be the outage it guards against.
      try {
        options.onInternalError?.(err, {
          method: req.method ?? '',
          path: (req.url ?? '').split('?', 1)[0]!,
          ...(requestIdOf.has(req) ? { requestId: requestIdOf.get(req)! } : {}),
          ...(traceIdOf.has(req) ? { traceId: traceIdOf.get(req)! } : {}),
        });
      } catch {
        // A failing listener changes nothing.
      }
      return;
    }
    if (!decision.allowed) {
      res.setHeader('retry-after', String(Math.max(1, Math.ceil(decision.retryAfterMs / 1000))));
      throw new HttpError(429, 'RATE_LIMITED', 'Too many requests; retry later.');
    }
  };

  const webhooks = options.webhooks ?? {};
  // review #37: the signed string joins source, timestamp and event id with ".", so every request to
  // a source named with one is refused. Such a configuration is refused at startup instead.
  for (const [source, cfg] of Object.entries(webhooks)) {
    if (source.length === 0 || source.includes('.') || source.includes('/')) {
      throw new Error(`Webhook source "${source}" must be a non-empty path segment without "." or "/".`);
    }
    // Registering a producer replaces the one of that name: a webhook named like an ingest caller's
    // own source would lose its token the first time that caller ingests, or take the caller's.
    if (source.startsWith(API_SOURCE_PREFIX)) {
      throw new Error(`Webhook source "${source}" must not start with "${API_SOURCE_PREFIX}", kept for POST /events/ingest callers.`);
    }
    if (cfg.workerRole !== undefined && !WORKER_ROLE_RE.test(cfg.workerRole)) {
      throw new Error(
        `Webhook source "${source}" workerRole ${JSON.stringify(cfg.workerRole)} must match ${WORKER_ROLE_RE.source}.`
      );
    }
    if (cfg.agentDefId !== undefined && cfg.agentDefId.trim().length === 0) {
      throw new Error(`Webhook source "${source}" agentDefId must be a non-empty string when configured.`);
    }
  }

  // Pre-hashed bearer tokens for constant-time auth checks (reject empty tokens)
  const tokenEntries = Object.entries(options.tokens ?? {})
    .filter(([token]) => token.trim().length > 0)
    .map(([token, principal]) => ({
      tokenHash: sha256Buf(token.trim()),
      principal,
    }));
  // An identity@1 principal holds `platform_admin` only when the driver grants it (an OIDC roles
  // claim, mapped with `roleMap`; local-token's `defaultRoles`).
  const validRoles = new Set<ServerRole>(['platform_admin', 'operator', 'approver', 'client']);
  /**
   * Per-process producer tokens registered lazily for authenticated API actors (`POST /events/ingest`,
   * `POST /tasks`), by source (`apiSourceOf`: one per tenant and actor), least recently used first. Each is
   * registered again on every `intake@1` instance that does not hold it yet: a reload boots a new
   * kernel whose intake knows none of them, and a source whose token was dropped gets a new one.
   * Tokens come from the CSPRNG; `@neusym/operator` keeps the registrations.
   */
  const apiProducers = createTrustedProducerTokens({
    newToken: () => randomBytes(24).toString('hex'),
    ...(options.maxApiProducerTokens !== undefined ? { maxRegistrations: options.maxApiProducerTokens } : {}),
  });

  // Authenticated session ownership (§7 #17): tenantId -> sessionId -> actorId. review #21: bounded
  // per tenant and evicted least-recently-used within it, so one tenant's traffic never evicts
  // another tenant's bindings. This is a cache: a session that did work is owned by the actor the
  // event log names (`loggedSessionOwner`), so a restart or an eviction hands no session over.
  const MAX_TRACKED_SESSIONS_PER_TENANT = Math.max(1, options.maxTrackedSessionsPerTenant ?? 10_000);
  // A binding is `confirmed` once a request bound to it succeeded; only an unconfirmed binding is
  // ever released.
  const sessionOwners = new Map<string, Map<string, { readonly actorId: string; confirmed: boolean }>>();
  // Bounded per-source webhook replay record for inline-secret sources (shared contract helper).
  const webhookReplay = createWebhookReplayRecord({
    windowMs: replayWindowMs,
    maxEntriesPerSource: Math.max(
      1,
      options.maxWebhookReplayEntriesPerSource ?? DEFAULT_MAX_WEBHOOK_REPLAY_ENTRIES_PER_SOURCE
    ),
  });

  /**
   * The tenants the worker loop sweeps every tick: configured ones, those of the static tokens and
   * webhooks, and every tenant seen authenticating since the server started. Every minute (and on
   * the first tick after the kernel changed, as a reload changes it) the store is scanned for
   * tenants with events too (the whole log first, then what came since, which other replicas add
   * too), and that tick sweeps every tenant found so far. So an UNKNOWN operation or a stalled saga
   * left by a crash is settled after a restart without waiting for its tenant to make a request (an
   * OIDC-only deployment names none at start), and a tenant no request names costs one sweep a
   * minute. The state also times the worker loop's queue prunes (`workerLoop.pruneCompleted`).
   */
  const sweepState = new WorkerSweepState({
    clock: { nowMs: () => performance.now() },
    tenantIds: [
      ...Object.values(options.tokens ?? {}).map((p) => p.tenantId),
      ...Object.values(options.webhooks ?? {}).map((w) => w.tenantId),
      ...(options.workerLoop?.tenantIds ?? []),
    ],
    ...(options.workerLoop?.pruneCompleted ? { pruneCompleted: options.workerLoop.pruneCompleted } : {}),
  });

  // ---- readiness (`GET /readyz`) and metrics (`GET /metrics`) ----
  const readinessTimeoutMs = Math.max(1, options.readinessTimeoutMs ?? DEFAULT_READINESS_TIMEOUT_MS);
  interface ReadinessAnswer {
    readonly ready: boolean;
    readonly checks: Readonly<Record<string, 'ok' | 'failed'>>;
    readonly failures: readonly ReadinessFailure[];
  }
  let readinessReuse: { readonly atMs: number; readonly answer: Promise<ReadinessAnswer> } | undefined;
  let lastReadinessKey: string | undefined;
  const readinessNow = async (): Promise<ReadinessAnswer> => {
    const checks: Record<string, 'ok' | 'failed'> = {};
    const failures: ReadinessFailure[] = [];
    const fail = (check: string, code: string, message: string): void => {
      checks[check] = 'failed';
      failures.push({ check, code, message });
    };
    if (closing) fail('server', 'SERVER_CLOSING', 'The server is shutting down.');
    let kernelReadiness: KernelReadiness | undefined;
    try {
      kernelReadiness =
        typeof kernel.checkReadiness === 'function' ? await kernel.checkReadiness({ timeoutMs: readinessTimeoutMs }) : undefined;
    } catch (err) {
      fail('kernel', 'NOT_READY', err instanceof Error ? err.message : String(err));
    }
    for (const driver of kernelReadiness?.drivers ?? []) {
      if (driver.ready) checks[driver.port] = 'ok';
      else fail(driver.port, driver.code ?? 'NOT_READY', `${driver.driverId}: ${driver.message ?? 'not ready'}`);
    }
    if (kernelReadiness && !kernelReadiness.ready && kernelReadiness.drivers.every((d) => d.ready)) {
      fail('kernel', 'KERNEL_NOT_RUNNING', 'The kernel is not booted, or is stopping.');
    }
    if (options.workerLoop?.enabled) {
      if (!workerLoopRunning) fail('worker', 'WORKER_LOOP_STOPPED', 'The worker loop is not running.');
      else if (lastWorkerTickFailed) fail('worker', 'WORKER_TICK_FAILED', 'The latest worker loop tick failed.');
      else checks.worker = 'ok';
    }
    const answer: ReadinessAnswer = { ready: failures.length === 0, checks, failures };
    const key = JSON.stringify(failures.map((f) => [f.check, f.code]));
    if (key !== lastReadinessKey) {
      const first = lastReadinessKey === undefined;
      lastReadinessKey = key;
      if (!(first && answer.ready)) {
        try {
          options.onReadinessChange?.(answer.ready, failures);
        } catch {
          // A failing listener never changes the probe's answer.
        }
      }
    }
    return answer;
  };
  const readiness = (): Promise<ReadinessAnswer> => {
    const nowMs = clock.nowMs();
    if (readinessReuse && nowMs - readinessReuse.atMs < READINESS_REUSE_MS && nowMs >= readinessReuse.atMs) {
      return readinessReuse.answer;
    }
    const answer = readinessNow();
    readinessReuse = { atMs: nowMs, answer };
    return answer;
  };

  let operationsUnknownReuse: { readonly atMs: number; readonly count: Promise<number | undefined> } | undefined;
  const operationsUnknown = (): Promise<number | undefined> => {
    const nowMs = clock.nowMs();
    if (operationsUnknownReuse && nowMs - operationsUnknownReuse.atMs < OPERATIONS_UNKNOWN_REUSE_MS && nowMs >= operationsUnknownReuse.atMs) {
      return operationsUnknownReuse.count;
    }
    const count = (async (): Promise<number | undefined> => {
      const operations = kernel.getPort<OperationsPort>(OPERATIONS_PORT);
      if (!operations) return undefined;
      let total = 0;
      for (const tenantId of sweepState.activeTenantIds().slice(0, OPERATIONS_UNKNOWN_MAX_TENANTS)) {
        try {
          const ctx = kernel.createContext({ tenantId, actorId: 'system:metrics' });
          total += (await operations.listOperations(ctx, { status: 'UNKNOWN' })).length;
        } catch {
          // One tenant's failure leaves the others counted.
        }
      }
      return total;
    })();
    operationsUnknownReuse = { atMs: nowMs, count };
    return count;
  };

  const serveMetrics = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (!metricsTokenHash) throw new HttpError(404, 'NOT_FOUND', 'Route GET /metrics not found.');
    const auth = headerValue(req, 'authorization');
    const presented = auth?.startsWith('Bearer ') ? auth.slice('Bearer '.length).trim() : '';
    if (!timingSafeEqual(sha256Buf(presented), metricsTokenHash)) {
      throw new HttpError(401, 'UNAUTHORIZED', 'Missing or wrong metrics token.');
    }
    const body = metrics.render({
      sseActiveStreams: activeStreams.size,
      ...(await operationsUnknown().then((n) => (n !== undefined ? { operationsUnknown: n } : {}))),
    });
    res.writeHead(200, {
      ...SECURITY_HEADERS,
      'content-type': PROMETHEUS_CONTENT_TYPE,
      'content-length': Buffer.byteLength(body, 'utf8'),
    });
    res.end(body);
  };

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
      const identity = options.identity ?? kernel.getPort<IdentityDriver>(IDENTITY_PORT);
      if (identity) {
        const verified = await identity.verifyBearer(rawToken);
        if (verified.authenticated) {
          matched = {
            tenantId: verified.principal.tenantId,
            actorId: verified.principal.actorId,
            roles: verified.principal.roles.filter((r): r is ServerRole => validRoles.has(r as ServerRole)),
            ...(verified.principal.permissions !== undefined
              ? { permissions: verified.principal.permissions }
              : {}),
          };
        }
      }
    }
    if (!matched) {
      throw new HttpError(401, 'UNAUTHORIZED', 'Invalid Bearer token.');
    }
    sweepState.addTenant(matched.tenantId);
    tenantOf.set(req, matched.tenantId);
    return matched;
  };

  const requireRole = (principal: ServerPrincipal, allowed: readonly ServerRole[]): void => {
    if (!principal.roles.some((r) => allowed.includes(r))) {
      throw new HttpError(403, 'FORBIDDEN', `Actor "${principal.actorId}" lacks required role (${allowed.join(' or ')}).`);
    }
  };

  /**
   * A route open to any principal of a tenant (a client route) still wants a tenant role, or none (a
   * plain client): a principal that holds `platform_admin` alone is not its tenant's client.
   */
  const requireTenantPrincipal = (principal: ServerPrincipal): void => {
    if (principal.roles.length > 0 && principal.roles.every((r) => r === 'platform_admin')) {
      throw new HttpError(403, 'FORBIDDEN', `Actor "${principal.actorId}" holds no role in tenant "${principal.tenantId}".`);
    }
  };

  const requirePermissions = (
    principal: ServerPrincipal,
    policy: NonNullable<ReturnType<typeof matchRoutePolicy>>['policy']
  ): void => {
    if (principal.permissions === undefined) return;
    const required =
      policy.requiredPermissions && policy.requiredPermissions.length > 0
        ? policy.requiredPermissions
        : [deriveRoutePermission(policy)];
    const ok = required.some((perm) => principalHasPermission(principal.permissions!, perm));
    if (!ok) {
      throw new HttpError(
        403,
        'INSUFFICIENT_PERMISSIONS',
        `Actor "${principal.actorId}" lacks required permission (${required.join(' or ')}).`
      );
    }
  };

  const isPrivilegedPrincipal = (principal: ServerPrincipal): boolean =>
    principal.roles.includes('operator') || principal.roles.includes('approver');

  /**
   * The actor that started `sessionId`, from the event log: the kernel stamps every event with the
   * session and actor of the context that committed it, and a session's first event that names an
   * actor is its owner's. Undefined for a session that never did work (or with sessions off).
   */
  const loggedSessionOwner = async (tenantId: string, sessionId: string): Promise<string | undefined> => {
    let after: number | undefined;
    for (;;) {
      const page = await kernel.readEvents(tenantId, {
        sessionId,
        limit: 50,
        ...(after !== undefined ? { afterSeq: after } : {}),
      });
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
    opts?: { sessionId?: string; actorId?: string | null }
  ): RuntimeContext => {
    const capture = parseCapture(req);
    const resolvedActorId = opts?.actorId === null ? undefined : (opts?.actorId ?? principal.actorId);
    // One request is one trace: its later contexts (a lookup, then a run as the task's actor) join
    // the first one's, so its events, spans and log lines share one id.
    const traceId = traceIdOf.get(req);
    const ctx = kernel.createContext({
      tenantId: principal.tenantId,
      ...(traceId !== undefined ? { traceId } : {}),
      ...(resolvedActorId !== undefined ? { actorId: resolvedActorId } : {}),
      ...(opts?.sessionId !== undefined ? { sessionId: opts.sessionId } : {}),
      ...(capture !== undefined ? { capture } : {}),
    });
    if (traceId === undefined) traceIdOf.set(req, ctx.traceId);
    return ctx;
  };

  /**
   * The hash an approval decision is checked against: what the server reads of the call's target
   * now, never only what the client says it saw. For an approval bound to its target's state the
   * server reads it itself (`tools@1` `readTargetState`, with the same precheck a call runs). A
   * client that also sends `currentTargetStateHash` must have seen this same state; if it saw
   * another one, nothing is decided and it is told to read the state again. A live state that
   * differs from the one bound at request time is passed on, so `approvals@1` marks the request
   * stale (409 `APPROVAL_TARGET_STATE_CHANGED`). Unbound approvals keep whatever the client sent.
   */
  const liveTargetStateHash = async (
    ctx: RuntimeContext,
    approvalId: string,
    shownHash: string | undefined
  ): Promise<string | undefined> => {
    const approval = await kernel.getPort<ApprovalsPort>(APPROVALS_PORT)?.getApproval(ctx, approvalId);
    if (approval?.status !== 'pending' || approval.targetStateHash === undefined) return shownHash;
    const tools = kernel.getPort<ToolsPort>(TOOLS_PORT);
    if (!tools?.readTargetState) {
      throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${TOOLS_PORT}" with readTargetState is not loaded.`);
    }
    const reading = await tools.readTargetState(ctx, approval.toolName, { ...approval.args });
    if (!reading) {
      throw new HttpError(
        409,
        'TARGET_STATE_UNREADABLE',
        `Approval "${approvalId}" is bound to the state of what "${approval.toolName}" would change, which cannot be read now; it cannot be approved until it can.`
      );
    }
    if (shownHash !== undefined && shownHash !== reading.hash && reading.hash === approval.targetStateHash) {
      throw new HttpError(
        409,
        'APPROVAL_TARGET_STATE_CHANGED',
        `The target state you were shown is not the current one: read it again (GET /approvals/${approvalId}/target-state) before approving.`
      );
    }
    return reading.hash;
  };

  /**
   * Brings a tenant up to date on the kernel this request runs on before its first request there: its
   * kits' data migrations, then the workspace's domain seeds (`onboardTenant`: once per kernel and
   * tenant, so later requests wait for nothing). Boot migrates and seeds only the seed tenants; an OIDC
   * tenant, or a webhook's, is met afterwards, and a reload's new kernel meets every tenant again.
   * Takes the leased kernel itself, never `kernel`, which stands for whichever is current.
   */
  const onboard = async (tenantId: string, res: ServerResponse): Promise<void> => {
    const current = pinnedKernel.getStore() ?? activeKernel;
    // A kernel without migrations (a stand-in) has no tenant to bring up to date.
    if (typeof current.migrateTenant !== 'function') return;
    const seeds = options.domainSeeds?.(current);
    try {
      await onboardTenant(current, tenantId, seeds !== undefined ? { seeds } : {});
    } catch (err) {
      const code = (err as { code?: unknown } | null)?.code;
      if (code === 'KERNEL_STOPPED' || code === 'KERNEL_NOT_BOOTED') {
        // The kernel is being retired (a reload, a shutdown); a retry lands on the one that serves.
        res.setHeader('retry-after', '1');
        throw new HttpError(503, 'KERNEL_STOPPED', 'The workspace is not serving this request; retry it.');
      }
      throw err;
    }
  };

  const handleWebhook = async (req: IncomingMessage, res: ServerResponse, source: string): Promise<void> => {
    const cfg = Object.hasOwn(webhooks, source) ? webhooks[source] : undefined;
    if (!cfg || (cfg.secret !== undefined && (typeof cfg.secret !== 'string' || cfg.secret.trim().length === 0))) {
      throw new HttpError(404, 'UNKNOWN_WEBHOOK_SOURCE', `Unknown webhook source "${source}".`);
    }
    const intake = kernel.getPort<IntakePort>(INTAKE_PORT);
    if (!intake) {
      throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${INTAKE_PORT}" is not loaded.`);
    }
    // The source's tenant is the server's configuration, never the caller's, so this runs before the
    // signature is checked: a failure here then uses up no event id in the replay record.
    await onboard(cfg.tenantId, res);

    const tsHeader = headerValue(req, 'x-neusym-timestamp');
    const sigHeader = headerValue(req, 'x-neusym-signature');
    const eventId = headerValue(req, 'x-neusym-event-id')?.trim();

    if (!tsHeader || !/^\d+$/.test(tsHeader)) {
      throw new HttpError(401, 'WEBHOOK_TIMESTAMP_INVALID', 'Missing or invalid X-Neusym-Timestamp header.');
    }
    const tsMs = Number(tsHeader);
    if (!Number.isSafeInteger(tsMs)) {
      throw new HttpError(401, 'WEBHOOK_TIMESTAMP_INVALID', 'Missing or invalid X-Neusym-Timestamp header.');
    }
    if (!sigHeader || !sigHeader.startsWith('sha256=')) {
      throw new HttpError(401, 'WEBHOOK_SIGNATURE_INVALID', 'Missing or malformed X-Neusym-Signature header.');
    }
    if (!eventId) {
      throw new HttpError(400, 'MISSING_EVENT_ID', 'Missing required X-Neusym-Event-Id header.');
    }
    // review #37: the signed string joins source, timestamp and event id with "."; none may hold one.
    if (eventId.includes('.') || source.includes('.')) {
      throw new HttpError(400, 'INVALID_WEBHOOK_EVENT_ID', 'Webhook source and X-Neusym-Event-Id must not contain ".".');
    }

    const rawBody = await readRawBody(req, maxBodyBytes);
    let verifiedActorId = cfg.actorId;

    if (cfg.secret === undefined) {
      // Delegate signature, timestamp-window, and bounded replay protection to identity@1.
      const identity = options.identity ?? kernel.getPort<IdentityDriver>(IDENTITY_PORT);
      if (!identity) {
        throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${IDENTITY_PORT}" is not loaded.`);
      }
      const verified = await identity.verifyWebhook({
        source,
        timestampMs: tsHeader,
        eventId,
        rawBody,
        signature: sigHeader,
      });
      if (!verified.valid) {
        if (verified.code === 'UNKNOWN_WEBHOOK_SOURCE') {
          throw new HttpError(404, 'UNKNOWN_WEBHOOK_SOURCE', verified.reason);
        }
        if (verified.code === 'WEBHOOK_TIMESTAMP_OUT_OF_WINDOW') {
          throw new HttpError(401, 'WEBHOOK_TIMESTAMP_EXPIRED', verified.reason);
        }
        if (verified.code === 'INVALID_WEBHOOK_EVENT_ID') {
          throw new HttpError(400, 'INVALID_WEBHOOK_EVENT_ID', verified.reason);
        }
        if (verified.code === 'WEBHOOK_REPLAY') {
          throw new HttpError(409, 'WEBHOOK_REPLAY', verified.reason);
        }
        if (verified.code === CODE_WEBHOOK_REPLAY_RECORD_FULL) {
          throw new HttpError(503, 'WEBHOOK_REPLAY_RECORD_FULL', verified.reason);
        }
        throw new HttpError(401, 'WEBHOOK_SIGNATURE_INVALID', verified.reason);
      }
      if (verified.tenantId !== cfg.tenantId) {
        throw new HttpError(403, 'FORBIDDEN', 'Webhook source tenant binding does not match identity driver.');
      }
      verifiedActorId ??= verified.actorId;
    } else {
      const nowMs = clock.nowMs();
      if (Math.abs(nowMs - tsMs) > replayWindowMs) {
        throw new HttpError(401, 'WEBHOOK_TIMESTAMP_EXPIRED', 'Webhook timestamp is outside the allowed replay window.');
      }
      const boundSig = signWebhookPayload(cfg.secret, tsHeader, rawBody, { source, eventId });
      if (!safeStringEqual(sigHeader, boundSig)) {
        throw new HttpError(401, 'WEBHOOK_SIGNATURE_INVALID', 'Webhook HMAC signature verification failed.');
      }
      const replayDecision = await webhookReplay.admit(source, eventId, tsMs, nowMs);
      if (replayDecision === 'replay') {
        throw new HttpError(409, 'WEBHOOK_REPLAY', `Webhook event "${eventId}" for "${source}" was already processed.`);
      }
      if (replayDecision === 'full') {
        throw new HttpError(
          503,
          'WEBHOOK_REPLAY_RECORD_FULL',
          `Too many recent deliveries for webhook source "${source}" to remember; retry later.`
        );
      }
    }

    const body = parseJsonBody(rawBody);
    // External webhook content never becomes the untainted task instruction prompt (Invariant 6).
    const prompt = cfg.promptTemplate ?? `Webhook event ${eventId} from ${source}`;
    const goalId = typeof body.goalId === 'string' ? body.goalId : undefined;
    const webhookActorId = verifiedActorId ?? `webhook:${source}`;
    // A minted id no other request can name: there is nothing to release, so it is confirmed now.
    const webhookSession = await bindSessionId({ tenantId: cfg.tenantId, actorId: webhookActorId, roles: [] });
    webhookSession.confirm();
    const { sessionId } = webhookSession;

    const ctx = kernel.createContext({
      tenantId: cfg.tenantId,
      actorId: webhookActorId,
      sessionId,
    });
    traceIdOf.set(req, ctx.traceId);
    tenantOf.set(req, cfg.tenantId);

    const payloadContent = body.payload !== undefined ? body.payload : body;
    const rawIntent =
      cfg.intentKeyField !== undefined
        ? readEventPath(body, cfg.intentKeyField)
        : typeof body.intentKey === 'string'
          ? body.intentKey
          : undefined;
    const intentKey =
      typeof rawIntent === 'string' && rawIntent.trim().length > 0
        ? rawIntent.trim()
        : typeof rawIntent === 'number' && Number.isFinite(rawIntent)
          ? String(rawIntent)
          : undefined;
    const rawDomainTs =
      cfg.eventTimestampField !== undefined ? readEventPath(body, cfg.eventTimestampField) : undefined;
    const domainTsMs =
      typeof rawDomainTs === 'number' && Number.isFinite(rawDomainTs)
        ? rawDomainTs
        : typeof rawDomainTs === 'string' && Number.isFinite(Date.parse(rawDomainTs))
          ? Date.parse(rawDomainTs)
          : tsMs;
    const rawSubject =
      cfg.subjectIdField !== undefined
        ? readEventPath(body, cfg.subjectIdField)
        : typeof body.subjectId === 'string'
          ? body.subjectId
          : undefined;
    const subjectId =
      typeof rawSubject === 'string' && rawSubject.trim().length > 0
        ? rawSubject.trim()
        : typeof rawSubject === 'number' && Number.isFinite(rawSubject)
          ? String(rawSubject)
          : undefined;

    if (cfg.mode === 'event') {
      const rawEventType =
        typeof body.eventType === 'string' && body.eventType.trim().length > 0
          ? body.eventType.trim()
          : typeof body.type === 'string' && body.type.trim().length > 0
            ? body.type.trim()
            : cfg.defaultEventType ?? `${source}.event`;
      const decision = await intake.ingestEvent(ctx, {
        source,
        eventId,
        eventType: rawEventType,
        producerToken: cfg.producerToken,
        declaredTenantId: cfg.tenantId,
        eventTimestampMs: domainTsMs,
        ...(intentKey !== undefined ? { intentKey } : {}),
        ...(subjectId !== undefined ? { subjectId } : {}),
        payload: payloadContent,
      });
      await kernel.settleEvents();
      if (decision.status === 'deduplicated') {
        throw new HttpError(409, 'WEBHOOK_REPLAY', decision.reason ?? 'Duplicate webhook event.');
      }
      if (decision.status !== 'accepted') {
        throw new HttpError(403, decision.code ?? 'INTAKE_REJECTED', decision.reason ?? 'Webhook event rejected.');
      }
      sendJson(res, 202, {
        accepted: true,
        mode: 'event',
        storedEventId: decision.storedEventId,
        eventId,
        eventType: rawEventType,
        source,
      });
      return;
    }

    const decision = await intake.admit(ctx, {
      source,
      eventId,
      producerToken: cfg.producerToken,
      declaredTenantId: cfg.tenantId,
      eventTimestampMs: domainTsMs,
      ...(intentKey !== undefined ? { intentKey } : {}),
      prompt,
      ...(goalId !== undefined ? { goalId } : {}),
      ...(cfg.workerRole !== undefined ? { workerRole: cfg.workerRole } : {}),
      ...(cfg.agentDefId !== undefined ? { agentDefId: cfg.agentDefId.trim() } : {}),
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

    sendJson(res, 202, { accepted: true, taskId: decision.taskId, eventId, source });
  };

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const lease = leaseKernel();
    try {
      await pinnedKernel.run(lease.kernel, () => routeRequest(req, res));
    } finally {
      // A run the request answered before it ended keeps the kernel leased until it ends.
      const outliving = outlivedBy.get(req);
      if (outliving === undefined) lease.release();
      else void Promise.allSettled(outliving).then(() => lease.release());
    }
  };

  /**
   * Waits for a run the request started for at most `syncRunWaitMs`: its task, or `undefined` once
   * the wait is over. The run then goes on, on the kernel this request leased, which stays leased
   * (a reload retires it only then) until the run ends and its events are settled; a run that throws
   * then is reported to `onInternalError`, as it would have been behind a 500. One that throws within
   * the wait throws here.
   */
  const awaitRun = async (req: IncomingMessage, run: Promise<TaskRecord>): Promise<TaskRecord | undefined> => {
    const current = pinnedKernel.getStore() ?? activeKernel;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const waited = new Promise<undefined>((resolveWait) => {
      timer = setTimeout(() => resolveWait(undefined), syncRunWaitMs);
    });
    try {
      const task = await Promise.race([run, waited]);
      if (task !== undefined) return task;
    } finally {
      clearTimeout(timer);
    }
    const outliving = run
      .then(() => current.settleEvents())
      .catch((err: unknown) => {
        try {
          const traceId = traceIdOf.get(req);
          options.onInternalError?.(err, {
            method: req.method ?? '',
            path: (req.url ?? '').split('?', 1)[0]!,
            requestId: requestIdOf.get(req) ?? '',
            ...(traceId !== undefined ? { traceId } : {}),
          });
        } catch {
          // A failing listener changes nothing.
        }
      });
    outlivedBy.set(req, [...(outlivedBy.get(req) ?? []), outliving]);
    return undefined;
  };

  /** Answers a request whose run outlasted `syncRunWaitMs`: the task as it stands, and where to follow it. */
  const sendRunGoingOn = async (
    res: ServerResponse,
    tasks: TasksPort,
    ctx: RuntimeContext,
    taskId: string,
    extra: Readonly<Record<string, unknown>> = {}
  ): Promise<void> => {
    const task = await tasks.getTask(ctx, taskId);
    res.setHeader('location', `/tasks/${encodeURIComponent(taskId)}`);
    sendJson(res, 202, {
      task,
      ...extra,
      run: {
        taskId,
        status: 'running',
        ...(task?.activeRunId !== undefined ? { runId: task.activeRunId } : {}),
      },
    });
  };

  // What the route modules (`routes/*.ts`) share with the server.
  const routeScope: RouteScope = {
    options,
    kernel,
    ids,
    maxBodyBytes,
    maxPromptChars,
    maxArtifactResponseBytes,
    apiProducers,
    makeContext,
    bindSessionId,
    isPrivilegedPrincipal,
    liveTargetStateHash,
    awaitRun,
    sendRunGoingOn,
    useKernel,
  };
  /** Each route's handler, by route id, from the route modules. */
  const routeHandlers: RouteHandlers = {
    ...createReleaseRoutes(routeScope),
    ...createKnowledgeRoutes(routeScope),
    ...createGovernanceRoutes(routeScope),
    ...createTaskRoutes(routeScope),
    ...createAdminRoutes(routeScope),
  };

  const routeRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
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
    routeOfRequest.set(req, policy.id);

    if (policy.auth === 'public') {
      if (policy.id === 'readyz') {
        const answer = await readiness();
        sendJson(res, answer.ready ? 200 : 503, { status: answer.ready ? 'ready' : 'not_ready', checks: answer.checks });
        return;
      }
      // `health` and `livez`: the process is up and answering.
      sendJson(res, 200, { status: 'ok' });
      return;
    }

    if (inFlightRequests >= maxConcurrentRequests) {
      res.setHeader('retry-after', '1');
      throw new HttpError(503, 'SERVER_OVERLOADED', 'Too many concurrent requests in flight; retry later.');
    }
    inFlightRequests++;
    try {
      const clientIp = clientAddress(req);
      if (policy.auth === 'metrics_token') {
        await checkRateLimit(`ip:${clientIp}`, req, res);
        await serveMetrics(req, res);
        return;
      }
      if (policy.auth === 'webhook_hmac') {
        // A source no webhook is configured as shares one bucket per client: the path names it, so
        // keying on it would let a client make itself a fresh bucket with every request.
        const source = Object.hasOwn(webhooks, params.source!) ? params.source! : '';
        await checkRateLimit(`webhook:${source}:${clientIp}`, req, res);
        await handleWebhook(req, res, params.source!);
        return;
      }

      // Apply IP-level guard before auth so unauthenticated floods cannot hammer JWKS/token checks,
      // then apply a principal-scoped bucket once authenticated.
      await checkRateLimit(`ip:${clientIp}`, req, res);
      if (
        policy.id === 'a2a.agent_card' &&
        options.exposePublicAgentCard === true &&
        publicAgentCardTenantId !== undefined &&
        !req.headers.authorization
      ) {
        const a2a = kernel.getPort<A2aPort>(A2A_PORT);
        if (!a2a) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${A2A_PORT}" is not loaded.`);
        const card = await a2a.getAgentCard(kernel.createContext({ tenantId: publicAgentCardTenantId, actorId: 'public' }));
        sendJson(res, 200, card);
        return;
      }
      const principal = await authenticate(req);
      await checkRateLimit(`principal:${principal.tenantId}:${principal.actorId}`, req, res);
      if (policy.roles && policy.roles.length > 0) {
        requireRole(principal, policy.roles);
      } else {
        requireTenantPrincipal(principal);
      }
      requirePermissions(principal, policy);
      await onboard(principal.tenantId, res);

      const dispatched = await dispatchAuthenticated(policy.id, principal, req, res, parsedUrl, params, method);
      if (dispatched === RESPONSE_TAKEN) return;
    } finally {
      inFlightRequests--;
    }
  };

  const dispatchAuthenticated = async (
    routeId: NonNullable<ReturnType<typeof matchRoutePolicy>>['policy']['id'],
    principal: ServerPrincipal,
    req: IncomingMessage,
    res: ServerResponse,
    parsedUrl: URL,
    params: Readonly<Record<string, string>>,
    method: string
  ): Promise<void | typeof RESPONSE_TAKEN> => {
    const handler = routeHandlers[routeId];
    if (handler !== undefined) return handler({ principal, req, res, parsedUrl, params, method });
    switch (routeId) {
      case 'events.stream': {
        if (closing) {
          throw new HttpError(503, 'SERVER_OVERLOADED', 'Server is shutting down.');
        }

        const lastEventIdHeader = headerValue(req, 'last-event-id');
        const afterSeqParam = parsedUrl.searchParams.get('afterSeq');
        const rawCursor =
          lastEventIdHeader !== undefined
            ? lastEventIdHeader.trim()
            : afterSeqParam !== null
              ? afterSeqParam.trim()
              : undefined;

        let cursor: number;
        if (rawCursor !== undefined) {
          if (!EVENT_CURSOR_RE.test(rawCursor)) {
            throw new HttpError(400, 'INVALID_CURSOR', 'Event stream cursor must be a 1 to 15 digit non-negative integer.');
          }
          cursor = Number(rawCursor);
        } else {
          const latest = await kernel.readEvents(principal.tenantId, { order: 'desc', limit: 1 });
          cursor = latest[0]?.seq ?? 0;
        }

        // Re-check shutdown and stream concurrency limits after async tail read.
        if (closing) {
          throw new HttpError(503, 'SERVER_OVERLOADED', 'Server is shutting down.');
        }
        const tenantSet = activeStreamsByTenant.get(principal.tenantId);
        if (activeStreams.size >= maxEventStreams || (tenantSet?.size ?? 0) >= maxEventStreamsPerTenant) {
          throw new HttpError(
            429,
            'STREAM_LIMIT_REACHED',
            'Maximum concurrent event stream connections reached.'
          );
        }

        req.setTimeout(0);
        res.setTimeout(0);
        res.writeHead(200, {
          ...SECURITY_HEADERS,
          'content-type': 'text/event-stream; charset=utf-8',
          'x-accel-buffering': 'no',
          connection: 'close',
        });
        res.flushHeaders?.();

        // `streamClosed`: no more polls or writes. `released`: no longer counted against
        // `maxEventStreams` / `maxEventStreamsPerTenant`, which waits for the socket to close.
        let streamClosed = false;
        let released = false;
        let polling = false;
        // A hint (or a full page) came while a read was running: read again when it ends.
        let readAgain = false;
        let waitingForDrain = false;
        let pollTimer: ReturnType<typeof setInterval> | undefined;
        let keepAliveTimer: ReturnType<typeof setInterval> | undefined;
        let maxAgeTimer: ReturnType<typeof setTimeout> | undefined;
        let drainTimer: ReturnType<typeof setTimeout> | undefined;

        const onDrain = () => {
          waitingForDrain = false;
          if (drainTimer !== undefined) {
            clearTimeout(drainTimer);
            drainTimer = undefined;
          }
          // Reads stopped while the client caught up; what came meanwhile goes now.
          void runPoll();
        };

        const stop = () => {
          if (streamClosed) return;
          streamClosed = true;
          if (pollTimer !== undefined) {
            clearInterval(pollTimer);
            pollTimer = undefined;
          }
          if (keepAliveTimer !== undefined) {
            clearInterval(keepAliveTimer);
            keepAliveTimer = undefined;
          }
          if (maxAgeTimer !== undefined) {
            clearTimeout(maxAgeTimer);
            maxAgeTimer = undefined;
          }
          res.removeListener('drain', onDrain);
          const wakers = streamWakers.get(principal.tenantId);
          if (wakers) {
            wakers.delete(wake);
            if (wakers.size === 0) streamWakers.delete(principal.tenantId);
          }
        };

        const release = () => {
          if (released) return;
          released = true;
          if (drainTimer !== undefined) {
            clearTimeout(drainTimer);
            drainTimer = undefined;
          }
          activeStreams.delete(streamHandle);
          const perTenant = activeStreamsByTenant.get(principal.tenantId);
          if (perTenant) {
            perTenant.delete(streamHandle);
            if (perTenant.size === 0) activeStreamsByTenant.delete(principal.tenantId);
          }
        };

        const streamHandle: ActiveEventStream = {
          tenantId: principal.tenantId,
          close(destroySocket = false) {
            stop();
            if (destroySocket || res.destroyed) {
              res.destroy();
              release();
              return;
            }
            if (!res.writableEnded) res.end();
            // `end()` flushes what is buffered first, which a client that stopped reading never lets
            // finish. Until the socket closes the stream keeps its place under the limits, or a
            // stalled client could open stream after stream; and the socket is destroyed when the
            // drain deadline passes (the one already running if the stream was waiting for `drain`).
            if (!released && drainTimer === undefined) {
              drainTimer = setTimeout(() => {
                streamHandle.close(true);
              }, eventStreamDrainTimeoutMs);
              drainTimer.unref?.();
            }
          },
        };

        const writeChunk = (chunk: string): boolean => {
          if (streamClosed || res.destroyed || res.writableEnded) {
            streamHandle.close(false);
            return false;
          }
          const ok = res.write(chunk);
          if (!ok && !waitingForDrain) {
            waitingForDrain = true;
            drainTimer = setTimeout(() => {
              streamHandle.close(true);
            }, eventStreamDrainTimeoutMs);
            drainTimer.unref?.();
            res.once('drain', onDrain);
          }
          return ok;
        };

        const runPoll = async (): Promise<void> => {
          if (streamClosed || waitingForDrain) return;
          if (polling) {
            readAgain = true;
            return;
          }
          polling = true;
          try {
            do {
              readAgain = false;
              // The stream outlives the request that opened it: it reads whichever kernel is current.
              const events = await activeKernel.readEvents(principal.tenantId, {
                afterSeq: cursor,
                limit: EVENT_STREAM_PAGE,
              });
              for (const ev of events) {
                if (streamClosed) break;
                cursor = ev.seq;
                const projected = projectStreamEvent(ev);
                const frame = `id: ${ev.seq}\nevent: ${ev.type}\ndata: ${JSON.stringify(projected)}\n\n`;
                if (!writeChunk(frame)) break;
              }
              // A full page means more may be waiting.
              if (events.length === EVENT_STREAM_PAGE) readAgain = true;
            } while (readAgain && !streamClosed && !waitingForDrain);
          } catch {
            streamHandle.close(true);
          } finally {
            polling = false;
          }
        };
        const wake = (): void => {
          void runPoll();
        };

        activeStreams.add(streamHandle);
        followKernel();
        let wakers = streamWakers.get(principal.tenantId);
        if (!wakers) {
          wakers = new Set<() => void>();
          streamWakers.set(principal.tenantId, wakers);
        }
        wakers.add(wake);
        let bucket = activeStreamsByTenant.get(principal.tenantId);
        if (!bucket) {
          bucket = new Set<ActiveEventStream>();
          activeStreamsByTenant.set(principal.tenantId, bucket);
        }
        bucket.add(streamHandle);

        req.on('close', () => streamHandle.close(false));
        // The response closes once its socket is done with it (flushed, or the connection is gone).
        res.on('close', () => {
          stop();
          release();
        });
        res.on('error', () => streamHandle.close(true));

        writeChunk(': connected\n\n');

        pollTimer = setInterval(() => {
          void runPoll();
        }, eventStreamPollMs);
        pollTimer.unref?.();

        keepAliveTimer = setInterval(() => {
          if (!streamClosed && !waitingForDrain) {
            writeChunk(': keepalive\n\n');
          }
        }, eventStreamKeepAliveMs);
        keepAliveTimer.unref?.();

        maxAgeTimer = setTimeout(() => {
          streamHandle.close(false);
        }, maxEventStreamMs);
        maxAgeTimer.unref?.();

        // The first read runs only now that the stream listens for its tenant's hints. Without a
        // cursor it starts from the tail read above, and an event committed between that read and
        // the waker going in had its hint go to no one: it would wait for the fallback poll.
        void runPoll();
        return RESPONSE_TAKEN;
      }

      // a2a@1
      case 'a2a.agent_card': {
        const a2a = kernel.getPort<A2aPort>(A2A_PORT);
        if (!a2a) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${A2A_PORT}" is not loaded.`);
        const card = await a2a.getAgentCard(makeContext(principal, req));
        sendJson(res, 200, card);
        return;
      }
      case 'a2a.rpc': {
        const a2a = kernel.getPort<A2aPort>(A2A_PORT);
        if (!a2a) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${A2A_PORT}" is not loaded.`);
        const body = parseJsonBody(await readRawBody(req, maxBodyBytes));
        const rpcId = body.id ?? null;
        if (body.jsonrpc !== '2.0' || typeof body.method !== 'string') {
          sendJson(res, 200, {
            jsonrpc: '2.0',
            id: rpcId,
            error: { code: -32600, message: 'Invalid JSON-RPC 2.0 request.' },
          });
          return;
        }
        const rpcParams =
          body.params && typeof body.params === 'object' && !Array.isArray(body.params)
            ? (body.params as Record<string, unknown>)
            : {};
        const ctx = makeContext(principal, req);
        try {
          if (body.method === 'message/send') {
            const externalTaskId =
              typeof rpcParams.id === 'string' && rpcParams.id.trim().length > 0
                ? rpcParams.id.trim()
                : ctx.nextId('a2a');
            const message = rpcParams.message as A2aMessage | undefined;
            if (!message || typeof message !== 'object' || !Array.isArray(message.parts)) {
              sendJson(res, 200, {
                jsonrpc: '2.0',
                id: rpcId,
                error: { code: -32602, message: 'message/send requires params.message.parts.' },
              });
              return;
            }
            const task = await a2a.admitInboundTask(ctx, {
              externalTaskId,
              ...(typeof rpcParams.contextId === 'string' ? { contextId: rpcParams.contextId } : {}),
              peerId: principal.actorId,
              message,
              ...(rpcParams.metadata && typeof rpcParams.metadata === 'object' && !Array.isArray(rpcParams.metadata)
                ? { metadata: rpcParams.metadata as Readonly<Record<string, unknown>> }
                : {}),
            });
            await kernel.settleEvents();
            sendJson(res, 200, { jsonrpc: '2.0', id: rpcId, result: task });
            return;
          }
          if (body.method === 'tasks/get') {
            const taskId = typeof rpcParams.id === 'string' ? rpcParams.id.trim() : '';
            if (!taskId) {
              sendJson(res, 200, {
                jsonrpc: '2.0',
                id: rpcId,
                error: { code: -32602, message: 'tasks/get requires params.id.' },
              });
              return;
            }
            const task = await a2a.getInboundTaskStatus(ctx, taskId);
            if (!task) {
              sendJson(res, 200, {
                jsonrpc: '2.0',
                id: rpcId,
                error: { code: -32001, message: `Task "${taskId}" not found.` },
              });
              return;
            }
            sendJson(res, 200, { jsonrpc: '2.0', id: rpcId, result: task });
            return;
          }
          if (body.method === 'tasks/cancel') {
            const taskId = typeof rpcParams.id === 'string' ? rpcParams.id.trim() : '';
            if (!taskId) {
              sendJson(res, 200, {
                jsonrpc: '2.0',
                id: rpcId,
                error: { code: -32602, message: 'tasks/cancel requires params.id.' },
              });
              return;
            }
            const task = await a2a.cancelInboundTask(ctx, taskId);
            await kernel.settleEvents();
            if (!task) {
              sendJson(res, 200, {
                jsonrpc: '2.0',
                id: rpcId,
                error: { code: -32001, message: `Task "${taskId}" not found.` },
              });
              return;
            }
            sendJson(res, 200, { jsonrpc: '2.0', id: rpcId, result: task });
            return;
          }
          sendJson(res, 200, {
            jsonrpc: '2.0',
            id: rpcId,
            error: { code: -32601, message: `Unsupported A2A method "${body.method}".` },
          });
        } catch (err) {
          const httpErr = mapDomainError(err);
          sendJson(res, 200, {
            jsonrpc: '2.0',
            id: rpcId,
            error: { code: -32000, message: httpErr.message, data: { code: httpErr.code } },
          });
        }
        return;
      }

      case 'events.ingest': {
        const intake = kernel.getPort<IntakePort>(INTAKE_PORT);
        if (!intake) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${INTAKE_PORT}" is not loaded.`);
        const body = parseJsonBody(await readRawBody(req, maxBodyBytes));
        const eventType = typeof body.eventType === 'string' ? body.eventType.trim() : '';
        const eventId = typeof body.eventId === 'string' ? body.eventId.trim() : '';
        if (!eventType || !eventId) {
          throw new HttpError(400, 'INVALID_EVENT', 'Fields "eventId" and "eventType" must be non-empty strings.');
        }
        const defaultApiSource = apiSourceOf(principal);
        const source =
          typeof body.source === 'string' && body.source.trim().length > 0 ? body.source.trim() : defaultApiSource;
        const givenToken = typeof body.producerToken === 'string' ? body.producerToken : undefined;
        // Authenticated operator ingesting under their own `api:<tenant>:<actorId>` source uses a
        // server-bound token, registered for their tenant only.
        const ownProducer =
          givenToken === undefined && source === defaultApiSource ? apiProducers.producer(source) : undefined;
        const intentKey =
          typeof body.intentKey === 'string' && body.intentKey.trim().length > 0 ? body.intentKey.trim() : undefined;
        const subjectId =
          typeof body.subjectId === 'string' && body.subjectId.trim().length > 0 ? body.subjectId.trim() : undefined;
        let eventTimestampMs: number | undefined;
        if (body.eventTimestampMs !== undefined) {
          if (typeof body.eventTimestampMs !== 'number' || !Number.isFinite(body.eventTimestampMs)) {
            throw new HttpError(400, 'INVALID_EVENT', 'Field "eventTimestampMs" must be a finite number.');
          }
          eventTimestampMs = body.eventTimestampMs;
        }
        const ctx = makeContext(principal, req);
        const ingest = async () => {
          const producerToken = ownProducer !== undefined ? await ownProducer.token(intake, ctx) : givenToken;
          return intake.ingestEvent(ctx, {
            source,
            eventId,
            eventType,
            declaredTenantId: principal.tenantId,
            ...(producerToken !== undefined ? { producerToken } : {}),
            ...(intentKey !== undefined ? { intentKey } : {}),
            ...(eventTimestampMs !== undefined ? { eventTimestampMs } : {}),
            ...(subjectId !== undefined ? { subjectId } : {}),
            ...(body.payload !== undefined ? { payload: body.payload } : {}),
          });
        };
        let decision = await ingest();
        // Intake no longer knows the token this process registered for the caller (its live set
        // moved past it): register it again and ingest once more. A refused event claimed nothing.
        if (
          ownProducer !== undefined &&
          (decision.code === 'UNKNOWN_PRODUCER' || decision.code === 'SPOOFED_PRODUCER')
        ) {
          ownProducer.forget(intake, ctx);
          decision = await ingest();
        }
        await kernel.settleEvents();
        if (decision.status === 'deduplicated') {
          sendJson(res, 200, { accepted: false, status: 'deduplicated', storedEventId: decision.storedEventId, eventId, source });
          return;
        }
        if (decision.status !== 'accepted') {
          throw new HttpError(403, decision.code ?? 'INTAKE_REJECTED', decision.reason ?? 'External event rejected.');
        }
        sendJson(res, 202, {
          accepted: true,
          status: 'accepted',
          storedEventId: decision.storedEventId,
          eventId,
          eventType,
          source,
        });
        return;
      }

      case 'event_routes.list': {
        const router = kernel.getPort<EventRouterPort>(EVENT_ROUTER_PORT);
        if (!router) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${EVENT_ROUTER_PORT}" is not loaded.`);
        const modeParam = parsedUrl.searchParams.get('mode') ?? undefined;
        if (modeParam !== undefined && modeParam !== 'rule' && modeParam !== 'semantic_llm' && modeParam !== 'hybrid') {
          throw new HttpError(400, 'INVALID_EVENT_ROUTE', 'Query "mode" must be rule, semantic_llm, or hybrid.');
        }
        const enabledOnly = parsedUrl.searchParams.get('enabledOnly') === 'true';
        const ctx = makeContext(principal, req);
        const routes = await router.listRoutes(ctx, {
          ...(modeParam !== undefined ? { mode: modeParam as EventRouteMode } : {}),
          ...(enabledOnly ? { enabledOnly: true } : {}),
        });
        sendJson(res, 200, { routes });
        return;
      }

      case 'event_routes.register': {
        const router = kernel.getPort<EventRouterPort>(EVENT_ROUTER_PORT);
        if (!router) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${EVENT_ROUTER_PORT}" is not loaded.`);
        const body = parseJsonBody(await readRawBody(req, maxBodyBytes));
        if (
          typeof body.id !== 'string' ||
          typeof body.description !== 'string' ||
          (body.mode !== 'rule' && body.mode !== 'semantic_llm' && body.mode !== 'hybrid') ||
          body.target === null ||
          typeof body.target !== 'object' ||
          Array.isArray(body.target)
        ) {
          throw new HttpError(
            400,
            'INVALID_EVENT_ROUTE',
            'Event route requires id, description, mode (rule|semantic_llm|hybrid), and target object.'
          );
        }
        const ctx = makeContext(principal, req);
        // A route the kit refuses is `400 INVALID_EVENT_ROUTE` with its reason (mapDomainError); any
        // other failure, such as the store's, is a 500 whose message the client never sees.
        const route = await router.registerRoute(ctx, body as unknown as EventRouteDefinition);
        sendJson(res, 201, { route });
        return;
      }

      case 'event_routes.remove': {
        const router = kernel.getPort<EventRouterPort>(EVENT_ROUTER_PORT);
        if (!router) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${EVENT_ROUTER_PORT}" is not loaded.`);
        const routeId = params.id!;
        const ctx = makeContext(principal, req);
        const removed = await router.removeRoute(ctx, routeId);
        if (!removed) {
          throw new HttpError(404, 'EVENT_ROUTE_NOT_FOUND', `Event route "${routeId}" not found.`);
        }
        sendJson(res, 200, { removed: true, id: routeId });
        return;
      }

      case 'event_routes.decisions.list': {
        const router = kernel.getPort<EventRouterPort>(EVENT_ROUTER_PORT);
        if (!router) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${EVENT_ROUTER_PORT}" is not loaded.`);
        const statusParam = parsedUrl.searchParams.get('status') ?? undefined;
        const validStatuses: ReadonlySet<string> = new Set([
          'pending_llm_check',
          'routed',
          'ignored',
          'escalated',
          'failed',
        ]);
        if (statusParam !== undefined && !validStatuses.has(statusParam)) {
          throw new HttpError(400, 'INVALID_EVENT_ROUTE', `Unknown routing decision status "${statusParam}".`);
        }
        const sourceEventId = parsedUrl.searchParams.get('sourceEventId') ?? undefined;
        const limitRaw = parsedUrl.searchParams.get('limit');
        const limit = limitRaw !== null && /^\d+$/.test(limitRaw) ? Math.min(200, Math.max(1, Number(limitRaw))) : undefined;
        const ctx = makeContext(principal, req);
        const decisions = await router.listDecisions(ctx, {
          ...(statusParam !== undefined ? { status: statusParam as RoutingDecisionStatus } : {}),
          ...(sourceEventId !== undefined ? { sourceEventId } : {}),
          ...(limit !== undefined ? { limit } : {}),
        });
        sendJson(res, 200, { decisions });
        return;
      }

      case 'health':
      case 'livez':
      case 'readyz':
      case 'metrics':
      case 'webhooks.receive':
        throw new HttpError(404, 'NOT_FOUND', `Route ${method} ${parsedUrl.pathname} not found.`);

      default:
        throw new HttpError(404, 'NOT_FOUND', `Unhandled route ${routeId}.`);
    }
  };

  const onRequest: RequestListener = (req, res) => {
    // Each request has an id, sent back as X-Request-Id and given to onInternalError: the caller's
    // own when it sends a well-formed one, so a client or proxy can follow its request through.
    const offeredRequestId = headerValue(req, 'x-request-id')?.trim();
    const requestId =
      offeredRequestId !== undefined && REQUEST_ID_RE.test(offeredRequestId) ? offeredRequestId : randomBytes(12).toString('hex');
    requestIdOf.set(req, requestId);
    res.setHeader('x-request-id', requestId);
    const startedMs = performance.now();
    res.once('close', () => {
      const method = (req.method ?? '').toUpperCase();
      const route = routeOfRequest.get(req) ?? 'unmatched';
      metrics.countRequest(method, route, res.statusCode);
      if (!options.onRequestFinished) return;
      const traceId = traceIdOf.get(req);
      const tenantId = tenantOf.get(req);
      try {
        options.onRequestFinished({
          method,
          path: (req.url ?? '').split('?', 1)[0]!,
          route,
          status: res.statusCode,
          durationMs: Math.round((performance.now() - startedMs) * 10) / 10,
          requestId,
          ...(traceId !== undefined ? { traceId } : {}),
          ...(tenantId !== undefined ? { tenantId } : {}),
          ...(res.writableFinished ? {} : { aborted: true }),
        });
      } catch {
        // A failing listener changes nothing.
      }
    });
    void handleRequest(req, res).catch((err) => {
      const httpErr = mapDomainError(err);
      if (!(err instanceof HttpError) && httpErr.status >= 500) {
        try {
          const traceId = traceIdOf.get(req);
          options.onInternalError?.(err, {
            method: req.method ?? '',
            path: (req.url ?? '').split('?', 1)[0]!,
            requestId,
            ...(traceId !== undefined ? { traceId } : {}),
          });
        } catch {
          // A failing listener must not keep the client from its response.
        }
      }
      if (!res.headersSent) {
        sendJson(res, httpErr.status, { error: httpErr.code, message: httpErr.message });
      } else {
        res.end();
      }
    });
  };
  const tlsServer: TlsServer | undefined = options.tls
    ? createTlsServer({ cert: options.tls.cert, key: options.tls.key, minVersion: TLS_MIN_VERSION }, onRequest)
    : undefined;
  // An https server has the http server's API (timeouts, closeIdleConnections, address); one type serves both.
  const server: Server = tlsServer ? (tlsServer as unknown as Server) : createServer(onRequest);
  server.headersTimeout = options.headersTimeoutMs ?? DEFAULT_HEADERS_TIMEOUT_MS;
  server.requestTimeout = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  server.keepAliveTimeout = options.keepAliveTimeoutMs ?? DEFAULT_KEEP_ALIVE_TIMEOUT_MS;

  let workerTimer: ReturnType<typeof setTimeout> | undefined;
  let workerTickInFlight: Promise<void> | undefined;
  const queueUnsubscribes: (() => void)[] = [];

  return {
    server,
    listen(port = 0, host = '127.0.0.1') {
      return new Promise((resolvePromise, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          server.removeListener('error', reject);
          if (options.workerLoop?.enabled && !closing && workerTimer === undefined) {
            const explicitInterval = options.workerLoop.intervalMs;
            const minIntervalMs = Math.max(
              10,
              Math.floor(options.workerLoop.minIntervalMs ?? (explicitInterval !== undefined ? Math.min(50, explicitInterval) : 50))
            );
            const maxIntervalMs = Math.max(
              minIntervalMs,
              Math.floor(options.workerLoop.maxIntervalMs ?? (explicitInterval ?? 2000))
            );
            const refill = options.workerLoop.refill ?? true;
            const limit = options.workerLoop.limit;
            const onError = options.workerLoop.onError;

            let currentBackoffMs = minIntervalMs;
            let wakeRequested = false;

            const scheduleNext = (delayMs: number) => {
              if (closing) return;
              if (workerTimer !== undefined) clearTimeout(workerTimer);
              workerTimer = setTimeout(runTick, delayMs);
              workerTimer.unref?.();
            };

            const runTick = () => {
              if (closing) return;
              if (workerTickInFlight) {
                wakeRequested = true;
                return;
              }
              // The tick runs on one kernel to its end, which a reload closes only after it.
              let tickLease: { readonly kernel: Kernel; release(): void };
              try {
                tickLease = leaseKernel();
              } catch (err) {
                // No kernel to lease (the workspace was closed before the server): try again later.
                lastWorkerTickFailed = true;
                onError?.(err);
                currentBackoffMs = Math.min(maxIntervalMs, currentBackoffMs * 2);
                scheduleNext(currentBackoffMs);
                return;
              }
              wakeRequested = false;
              const tickStartedMs = performance.now();
              const tickEnded = (failed: boolean): void => {
                lastWorkerTickFailed = failed;
                metrics.observeWorkerTick((performance.now() - tickStartedMs) / 1000, failed);
              };
              workerTickInFlight = runWorkerSweepTick(tickLease.kernel, {
                state: sweepState,
                refill,
                ...(limit !== undefined ? { limit } : {}),
                ...(onError !== undefined
                  ? {
                      onTenantError: (tenantId: string, err: unknown) =>
                        onError(Object.assign(new Error(`sweep of tenant "${tenantId}" failed: ${err instanceof Error ? err.message : String(err)}`), { cause: err, tenantId })),
                      // The tick sweeps the tenants it knows; the next one scans again.
                      onTenantScanError: (err: unknown) => {
                        if (!closing) {
                          onError(
                            Object.assign(new Error(`finding the tenants in the store failed: ${err instanceof Error ? err.message : String(err)}`), { cause: err })
                          );
                        }
                      },
                    }
                  : {}),
              })
                .then((res) => {
                  tickEnded(false);
                  if (res.pruned?.error !== undefined) {
                    const err = res.pruned.error;
                    onError?.(Object.assign(new Error(`pruning closed queue jobs failed: ${err instanceof Error ? err.message : String(err)}`), { cause: err }));
                  } else if (res.pruned?.unsupported) {
                    onError?.(new Error(`the bound ${QUEUE_PORT} driver cannot prune closed jobs (workerLoop.pruneCompleted).`));
                  }
                  if (res.didWork || wakeRequested) {
                    currentBackoffMs = minIntervalMs;
                    scheduleNext(wakeRequested ? 0 : minIntervalMs);
                  } else {
                    currentBackoffMs = Math.min(maxIntervalMs, currentBackoffMs * 2);
                    scheduleNext(currentBackoffMs);
                  }
                })
                .catch((err) => {
                  tickEnded(true);
                  onError?.(err);
                  currentBackoffMs = Math.min(maxIntervalMs, currentBackoffMs * 2);
                  scheduleNext(currentBackoffMs);
                })
                .finally(() => {
                  tickLease.release();
                  workerTickInFlight = undefined;
                });
            };

            // Queue notifications wake the loop at once. A reload swaps the kernel and closes the
            // old one's queue, so the subscriptions follow whichever kernel is current.
            let subscribedQueue: QueueDriver | undefined;
            followQueues = () => {
              const queueDriver = activeKernel.getPort<QueueDriver>(QUEUE_PORT);
              if (closing || queueDriver === subscribedQueue) return;
              for (const unsub of queueUnsubscribes.splice(0)) {
                try {
                  unsub();
                } catch {
                  // The retired kernel's queue may already be closed.
                }
              }
              subscribedQueue = queueDriver;
              if (!queueDriver?.subscribe) return;
              const watchedQueues = [
                TASK_QUEUE,
                ...new Set((options.queueRoles ?? []).filter((r) => r.length > 0)).values(),
              ].map((q, idx) => (idx === 0 ? q : taskQueueForRole(q)));
              for (const qName of watchedQueues) {
                queueUnsubscribes.push(
                  queueDriver.subscribe(qName, () => {
                    if (closing) return;
                    currentBackoffMs = minIntervalMs;
                    if (workerTickInFlight) {
                      wakeRequested = true;
                    } else {
                      scheduleNext(0);
                    }
                  })
                );
              }
              // Work queued while no subscription listened is picked up now.
              if (subscribedQueue !== undefined && !workerTickInFlight) scheduleNext(0);
            };
            followQueues();

            workerLoopRunning = true;
            scheduleNext(minIntervalMs);
          }
          const addr = server.address() as { address: string; port: number };
          resolvePromise({
            host: addr.address,
            port: addr.port,
            url: `${tlsServer ? 'https' : 'http'}://${addr.address.includes(':') ? `[${addr.address}]` : addr.address}:${addr.port}`,
          });
        });
      });
    },
    setTls(tls) {
      if (!tlsServer) throw new Error('setTls needs a server created with tls.');
      // setSecureContext rebuilds the whole context from what it is given: an option left out goes
      // back to the process default (which --tls-min-v1.0 lowers), so the floor is passed again.
      tlsServer.setSecureContext({ cert: tls.cert, key: tls.key, minVersion: TLS_MIN_VERSION });
    },
    async close() {
      closing = true;
      workerLoopRunning = false;
      // From now on /readyz says so, not the answer it gave a moment ago.
      readinessReuse = undefined;
      stopFollowingSwaps?.();
      unwatchKernel?.();
      unwatchKernel = undefined;
      for (const unsub of queueUnsubscribes.splice(0)) {
        try {
          unsub();
        } catch {
          // Ignore unsubscribe errors on shutdown.
        }
      }
      for (const stream of [...activeStreams]) {
        stream.close(false);
      }
      if (workerTimer !== undefined) {
        clearTimeout(workerTimer);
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
        // Close idle keep-alive sockets immediately and enforce a hard drain deadline on active sockets.
        server.closeIdleConnections?.();
        const forceTimer = setTimeout(() => {
          server.closeAllConnections?.();
        }, shutdownTimeoutMs);
        forceTimer.unref?.();
        server.close((err) => {
          clearTimeout(forceTimer);
          if (err) reject(err);
          else resolvePromise();
        });
      });
    },
  };
}
