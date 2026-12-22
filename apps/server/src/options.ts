import type { Server } from 'node:http';
import type { IdentityDriver } from '@neusym/contract-identity';
import type { Kernel } from '@neusym/kernel';
import type { ResolvedDomainSeeds } from '@neusym/loader';
import type { QueuePruneSettings } from '@neusym/operator';
import type { Clock, IdGenerator } from '@neusym/sdk';
import type { ServerRateLimiter } from './rate-limit.js';

// What `createOperatorServer` takes and hands back, and the principals, webhook sources and loops it
// is configured with.

/** The roles route policies name (`RouteRole`): three in the principal's tenant, and `platform_admin`. */
export type ServerRole = 'platform_admin' | 'operator' | 'approver' | 'client';

export interface ServerPrincipal {
  readonly tenantId: string;
  readonly actorId: string;
  /**
   * `operator`, `approver` and `client` act in `tenantId`. `platform_admin` reaches the routes that act
   * on the whole process (`POST /workers/drain`, `POST /admin/reload`) and nothing else: a principal
   * holding it alone is refused every tenant route, the client ones included.
   */
  readonly roles: readonly ServerRole[];
  /**
   * Optional fine-grained permissions (e.g. `["approvals:read", "approvals:decide"]`).
   * When present, the principal is restricted strictly to matching route permissions (least privilege).
   * When omitted, role-based access (`operator` / `approver` / `client`) applies unchanged.
   */
  readonly permissions?: readonly string[];
}

export interface WebhookSourceConfig {
  /**
   * Optional inline HMAC secret. When omitted, verification (signature, timestamp window, and
   * bounded replay tracking) is delegated to the loaded `identity@1` driver's `verifyWebhook`.
   */
  readonly secret?: string;
  readonly tenantId: string;
  readonly producerToken: string;
  readonly actorId?: string;
  /** Optional server-side instruction prompt template (external webhook body stays in tainted contextItems). */
  readonly promptTemplate?: string;
  /** Optional worker pool role routed on admitted tasks (validated against `WORKER_ROLE_RE` at startup). */
  readonly workerRole?: string;
  /** Optional agent definition id pinned on admitted tasks. */
  readonly agentDefId?: string;
  /** Optional agent name admitted tasks ask for (resolved when each run starts); not with `agentDefId`. */
  readonly agentDefName?: string;
  /**
   * Delivery mode for incoming webhooks:
   * - `'task'` (default): calls `intake.admit()` to create one task directly.
   * - `'event'`: calls `intake.ingestEvent()` to commit `external.event.received` onto the event bus
   *   so multiple trigger rules and semantic routers can react independently.
   */
  readonly mode?: 'task' | 'event';
  /** Fallback external event type used in `mode: 'event'` when the webhook body omits `eventType`. */
  readonly defaultEventType?: string;
  /** Optional dotted path inside the webhook JSON body providing `intentKey` for out-of-order rejection. */
  readonly intentKeyField?: string;
  /** Optional dotted path inside the webhook JSON body providing domain `eventTimestampMs`. */
  readonly eventTimestampField?: string;
  /** Optional dotted path inside the webhook JSON body providing scalar `subjectId`. */
  readonly subjectIdField?: string;
}

export interface ServerWorkerLoopOptions {
  readonly enabled?: boolean;
  readonly intervalMs?: number;
  readonly minIntervalMs?: number;
  readonly maxIntervalMs?: number;
  readonly refill?: boolean;
  readonly limit?: number;
  readonly onError?: (err: unknown) => void;
  /**
   * Tenants each tick sweeps (`sweepUnknown`, stalled saga compensations) from the start, before
   * any of them makes a request. The tenants of `tokens` and `webhooks` are swept too, and every
   * tenant that authenticates (an OIDC bearer included) is added as it is seen. Tenants the store
   * has events for are swept on the first tick and once a minute after, without being named.
   */
  readonly tenantIds?: readonly string[];
  /**
   * Deletes closed queue jobs (`done`, `dead`) last updated longer ago than `olderThanMs`, at most
   * once every `intervalMs` (default an hour; the first tick prunes), through the bound `queue@1`
   * driver's host-only `pruneCompleted`. Absent: never. A driver that cannot prune, or a prune that
   * fails, is reported to `onError` and the tick goes on.
   */
  readonly pruneCompleted?: QueuePruneSettings;
}

export interface ServerRateLimitOptions {
  /** Sliding window length in ms (default: 60_000). */
  readonly windowMs?: number;
  /** Maximum requests per bucket within `windowMs` (default: 600). */
  readonly maxRequests?: number;
  /**
   * Maximum distinct buckets kept in memory of each kind, client address, principal and webhook
   * (default: 10_000 each); a bucket at its limit is kept while any other can go.
   */
  readonly maxBuckets?: number;
}

/** One request as `onRequestFinished` reports it. */
export interface ServerRequestRecord {
  readonly method: string;
  /** Without its query string. */
  readonly path: string;
  /** The route it matched (`tasks.list`, `readyz`), or `unmatched`. */
  readonly route: string;
  readonly status: number;
  readonly durationMs: number;
  readonly requestId: string;
  /**
   * The trace every context the request ran in shares, when it made one: the events it caused carry
   * it (`GET /events?traceId=`), and so do the spans the telemetry driver exports.
   */
  readonly traceId?: string;
  /** The tenant it authenticated as (or the webhook's). */
  readonly tenantId?: string;
  /** The connection closed before the whole response was sent. */
  readonly aborted?: boolean;
}

export interface OperatorServerOptions {
  readonly kernel: Kernel;
  /** Optional dynamic kernel accessor (used with `KernelSupervisor` for zero-downtime hot reload). */
  readonly getKernel?: () => Kernel;
  /**
   * A workspace a reload can swap (`KernelSupervisor` from `@neusym/loader` is one). Each request and
   * each worker loop tick leases the kernel current when it starts and runs on it to its end, so a
   * reload neither mixes two kernels in one request nor closes a kernel under work still using it.
   * Takes the place of `getKernel`.
   */
  readonly workspace?: ReloadableWorkspace;
  /**
   * The domain seeds of the workspace `kernel` was booted from (`ServerWorkspace.seeds`), applied to
   * a tenant the server meets after boot when it is onboarded on that kernel. Without it, onboarding
   * runs the tenant's kit data migrations only.
   */
  readonly domainSeeds?: (kernel: Kernel) => ResolvedDomainSeeds | undefined;
  /** Optional zero-downtime hot-reload callback invoked by `POST /admin/reload`. */
  readonly reloadWorkspace?: () => Promise<{
    readonly kernel: Kernel;
    readonly generation: number;
    readonly level: string;
    readonly kits: readonly string[];
  }>;
  /** Bearer token -> authenticated principal mapping. */
  readonly tokens?: Readonly<Record<string, ServerPrincipal>>;
  /** Optional `identity@1` driver used when static `tokens` do not match a Bearer caller. */
  readonly identity?: IdentityDriver;
  /** Optional background tick loop driving due timers + queued workers automatically. */
  readonly workerLoop?: ServerWorkerLoopOptions;
  /**
   * Told about every unexpected error behind a 5xx response (the client sees only `INTERNAL_ERROR`),
   * with the request's method and path (no query string). Without it the error is lost. A throwing
   * listener is ignored.
   */
  readonly onInternalError?: (
    err: unknown,
    request: { readonly method: string; readonly path: string; readonly requestId?: string; readonly traceId?: string }
  ) => void;
  /**
   * Told about every request once its response is done or its connection closed, for an access log.
   * A throwing listener is ignored.
   */
  readonly onRequestFinished?: (request: ServerRequestRecord) => void;
  /** Registered HMAC-signed webhook sources keyed by `:source` path segment. */
  readonly webhooks?: Readonly<Record<string, WebhookSourceConfig>>;
  readonly clock?: Clock;
  readonly ids?: IdGenerator;
  /** Allowed clock skew / replay window for signed webhooks (default: 300_000 ms = 5 min). */
  readonly webhookReplayWindowMs?: number;
  /** Maximum live webhook event ids remembered per source before failing closed (default: 10_000). */
  readonly maxWebhookReplayEntriesPerSource?: number;
  /** Maximum request body size in bytes (default: 1 MiB). */
  readonly maxBodyBytes?: number;
  /** Maximum task prompt length in characters on POST /tasks (default: 32_768). */
  readonly maxPromptChars?: number;
  /**
   * How long a request that runs a task (`POST /tasks` with `run: true`, `POST /tasks/:id/run`)
   * waits for the run, in ms (default 30_000; 0 answers at once). Past it the request is answered
   * `202` with the task as it stands, its run id, and `Location: /tasks/:id`; the run goes on.
   */
  readonly syncRunWaitMs?: number;
  /** Maximum concurrent in-flight non-health HTTP requests before answering 503 (default: 256). */
  readonly maxConcurrentRequests?: number;
  /** Per-client fixed-window rate limit (default: 600 req / 60s; pass `false` to disable). */
  readonly rateLimit?: ServerRateLimitOptions | false;
  /**
   * Counts requests instead of the in-process fixed window `rateLimit` configures: one backed by a
   * store all replicas share makes the limit hold across them. Ignored when `rateLimit` is `false`. A
   * limiter that throws lets the request through and is reported to `onInternalError`.
   */
  readonly rateLimiter?: ServerRateLimiter;
  /**
   * Reverse proxies (addresses or CIDR ranges) whose `X-Forwarded-For` is believed. Behind them the
   * client address that rate limits key on is the right-most address in the header that is not one
   * of them; from anyone else the header is ignored. Default: none (the socket's peer is the client).
   */
  readonly trustedProxies?: readonly string[];
  /** Session-owner bindings remembered per tenant before the least recently used goes (default 10_000). */
  readonly maxTrackedSessionsPerTenant?: number;
  /**
   * Producer tokens the server holds for its callers' own intake sources (one per tenant and actor,
   * used by `POST /events/ingest` and `POST /tasks`) before the least recently used goes; that
   * caller's next request gets a new one (default 10_000).
   */
  readonly maxApiProducerTokens?: number;
  /** HTTP server headersTimeout in ms (default: 15_000). */
  readonly headersTimeoutMs?: number;
  /** HTTP server requestTimeout in ms (default: 60_000). */
  readonly requestTimeoutMs?: number;
  /** HTTP server keepAliveTimeout in ms (default: 5_000). */
  readonly keepAliveTimeoutMs?: number;
  /** Grace period in ms before `close()` force-closes remaining active sockets (default: 10_000). */
  readonly shutdownTimeoutMs?: number;
  /** When true, `GET /.well-known/agent-card.json` is served without Bearer auth (default: false — Bearer required). */
  readonly exposePublicAgentCard?: boolean;
  /**
   * The tenant whose agent card `GET /.well-known/agent-card.json` serves without a token. Required
   * with `exposePublicAgentCard`: a card the `a2a@1` provider keeps per tenant is never one the
   * server guessed.
   */
  readonly publicAgentCardTenantId?: string;
  /** Largest artifact body served by `GET /artifacts/:id/content` in bytes (default: 1_048_576). */
  readonly maxArtifactResponseBytes?: number;
  /**
   * Fallback poll interval for `GET /events/stream` in ms (default: 15_000). A stream reads as soon as
   * the kernel says its tenant's log changed (`watchEvents`); the poll only catches what no hint named.
   */
  readonly eventStreamPollMs?: number;
  /** Maximum concurrent SSE streams across all tenants (default: 64). */
  readonly maxEventStreams?: number;
  /** Maximum concurrent SSE streams per tenant (default: 8). */
  readonly maxEventStreamsPerTenant?: number;
  /** Maximum lifetime of one SSE stream in seconds before the server ends it for re-auth (default: 900). */
  readonly maxEventStreamSeconds?: number;
  /** Keepalive comment interval for SSE streams in ms (default: 15_000). */
  readonly eventStreamKeepAliveMs?: number;
  /** Maximum time an SSE stream may stall waiting for `drain` before its socket is destroyed (default: 30_000). */
  readonly eventStreamDrainTimeoutMs?: number;
  /**
   * Roles whose task queues `GET /workers/queues` always reports, besides the plain queue and each
   * `?role=` (the workspace's worker-pool `allowedRoles` and tasks `allowedCreateRoles`).
   */
  readonly queueRoles?: readonly string[];
  /**
   * Bearer token a Prometheus scraper sends to `GET /metrics`; without it the route answers 404. A
   * token of its own, apart from the principals: it reads process-wide counts only, never a
   * tenant's data, and an operator token of one tenant cannot read counts that cover the others.
   */
  readonly metricsToken?: string;
  /**
   * Serves HTTPS with this certificate and key instead of plain HTTP. Without it, put a
   * TLS-terminating proxy (or a service mesh sidecar) in front of anything but loopback.
   */
  readonly tls?: ServerTlsOptions;
  /** Time each driver gets to answer a `GET /readyz` check before it counts as not ready (default 2_000 ms). */
  readonly readinessTimeoutMs?: number;
  /**
   * Told when `GET /readyz` turns ready or not ready, or what fails changes, with each failing
   * check's code and message (the probe's response names the checks only). A throwing listener is ignored.
   */
  readonly onReadinessChange?: (ready: boolean, failures: readonly ReadinessFailure[]) => void;
}

/** A check `GET /readyz` found failing: a bound driver (its port name), the worker loop, or the server itself. */
export interface ReadinessFailure {
  readonly check: string;
  readonly code: string;
  readonly message: string;
}

export interface OperatorServerHandle {
  /** The listening server: an `https` one (whose API this type covers) when `tls` was given. */
  readonly server: Server;
  listen(port?: number, host?: string): Promise<{ host: string; port: number; url: string }>;
  close(): Promise<void>;
  /** Swaps in a renewed certificate and key for new connections (with `tls` only; otherwise throws). */
  setTls(tls: ServerTlsOptions): void;
}

/** A workspace whose kernel a reload swaps, as the server uses it (see `OperatorServerOptions.workspace`). */
export interface ReloadableWorkspace {
  /** The current kernel. */
  readonly kernel: Kernel;
  /** Leases the current kernel: it is not closed before `release()`. */
  acquire(): { readonly kernel: Kernel; release(): void };
  /**
   * Calls `listener` when a reload swapped in a new kernel, before the old one closes; returns the
   * function that removes it. The server moves its event streams and queue wakeups then, whoever
   * started the reload (`POST /admin/reload`, a signal, the host itself).
   */
  onSwap?(listener: (next: { readonly kernel: Kernel }) => void): () => void;
}

/** PEM certificate chain and private key for serving HTTPS directly (no TLS-terminating proxy). */
export interface ServerTlsOptions {
  readonly cert: string | Buffer;
  readonly key: string | Buffer;
}
