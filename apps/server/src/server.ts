import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type RequestListener, type Server, type ServerResponse } from 'node:http';
import { createServer as createTlsServer, type Server as TlsServer } from 'node:https';
import { A2A_PORT, type A2aPort } from '@neusym/contract-a2a';
import type { A2aMessage } from '@neusym/contract-a2a-transport';
import {
  APPROVALS_PORT,
  type ApprovalStatus,
  type ApprovalsPort,
  type DecideApprovalInput,
} from '@neusym/contract-approvals';
import { ARTIFACTS_PORT, type ArtifactKind, type ArtifactsPort } from '@neusym/contract-artifacts';
import { AUDIT_PORT, type AuditPort } from '@neusym/contract-audit';
import { BLACKBOARD_PORT, type BlackboardPort } from '@neusym/contract-blackboard';
import {
  BUDGET_PORT,
  type BudgetLimits,
  type BudgetPort,
  type ModelUsageRecord,
  type ReserveAttemptInput,
} from '@neusym/contract-budget';
import {
  CONSTRAINTS_PORT,
  type ConstraintEntry,
  type ConstraintsPort,
} from '@neusym/contract-constraints';
import { CONVERGENCE_PORT, type ConvergencePort } from '@neusym/contract-convergence';
import {
  DELEGATION_PORT,
  type DelegationPort,
  type DisputeStatus,
  type SpawnBatchInput,
} from '@neusym/contract-delegation';
import {
  DEFECT_OWNER_LAYERS,
  DEFECT_SEVERITIES,
  DIAGNOSTICS_PORT,
  FEEDBACK_SOURCES,
  REPORT_GROUPINGS,
  RUN_CATEGORIES,
  RUN_DEFECT_SOURCES,
  type DefectOwnerLayer,
  type DefectSeverity,
  type DiagnosticsPort,
  type FeedbackSource,
  type ReportGrouping,
  type RunCategory,
  type RunDefectSource,
} from '@neusym/contract-diagnostics';
import {
  EVALS_PORT,
  type CreateTrialCaseInput,
  type EvalExpectation,
  type EvalTargetRef,
  type EvalsPort,
  type StartTrialRunOptions,
} from '@neusym/contract-evals';
import {
  EVENT_ROUTER_PORT,
  type EventRouteDefinition,
  type EventRouteMode,
  type EventRouterPort,
  type RoutingDecisionStatus,
} from '@neusym/contract-event-router';
import { EXECUTOR_PORT, type ExecutorPort } from '@neusym/contract-executor';
import {
  GOALS_PORT,
  type GoalCriterion,
  type GoalKind,
  type GoalStatus,
  type GoalsPort,
} from '@neusym/contract-goals';
import {
  GRANTS_PORT,
  type GrantStatus,
  type GrantsPort,
} from '@neusym/contract-grants';
import {
  CODE_WEBHOOK_REPLAY_RECORD_FULL,
  createWebhookReplayRecord,
  IDENTITY_PORT,
  type IdentityDriver,
} from '@neusym/contract-identity';
import { INTAKE_PORT, type IntakePort } from '@neusym/contract-intake';
import {
  MEMORY_PORT,
  type MemoryClaimKind,
  type MemoryClaimStatus,
  type MemoryPort,
} from '@neusym/contract-memory';
import { MODEL_ROUTER_PORT, type ModelRouterPort } from '@neusym/contract-model-router';
import {
  OPERATIONS_PORT,
  type OperationStatus,
  type OperationsPort,
  type ReconcileOperationInput,
} from '@neusym/contract-operations';
import {
  PLANNER_PORT,
  type PlanStatus,
  type CreatePlanInput,
  type PlanStepInput,
  type RevisePlanInput,
  type PlannerPort,
} from '@neusym/contract-planner';
import {
  REVERSIBILITY_PORT,
  type ReversibilityPort,
  type ReversibilityRule,
  type UndoTier,
} from '@neusym/contract-reversibility';
import {
  REVIEW_PORT,
  type ReviewPort,
  type ReviewStatus,
  type ReviewSubjectKind,
} from '@neusym/contract-review';
import {
  WORKING_STATE_PORT,
  type WorkingStatePort,
} from '@neusym/contract-working-state';
import {
  PROPOSALS_PORT,
  PROPOSAL_STATES,
  type ProposalState,
  type ProposalsPort,
} from '@neusym/contract-proposals';
import {
  RELEASES_PORT,
  type CanaryPolicy,
  type ReleaseGateCriteria,
  type ReleaseState,
  type ReleasesPort,
  type StartCanaryInput,
} from '@neusym/contract-releases';
import { RULES_PORT, type DeclarativeRule, type RulesPort } from '@neusym/contract-rules';
import { SAGA_PORT, type SagaPort, type SagaStatus } from '@neusym/contract-saga';
import { SCOPES_PORT, type ScopesPort } from '@neusym/contract-scopes';
import { SECRETS_PORT, type SecretsPort } from '@neusym/contract-secrets';
import { SKILLS_PORT, type SkillScriptSpec, type SkillsPort } from '@neusym/contract-skills';
import { QUEUE_PORT, type QueueDriver } from '@neusym/contract-queue';
import {
  isTaskStatus,
  isTerminalTaskStatus,
  TASK_CREATE_REFUSAL_CODES,
  TASKS_PORT,
  WORKER_ROLE_RE,
  type ListTasksFilter,
  type TaskAcceptanceCriterion,
  type TaskRecord,
  type TaskStatus,
  type TasksPort,
} from '@neusym/contract-tasks';
import { TIMERS_PORT, type TimersPort } from '@neusym/contract-timers';
import { TOOLS_PORT, type TargetStateReading, type ToolsPort } from '@neusym/contract-tools';
import {
  readTaskQueueDepths,
  TASK_QUEUE,
  taskQueueForRole,
  WORKERS_PORT,
  type WorkersPort,
} from '@neusym/contract-workers';
import {
  WORKSPACE_UI_PORT,
  type WorkspaceTaskTreeNode,
  type WorkspaceUiPort,
} from '@neusym/contract-workspace-ui';
import type { Kernel, KernelReadiness } from '@neusym/kernel';
import type { ResolvedDomainSeeds } from '@neusym/loader';
import {
  isValidSessionId,
  readEventPath,
  type ActionEffectKind,
  type CaptureLevel,
  type Clock,
  type IdGenerator,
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
  admitOrCreateTask,
  assertReleaseGateAllowsDirectActivation,
  collectWaitingSnapshot,
  createTrustedProducerTokens,
  isRetentionTarget,
  onboardTenant,
  pruneRetention,
  RETENTION_TARGETS,
  RetentionTargetUnavailableError,
  runWorkerSweepTick,
  TaskAdmissionRejectedError,
  WorkerSweepState,
  type QueuePruneSettings,
  type RetentionTarget,
  type WorkerSweepKernel,
  type WorkerSweepReport,
} from '@neusym/operator';
import { createClientAddressResolver } from './client-address.js';
import { PROMETHEUS_CONTENT_TYPE, ServerMetrics } from './metrics.js';
import { createMemoryRateLimiter, type RateLimitDecision, type ServerRateLimiter } from './rate-limit.js';
import { createServerIds, serverSystemClock } from './workspace.js';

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
const EVAL_SUITE_NAME_RE = /^[A-Za-z0-9._-]{1,64}$/;
const VALID_ARTIFACT_KINDS: ReadonlySet<ArtifactKind> = new Set(['draft', 'evidence', 'report', 'data']);
const VALID_GOAL_STATUSES: ReadonlySet<GoalStatus> = new Set(['active', 'achieved', 'paused', 'cancelled']);
const VALID_PLAN_STATUSES: ReadonlySet<PlanStatus> = new Set(['active', 'paused', 'completed', 'cancelled']);
const VALID_ACTION_EFFECTS: ReadonlySet<ActionEffectKind> = new Set(['read', 'draft', 'execute', 'commit']);
const VALID_TARGET_KINDS: ReadonlySet<EvalTargetRef['kind']> = new Set([
  'agent_def',
  'skill',
  'rule_table',
  'model_route',
  'constraint_set',
]);

function parseOptionalTargetRef(raw: unknown, errorCode: string, label: string): EvalTargetRef | undefined {
  if (raw === undefined) return undefined;
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new HttpError(400, errorCode, `${label} must be an object with kind and id.`);
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.kind !== 'string' || !VALID_TARGET_KINDS.has(obj.kind as EvalTargetRef['kind'])) {
    throw new HttpError(400, errorCode, `${label}.kind must be agent_def, skill, rule_table, model_route, or constraint_set.`);
  }
  if (typeof obj.id !== 'string' || obj.id.trim().length === 0) {
    throw new HttpError(400, errorCode, `${label}.id must be a non-empty string.`);
  }
  return {
    kind: obj.kind as EvalTargetRef['kind'],
    id: obj.id.trim(),
    ...(typeof obj.name === 'string' && obj.name.trim().length > 0 ? { name: obj.name.trim() } : {}),
  };
}
const RESPONSE_TAKEN = Symbol('neusym.server.response-taken');

/**
 * Sent with every response. The CSP lets nothing load or run and nothing frame the page, so an artifact
 * a browser renders inline stays inert; the HTML snapshot sends its own, allowing inline styles.
 */
const SECURITY_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  'content-security-policy': "default-src 'none'; frame-ancestors 'none'",
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'cache-control': 'no-store',
});

function sha256Buf(text: string): Buffer {
  return createHash('sha256').update(text, 'utf8').digest();
}

function safeStringEqual(a: string, b: string): boolean {
  return timingSafeEqual(sha256Buf(a), sha256Buf(b));
}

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
    ...SECURITY_HEADERS,
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload, 'utf8'),
  });
  res.end(payload);
}

function sendBytes(
  res: ServerResponse,
  status: number,
  body: Uint8Array,
  contentType: string,
  extraHeaders?: Readonly<Record<string, string>>
): void {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    'content-type': contentType,
    'content-length': buf.length,
    ...(extraHeaders ?? {}),
  });
  res.end(buf);
}

/** Media types outside `text/*` whose content is text. */
const TEXTUAL_MEDIA_TYPES: ReadonlySet<string> = new Set([
  'application/ecmascript',
  'application/graphql',
  'application/javascript',
  'application/rtf',
  'application/sql',
  'application/x-httpd-php',
  'application/x-javascript',
  'application/x-latex',
  'application/x-sh',
  'application/x-tex',
  'application/x-www-form-urlencoded',
]);
/** Subtype words that mark a text format: `xml`, `atom+xml`, `x-ndjson`, `jsonl`, `x-yaml`, `toml`, `csv`... */
const TEXTUAL_SUBTYPE_RE = /(?:^|[.+-])(?:json|jsonl|jsonlines|ndjson|xml|yaml|yml|toml|csv|tsv)(?:$|[.+-])/;

/**
 * Sorts a stored artifact content type into what the content route answers with. The stored type is
 * chosen by whoever saved the artifact, often the model, so it decides only the response type; the
 * route redacts any content that decodes as UTF-8 whatever the type says (see `artifacts.content`).
 */
function classifyArtifactContentType(storedContentType: string): {
  readonly kind: 'text' | 'json' | 'other';
  readonly responseContentType: string;
} {
  const mediaType = storedContentType.split(';')[0]!.trim().toLowerCase();
  if (mediaType === 'application/json' || mediaType.endsWith('+json')) {
    return { kind: 'json', responseContentType: 'application/json' };
  }
  const slash = mediaType.indexOf('/');
  const type = slash > 0 ? mediaType.slice(0, slash) : '';
  const subtype = slash > 0 ? mediaType.slice(slash + 1) : '';
  if (
    type === 'text' ||
    (type === 'message' && subtype.length > 0) ||
    TEXTUAL_MEDIA_TYPES.has(mediaType) ||
    (subtype.length > 0 && TEXTUAL_SUBTYPE_RE.test(subtype))
  ) {
    return { kind: 'text', responseContentType: 'text/plain; charset=utf-8' };
  }
  return { kind: 'other', responseContentType: 'application/octet-stream' };
}

/** The bytes as text when they are well-formed UTF-8, else undefined. */
function decodeUtf8Strict(bytes: Uint8Array): string | undefined {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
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

function parseBoundedIntParam(
  raw: string | null,
  name: string,
  min: number,
  max: number
): number | undefined {
  if (raw === null) return undefined;
  if (!/^\d+$/.test(raw)) {
    throw new HttpError(400, 'INVALID_URL', `Query parameter "${name}" must be an integer between ${min} and ${max}.`);
  }
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    throw new HttpError(400, 'INVALID_URL', `Query parameter "${name}" must be an integer between ${min} and ${max}.`);
  }
  return n;
}

/**
 * How a refused direct activation (`RELEASE_GATE_REQUIRED`, while `releases@1` is loaded) tells the
 * caller to make the version live instead.
 */
const RELEASE_PROMOTE_HINT = 'POST /releases/:id/promote';

/** Starts the source an authenticated `POST /events/ingest` caller ingests under by default. */
const API_SOURCE_PREFIX = 'api:';

/**
 * The producer an authenticated `POST /events/ingest` caller ingests as by default, and every
 * `POST /tasks` caller's tasks are admitted as: one per tenant and actor, so two tenants' actors of
 * one name never share a producer or its token. The tenant is escaped (`:` among others), so no
 * other tenant and actor pair names the same source.
 */
function apiSourceOf(principal: { readonly tenantId: string; readonly actorId: string }): string {
  return `${API_SOURCE_PREFIX}${encodeURIComponent(principal.tenantId)}:${principal.actorId}`;
}

/** Sets `key` as the most recently used entry of `map`, dropping the least recently used past `max`. */
function touchBounded<V>(map: Map<string, V>, key: string, value: V, max: number): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > max) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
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
    case 'IDENTITY_PROVIDER_UNAVAILABLE':
      return new HttpError(503, code, 'Identity provider is temporarily unavailable.');
    case 'A2A_INBOUND_DISABLED':
    case 'ARBITER_MISMATCH':
    case 'DELEGATION_DENIED':
    case 'PLAN_TRIAL_DENIED':
    case 'SELF_APPROVAL_FORBIDDEN':
    case 'STANDING_SEAL_REQUIRED':
    case 'TARGET_STATE_READ_DENIED':
    case 'TASK_ACTOR_MISMATCH':
    case 'WORKER_ROLE_NOT_CREATABLE':
      return new HttpError(403, code, msg);
    case 'A2A_EXCHANGE_NOT_FOUND':
    case 'A2A_TASK_NOT_FOUND':
    case 'APPROVAL_NOT_FOUND':
    case 'DEFECT_NOT_DEFINED':
    case 'DISPUTE_NOT_FOUND':
    case 'PARENT_TASK_NOT_FOUND':
    case 'PLAN_NOT_FOUND':
    case 'EVAL_RUN_NOT_FOUND':
    case 'GOAL_NOT_FOUND':
    case 'MEMORY_CLAIM_NOT_FOUND':
    case 'OPERATION_NOT_FOUND':
    case 'PROPOSAL_NOT_FOUND':
    case 'RELEASE_NOT_FOUND':
    case 'SAGA_NOT_FOUND':
    case 'TASK_NOT_FOUND':
    case 'TRIAL_TARGET_NOT_FOUND':
      return new HttpError(404, code, msg);
    case 'A2A_BUDGET_BLOCKED':
    case 'A2A_CARD_HASH_MISMATCH':
    case 'APPROVAL_STALE':
    case 'APPROVAL_TARGET_STATE_CHANGED':
    case 'TARGET_STATE_ARGS_REDACTED':
    case 'APPROVAL_NOT_PENDING':
    case 'APPROVAL_EXPIRED':
    case 'BUDGET_DURATION_EXCEEDED':
    case 'CANARY_APPROVAL_REQUIRED':
    case 'CANARY_NOT_ACTIVE':
    case 'CAS_CONFLICT':
    case 'DISPUTE_ALREADY_RESOLVED':
    case 'EVAL_GATE_REQUIRED':
    case 'EVAL_SUITE_HELD_OUT_IMMUTABLE':
    case 'EVAL_SUITE_IS_TRIAL':
    case 'EVAL_SUITE_LOCKED':
    case 'EVAL_SUITE_NOT_TRIAL':
    case 'MAX_SUBTASKS_EXCEEDED':
    case 'OPERATION_ALREADY_TERMINAL':
    case 'GOAL_CANCELLED':
    case 'PLAN_ALREADY_EXISTS':
    case 'PLAN_BUDGET_LIMIT_EXCEEDED':
    case 'PLAN_CLOSED':
    case 'PLAN_MANDATORY_STEP_DROPPED':
    case 'PLAN_SPLIT_RULE_VIOLATION':
    case 'PLAN_STALE_GOAL_REVISION':
    case 'PROPOSAL_CLAIM_LOST':
    case 'PROPOSAL_CLOSED':
    case 'PROPOSAL_RELEASE_REVOKED':
    case 'PROPOSAL_SUPERSEDED':
    case 'RELEASE_GATE_BLOCKED':
    case 'RELEASE_GATE_REQUIRED':
    case 'RESTORE_MODE_BLOCKED':
    case 'REVIEW_ALREADY_SETTLED':
    case 'SAGA_ALREADY_COMPLETED':
    case 'SAGA_BUDGET_BLOCKED':
    case 'SAGA_NOT_ACTIVE':
    case 'SAGA_STEP_LIMIT':
    case 'ROLLBACK_TARGET_INELIGIBLE':
    case 'SCOPE_ID_IN_USE':
    case 'SCOPE_REVOKED':
    case 'AUDIT_CHAIN_INVALID':
      return new HttpError(409, code, msg);
    case 'CAPTURE_NOT_ALLOWED':
    case 'EVAL_AGENT_DEF_MISMATCH':
    case 'EVAL_CAPTURE_NOT_ALLOWED':
    case 'EVAL_TRIAL_BUDGET_REQUIRED':
    case 'EVAL_TRIAL_EVIDENCE_UNAVAILABLE':
    case 'EVAL_TRIAL_NOT_CAPTURABLE':
    case 'ARBITER_REQUIRED':
    case 'INVALID_DECISION':
    case 'INVALID_DELEGATION_BATCH':
    case 'INVALID_DISPUTE':
    case 'INVALID_DISPUTE_CHOICE':
    case 'INVALID_APPROVAL_REQUEST':
    case 'INVALID_EVENT_ROUTE':
    case 'INVALID_MODEL_ROUTE':
    case 'INVALID_PLAN':
    case 'INVALID_PLAN_CYCLE':
    case 'INVALID_PLAN_DEPENDENCY':
    case 'INVALID_PROCEDURE_INPUT':
    case 'INVALID_RECONCILE_STATUS':
    case 'INVALID_RULE_TABLE':
    case 'INVALID_SKILL':
    case 'INVALID_STEP_CONDITION':
    case 'INVALID_STEP_REFERENCE':
    case 'INVALID_STEP_RETRY':
    case 'WORKING_STATE_INVALID':
    case 'INVALID_TASK_INPUT':
    case 'PLAN_PROCEDURE_INPUT_FORBIDDEN':
    case 'STEP_REFERENCE_UNRESOLVED':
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
    case 'PROPOSAL_TARGET_UNSUPPORTED':
    case 'A2A_INVALID_REQUEST':
    case 'A2A_PEER_UNKNOWN':
    case 'SAGA_INVALID':
    case 'STANDING_SEAL_COMMIT_FORBIDDEN':
      return new HttpError(400, code, msg);
    default:
      // review #26: only the domain codes above reach the client. Anything else, such as a Node
      // ENOENT/EACCES or a SQLite error, is an internal failure whose message may carry paths or
      // internals, so it is never echoed.
      return new HttpError(500, 'INTERNAL_ERROR', 'Internal server error.');
  }
}

/**
 * The budget port's reserve refusals, a closed set (each a 409 a relay proxy acts on: wait, stop, or
 * fix its pricing). A code a newer provider adds is reported generically rather than echoed.
 */
function reserveRefusal(code: string, reason: string): HttpError {
  switch (code) {
    case 'BUDGET_COST_EXCEEDED':
    case 'BUDGET_COST_UNPRICED':
    case 'BUDGET_SCOPE_NOT_FOUND':
    case 'BUDGET_TOKENS_EXCEEDED':
    case 'BUDGET_VELOCITY_EXCEEDED':
    case 'FENCE_STALE':
    case 'FENCE_UNVERIFIABLE':
    case 'KILL_SWITCH_ACTIVE':
    case 'TOKENS_RESERVED':
      return new HttpError(409, code, reason);
    default:
      return new HttpError(409, 'BUDGET_RESERVATION_REFUSED', reason);
  }
}

/** Every prompt a task-creating body carries (plan steps, delegation items) obeys the task prompt cap. */
function assertPromptsWithinLimit(items: unknown, maxChars: number, code: string, label: string): void {
  if (!Array.isArray(items)) return;
  for (const item of items) {
    const prompt = (item as { prompt?: unknown } | null)?.prompt;
    if (typeof prompt === 'string' && prompt.length > maxChars) {
      throw new HttpError(400, code, `${label} prompt exceeds maximum allowed length of ${maxChars} characters.`);
    }
  }
}

/** Whether `attemptId` still holds a reservation on `scopeId`; a scope without a ledger is a 404. */
async function heldAttempt(budget: BudgetPort, ctx: RuntimeContext, scopeId: string, attemptId: string): Promise<boolean> {
  const ledger = await budget.getScopeBudget(ctx, scopeId);
  if (!ledger) throw new HttpError(404, 'BUDGET_SCOPE_NOT_FOUND', `Budget scope "${scopeId}" was not found.`);
  return ledger.attemptReservations !== undefined && Object.hasOwn(ledger.attemptReservations, attemptId);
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
    switch (routeId) {
      case 'tasks.list': {
        const tasks = kernel.getPort<TasksPort>(TASKS_PORT);
        if (!tasks?.listTasks) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${TASKS_PORT}" does not support listing tasks.`);
        const statusRaw = parsedUrl.searchParams.get('status')?.trim();
        let status: TaskStatus | undefined;
        if (statusRaw !== undefined && statusRaw.length > 0) {
          if (!isTaskStatus(statusRaw)) {
            throw new HttpError(400, 'INVALID_TASK', `Invalid task status "${statusRaw}".`);
          }
          status = statusRaw;
        }
        const workerRoleParam = parsedUrl.searchParams.get('workerRole')?.trim();
        if (workerRoleParam !== undefined && workerRoleParam.length > 0 && !WORKER_ROLE_RE.test(workerRoleParam)) {
          throw new HttpError(
            400,
            'INVALID_WORKER_ROLE',
            `Task workerRole ${JSON.stringify(workerRoleParam)} must match ${WORKER_ROLE_RE.source}.`
          );
        }
        const limitRaw = parsedUrl.searchParams.get('limit');
        let limit: number | undefined;
        if (limitRaw !== null && limitRaw.length > 0) {
          if (!/^\d+$/.test(limitRaw)) {
            throw new HttpError(400, 'INVALID_URL', 'Query parameter "limit" must be a positive integer.');
          }
          const parsedLimit = Number(limitRaw);
          if (!Number.isSafeInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 200) {
            throw new HttpError(400, 'INVALID_URL', 'Query parameter "limit" must be between 1 and 200.');
          }
          limit = parsedLimit;
        }
        const privileged = isPrivilegedPrincipal(principal);
        const requestedActorId = parsedUrl.searchParams.get('actorId')?.trim() || undefined;
        if (!privileged && requestedActorId !== undefined && requestedActorId !== principal.actorId) {
          throw new HttpError(403, 'FORBIDDEN', `Actor "${principal.actorId}" cannot list another actor's tasks.`);
        }
        const goalId = parsedUrl.searchParams.get('goalId')?.trim() || undefined;
        const afterId = parsedUrl.searchParams.get('afterId')?.trim() || undefined;
        const includeTrials = privileged && parsedUrl.searchParams.get('includeTrials') === 'true';
        // Held-out replay tasks (shadow mode) hold evaluation cases: only an operator may list them.
        const includeShadow = principal.roles.includes('operator') && parsedUrl.searchParams.get('includeShadow') === 'true';
        const filter: ListTasksFilter = {
          ...(status !== undefined ? { status } : {}),
          ...(goalId ? { goalId } : {}),
          ...(workerRoleParam ? { workerRole: workerRoleParam } : {}),
          ...(privileged ? (requestedActorId ? { actorId: requestedActorId } : {}) : { actorId: principal.actorId }),
          ...(includeTrials ? { includeTrials: true } : {}),
          ...(includeShadow ? { includeShadow: true } : {}),
          ...(limit !== undefined ? { limit } : {}),
          ...(afterId ? { afterId } : {}),
        };
        const list = await tasks.listTasks(makeContext(principal, req), filter);
        sendJson(res, 200, { tasks: list });
        return;
      }

      case 'tasks.create': {
        const tasks = kernel.getPort<TasksPort>(TASKS_PORT);
        if (!tasks) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${TASKS_PORT}" is not loaded.`);
        const body = parseJsonBody(await readRawBody(req, maxBodyBytes));
        if (typeof body.prompt !== 'string' || body.prompt.trim().length === 0) {
          throw new HttpError(400, 'INVALID_TASK', 'Task prompt must be a non-empty string.');
        }
        if (body.prompt.length > maxPromptChars) {
          throw new HttpError(
            400,
            'INVALID_TASK',
            `Task prompt exceeds maximum allowed length of ${maxPromptChars} characters.`
          );
        }
        let workerRole: string | undefined;
        if (body.workerRole !== undefined) {
          if (typeof body.workerRole !== 'string' || !WORKER_ROLE_RE.test(body.workerRole)) {
            throw new HttpError(
              400,
              'INVALID_WORKER_ROLE',
              `Task workerRole ${JSON.stringify(body.workerRole)} must match ${WORKER_ROLE_RE.source}.`
            );
          }
          workerRole = body.workerRole;
        }
        let agentDefId: string | undefined;
        if (body.agentDefId !== undefined) {
          if (typeof body.agentDefId !== 'string' || body.agentDefId.trim().length === 0) {
            throw new HttpError(400, 'INVALID_TASK', 'Task agentDefId must be a non-empty string when provided.');
          }
          agentDefId = body.agentDefId.trim();
        }
        let procedureInput: Record<string, unknown> | undefined;
        if (body.procedureInput !== undefined) {
          if (body.procedureInput === null || typeof body.procedureInput !== 'object' || Array.isArray(body.procedureInput)) {
            throw new HttpError(400, 'INVALID_TASK', 'Task procedureInput must be a JSON object when provided.');
          }
          procedureInput = body.procedureInput as Record<string, unknown>;
        }
        let acceptanceCriteria: readonly TaskAcceptanceCriterion[] | undefined;
        if (body.acceptanceCriteria !== undefined) {
          if (!Array.isArray(body.acceptanceCriteria)) {
            throw new HttpError(400, 'INVALID_TASK', 'Task acceptanceCriteria must be an array when provided.');
          }
          acceptanceCriteria = body.acceptanceCriteria as readonly TaskAcceptanceCriterion[];
        }
        let scopeId: string | undefined;
        if (body.scopeId !== undefined) {
          if (!isPrivilegedPrincipal(principal)) {
            throw new HttpError(403, 'FORBIDDEN', 'Only operators or approvers may specify a custom task scopeId.');
          }
          if (typeof body.scopeId !== 'string' || body.scopeId.trim().length === 0) {
            throw new HttpError(400, 'INVALID_TASK', 'Task scopeId must be a non-empty string when provided.');
          }
          scopeId = body.scopeId.trim();
        }
        const requestedSession =
          (typeof body.sessionId === 'string' ? body.sessionId : undefined) ?? headerValue(req, 'x-session-id');
        const session = await bindSessionId(principal, requestedSession);
        const sessionId = session.sessionId;
        const ctx = makeContext(principal, req, { sessionId });

        // Through intake@1 when it is bound (its producer check, admission guards and context
        // stamping apply, as to every other task source), as the caller's own `api:` producer;
        // through tasks@1 otherwise.
        let created: Awaited<ReturnType<TasksPort['createTask']>>;
        try {
          ({ task: created } = await admitOrCreateTask(
            kernel,
            ctx,
            {
              prompt: body.prompt,
              ...(typeof body.goalId === 'string' ? { goalId: body.goalId } : {}),
              ...(scopeId !== undefined ? { scopeId } : {}),
              ...(workerRole !== undefined ? { workerRole } : {}),
              ...(agentDefId !== undefined ? { agentDefId } : {}),
              ...(procedureInput !== undefined ? { procedureInput } : {}),
              ...(acceptanceCriteria !== undefined ? { acceptanceCriteria } : {}),
            },
            { producer: apiProducers.producer(apiSourceOf(principal)), ids }
          ));
        } catch (err) {
          session.release();
          // A refused task input keeps tasks@1's code and status (mapDomainError); any other refusal
          // is intake's (a guard, its rate limit, UNTRUSTED_SCOPE_ID), a 403 as on POST /events/ingest.
          if (err instanceof TaskAdmissionRejectedError && !TASK_CREATE_REFUSAL_CODES.includes(err.code)) {
            throw new HttpError(403, err.code, err.reason ?? 'Intake did not admit the task.');
          }
          throw err;
        }
        session.confirm();
        let task = created;
        if (body.run === true) {
          const ran = await awaitRun(req, tasks.runTask(ctx, created.id));
          if (ran === undefined) {
            await sendRunGoingOn(res, tasks, ctx, created.id, { sessionId });
            return;
          }
          task = ran;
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
        // A held-out replay task (shadow mode) is shown to operators only, as in GET /tasks.
        if (!task || ((task.mode ?? 'live') !== 'live' && !principal.roles.includes('operator'))) {
          throw new HttpError(404, 'TASK_NOT_FOUND', `Task "${params.id}" was not found.`);
        }
        if (!isPrivilegedPrincipal(principal) && task.actorId !== principal.actorId) {
          throw new HttpError(403, 'FORBIDDEN', `Actor "${principal.actorId}" cannot read another actor's task.`);
        }
        sendJson(res, 200, { task });
        return;
      }

      case 'tasks.run': {
        const tasks = kernel.getPort<TasksPort>(TASKS_PORT);
        if (!tasks) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${TASKS_PORT}" is not loaded.`);
        const lookupCtx = makeContext(principal, req);
        const existing = await tasks.getTask(lookupCtx, params.id!);
        if (!existing) throw new HttpError(404, 'TASK_NOT_FOUND', `Task "${params.id}" was not found.`);
        if (!isPrivilegedPrincipal(principal) && existing.actorId !== principal.actorId) {
          throw new HttpError(403, 'FORBIDDEN', `Actor "${principal.actorId}" cannot run another actor's task.`);
        }
        // Run under the task's own actor (mirroring worker-pool) so an operator triggering a
        // client's task neither hits TASK_ACTOR_MISMATCH nor escalates the task's permissions.
        const runCtx =
          existing.actorId !== lookupCtx.actorId
            ? makeContext(principal, req, { actorId: existing.actorId ?? null })
            : lookupCtx;
        const task = await awaitRun(req, tasks.runTask(runCtx, params.id!));
        if (task === undefined) {
          await sendRunGoingOn(res, tasks, lookupCtx, params.id!);
          return;
        }
        await kernel.settleEvents();
        sendJson(res, 200, { task });
        return;
      }

      case 'tasks.cancel': {
        const tasks = kernel.getPort<TasksPort>(TASKS_PORT);
        if (!tasks) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${TASKS_PORT}" is not loaded.`);
        const rawBody = await readRawBody(req, maxBodyBytes);
        const body = rawBody.trim().length > 0 ? parseJsonBody(rawBody) : {};
        if (body.reason !== undefined && typeof body.reason !== 'string') {
          throw new HttpError(400, 'INVALID_TASK', 'Field "reason" must be a string when provided.');
        }
        const ctx = makeContext(principal, req);
        const existing = await tasks.getTask(ctx, params.id!);
        if (!existing) throw new HttpError(404, 'TASK_NOT_FOUND', `Task "${params.id}" was not found.`);
        if (!isPrivilegedPrincipal(principal) && existing.actorId !== principal.actorId) {
          throw new HttpError(403, 'FORBIDDEN', `Actor "${principal.actorId}" cannot cancel another actor's task.`);
        }
        if (isTerminalTaskStatus(existing.status)) {
          throw new HttpError(
            409,
            'TASK_ALREADY_TERMINAL',
            `Task "${params.id}" is already in terminal status "${existing.status}".`
          );
        }
        const reason =
          typeof body.reason === 'string' && body.reason.trim().length > 0
            ? body.reason.trim().slice(0, 500)
            : `Cancelled by ${principal.actorId}.`;
        const task = await tasks.transitionTask(ctx, params.id!, 'halted', {
          haltCode: 'TASK_CANCELLED',
          haltReason: reason,
        });
        await kernel.settleEvents();
        sendJson(res, 200, { task });
        return;
      }

      case 'workers.drain': {
        const workers = kernel.getPort<WorkersPort>(WORKERS_PORT);
        if (!workers?.drain) {
          throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${WORKERS_PORT}" with drain is not loaded.`);
        }
        const raw = await readRawBody(req, maxBodyBytes);
        const body = raw.trim().length > 0 ? parseJsonBody(raw) : {};
        const timeoutMs =
          typeof body.timeoutMs === 'number' && Number.isFinite(body.timeoutMs) && body.timeoutMs >= 0
            ? Math.floor(body.timeoutMs)
            : undefined;
        const result = await workers.drain(timeoutMs !== undefined ? { timeoutMs } : undefined);
        sendJson(res, 200, result);
        return;
      }

      case 'workers.run_pending': {
        const workers = kernel.getPort<WorkersPort>(WORKERS_PORT);
        if (!workers) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${WORKERS_PORT}" is not loaded.`);
        // Strictly scoped to the authenticated operator's tenant so one tenant never triggers timers
        // or leases jobs belonging to another tenant.
        await kernel.settleEvents();
        await kernel.drainEvents(principal.tenantId);
        const timers = kernel.getPort<TimersPort>(TIMERS_PORT);
        const fired = timers ? await timers.fireDue({ tenantId: principal.tenantId }) : undefined;
        if (fired && fired.leased > 0) {
          await kernel.settleEvents();
          await kernel.drainEvents(principal.tenantId);
        }
        const summary = await workers.runPending({ tenantId: principal.tenantId });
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
        let targetState:
          | { readonly state: unknown; readonly hash: string; readonly changed: boolean }
          | undefined;
        let targetStateUnavailable = false;
        if (approval.status === 'pending' && approval.targetStateHash !== undefined) {
          const tools = kernel.getPort<ToolsPort>(TOOLS_PORT);
          if (tools?.readTargetState) {
            try {
              const reading: TargetStateReading | undefined = await tools.readTargetState(
                ctx,
                approval.toolName,
                { ...approval.args }
              );
              if (reading) {
                targetState = {
                  state: reading.state,
                  hash: reading.hash,
                  changed: reading.hash !== approval.targetStateHash,
                };
              }
            } catch {
              targetStateUnavailable = true;
            }
          }
        }
        sendJson(res, 200, {
          approval,
          ...(targetState !== undefined ? { targetState } : {}),
          ...(targetStateUnavailable ? { targetStateUnavailable: true } : {}),
        });
        return;
      }

      case 'approvals.target_state': {
        const approvals = kernel.getPort<ApprovalsPort>(APPROVALS_PORT);
        if (!approvals) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${APPROVALS_PORT}" is not loaded.`);
        const tools = kernel.getPort<ToolsPort>(TOOLS_PORT);
        if (!tools?.readTargetState) {
          throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${TOOLS_PORT}" with readTargetState is not loaded.`);
        }
        const ctx = makeContext(principal, req);
        const approval = await approvals.getApproval(ctx, params.id!);
        if (!approval) throw new HttpError(404, 'APPROVAL_NOT_FOUND', `Approval "${params.id}" was not found.`);
        const reading = await tools.readTargetState(ctx, approval.toolName, { ...approval.args });
        sendJson(res, 200, {
          approvalId: approval.id,
          toolName: approval.toolName,
          expectedHash: approval.targetStateHash ?? null,
          targetState: reading
            ? {
                state: reading.state,
                hash: reading.hash,
                changed: approval.targetStateHash !== undefined ? reading.hash !== approval.targetStateHash : false,
              }
            : null,
        });
        return;
      }

      case 'approvals.decide': {
        const approvals = kernel.getPort<ApprovalsPort>(APPROVALS_PORT);
        if (!approvals) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${APPROVALS_PORT}" is not loaded.`);
        const body = parseJsonBody(await readRawBody(req, maxBodyBytes));
        const ctx = makeContext(principal, req);
        const shownHash = typeof body.currentTargetStateHash === 'string' ? body.currentTargetStateHash : undefined;
        const currentTargetStateHash =
          body.decision === 'approved' ? await liveTargetStateHash(ctx, params.id!, shownHash) : shownHash;
        const input: DecideApprovalInput = {
          decision: body.decision as 'approved' | 'rejected',
          ...(typeof body.reason === 'string' ? { reason: body.reason } : {}),
          ...(currentTargetStateHash !== undefined ? { currentTargetStateHash } : {}),
        };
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

      case 'operations.sweep_unknown': {
        const operations = kernel.getPort<OperationsPort>(OPERATIONS_PORT);
        if (!operations?.sweepUnknown) {
          throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${OPERATIONS_PORT}" with sweepUnknown is not loaded.`);
        }
        const raw = await readRawBody(req, maxBodyBytes);
        const body = raw.trim().length > 0 ? parseJsonBody(raw) : {};
        const limit = typeof body.limit === 'number' && Number.isInteger(body.limit) && body.limit > 0 ? body.limit : undefined;
        const ctx = makeContext(principal, req);
        const result = await operations.sweepUnknown(ctx, limit !== undefined ? { limit } : undefined);
        await kernel.settleEvents();
        sendJson(res, 200, result);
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
        sendJson(res, 200, { verification, auditChainVerified: verification.valid });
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

      case 'workers.queues': {
        // Per-role queues (plan Step 1.3): a task whose role no workspace serves waits on its queue
        // for good. The depths are the caller's tenant's only.
        const queue = kernel.getPort<QueueDriver>(QUEUE_PORT);
        if (!queue) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${QUEUE_PORT}" is not loaded.`);
        const asked = parsedUrl.searchParams.getAll('role');
        const bad = asked.find((role) => !WORKER_ROLE_RE.test(role));
        if (bad !== undefined) {
          throw new HttpError(400, 'INVALID_WORKER_ROLE', `Role ${JSON.stringify(bad)} must match ${WORKER_ROLE_RE.source}.`);
        }
        const queues = await readTaskQueueDepths(queue, principal.tenantId, [...(options.queueRoles ?? []), ...asked]);
        sendJson(res, 200, { tenantId: principal.tenantId, queues });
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
        const verifyAudit = parsedUrl.searchParams.get('verifyAudit') === 'true';
        const snapshot = await ui.getWorkspaceSnapshot(ctx, {
          ...(limit !== undefined ? { limit } : {}),
          ...(verifyAudit ? { verifyAudit: true } : {}),
        });
        if (parsedUrl.searchParams.get('format') === 'html') {
          const html = await ui.renderSnapshotHtml(ctx, snapshot);
          res.writeHead(200, {
            ...SECURITY_HEADERS,
            'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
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

      case 'workspace.task_tree': {
        const tasks = kernel.getPort<TasksPort>(TASKS_PORT);
        if (!tasks) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${TASKS_PORT}" is not loaded.`);
        const ui = kernel.getPort<WorkspaceUiPort>(WORKSPACE_UI_PORT);
        if (!ui || typeof ui.getTaskTree !== 'function') {
          throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${WORKSPACE_UI_PORT}" is not loaded.`);
        }
        const maxDepth = parseBoundedIntParam(parsedUrl.searchParams.get('maxDepth'), 'maxDepth', 0, 8);
        const maxNodes = parseBoundedIntParam(parsedUrl.searchParams.get('maxNodes'), 'maxNodes', 1, 1_000);

        const ctx = makeContext(principal, req);
        const rootTask = await tasks.getTask(ctx, params.id!);
        if (!rootTask) {
          throw new HttpError(404, 'TASK_NOT_FOUND', `Task "${params.id}" was not found.`);
        }
        const privileged = isPrivilegedPrincipal(principal);
        if (!privileged && rootTask.actorId !== principal.actorId) {
          throw new HttpError(403, 'FORBIDDEN', `Actor "${principal.actorId}" cannot inspect another actor's task tree.`);
        }

        const tree = await ui.getTaskTree(ctx, params.id!, {
          ...(maxDepth !== undefined ? { maxDepth } : {}),
          ...(maxNodes !== undefined ? { maxNodes } : {}),
          detail: privileged ? 'full' : 'status',
        });
        if (!tree) {
          throw new HttpError(404, 'TASK_NOT_FOUND', `Task "${params.id}" was not found.`);
        }

        if (privileged) {
          sendJson(res, 200, tree);
          return;
        }

        const keptIds = new Set<string>();
        const visibleNodes: WorkspaceTaskTreeNode[] = [];
        for (const node of tree.nodes) {
          if (node.depth === 0) {
            keptIds.add(node.taskId);
            visibleNodes.push(node);
            continue;
          }
          if (node.parentTaskId !== undefined && !keptIds.has(node.parentTaskId)) {
            continue;
          }
          if (node.actorId !== principal.actorId) {
            continue;
          }
          keptIds.add(node.taskId);
          visibleNodes.push(node);
        }
        sendJson(res, 200, {
          rootTaskId: tree.rootTaskId,
          nodes: visibleNodes,
          truncated: tree.truncated,
        });
        return;
      }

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

      // artifacts@1
      case 'artifacts.list': {
        const artifacts = kernel.getPort<ArtifactsPort>(ARTIFACTS_PORT);
        if (!artifacts) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${ARTIFACTS_PORT}" is not loaded.`);
        const taskId = parsedUrl.searchParams.get('taskId')?.trim() || undefined;
        const goalId = parsedUrl.searchParams.get('goalId')?.trim() || undefined;
        const key = parsedUrl.searchParams.get('key')?.trim() || undefined;
        if (!taskId && !goalId && !key) {
          throw new HttpError(400, 'INVALID_URL', 'GET /artifacts requires at least one of taskId, goalId, or key.');
        }
        const kindRaw = parsedUrl.searchParams.get('kind');
        if (kindRaw !== null && !VALID_ARTIFACT_KINDS.has(kindRaw as ArtifactKind)) {
          throw new HttpError(400, 'INVALID_URL', `Invalid artifact kind "${kindRaw}".`);
        }
        const limit = parseBoundedIntParam(parsedUrl.searchParams.get('limit'), 'limit', 1, 200) ?? 50;
        const afterId = parsedUrl.searchParams.get('afterId')?.trim() || undefined;
        const list = await artifacts.listArtifacts(makeContext(principal, req), {
          ...(taskId !== undefined ? { taskId } : {}),
          ...(goalId !== undefined ? { goalId } : {}),
          ...(key !== undefined ? { key } : {}),
          ...(kindRaw !== null ? { kind: kindRaw as ArtifactKind } : {}),
          limit,
          ...(afterId !== undefined ? { afterId } : {}),
        });
        sendJson(res, 200, { artifacts: list });
        return;
      }

      case 'artifacts.get': {
        const artifacts = kernel.getPort<ArtifactsPort>(ARTIFACTS_PORT);
        if (!artifacts) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${ARTIFACTS_PORT}" is not loaded.`);
        const artifact = await artifacts.getArtifact(makeContext(principal, req), params.id!);
        if (!artifact) {
          throw new HttpError(404, 'ARTIFACT_NOT_FOUND', `Artifact "${params.id}" was not found.`);
        }
        sendJson(res, 200, { artifact });
        return;
      }

      case 'artifacts.content': {
        const artifacts = kernel.getPort<ArtifactsPort>(ARTIFACTS_PORT);
        if (!artifacts) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${ARTIFACTS_PORT}" is not loaded.`);
        const ctx = makeContext(principal, req);
        const artifact = await artifacts.getArtifact(ctx, params.id!);
        if (!artifact) {
          throw new HttpError(404, 'ARTIFACT_NOT_FOUND', `Artifact "${params.id}" was not found.`);
        }
        if (artifact.sizeBytes > maxArtifactResponseBytes) {
          throw new HttpError(
            413,
            'ARTIFACT_TOO_LARGE',
            `Artifact "${params.id}" (${artifact.sizeBytes} bytes) exceeds limit of ${maxArtifactResponseBytes} bytes.`
          );
        }
        const { kind, responseContentType } = classifyArtifactContentType(artifact.contentType);
        const secrets = kernel.getPort<SecretsPort>(SECRETS_PORT);
        const secretsUnavailable = () =>
          new HttpError(503, 'PORT_UNAVAILABLE', `Port "${SECRETS_PORT}" is not loaded.`);
        if (kind !== 'other' && !secrets) throw secretsUnavailable();

        const loaded = await artifacts.getArtifactContent(ctx, params.id!);
        if (!loaded) {
          throw new HttpError(404, 'ARTIFACT_NOT_FOUND', `Artifact "${params.id}" content was not found.`);
        }
        if (loaded.content.byteLength > maxArtifactResponseBytes) {
          throw new HttpError(
            413,
            'ARTIFACT_TOO_LARGE',
            `Artifact "${params.id}" exceeds limit of ${maxArtifactResponseBytes} bytes.`
          );
        }
        // The stored type is the saver's choice (often the model's), so it cannot by itself exempt
        // content from redaction: content of any type that decodes as UTF-8 is text and is redacted.
        // Only bytes that are not UTF-8 go out as they are, since rewriting them would corrupt them.
        const rawText =
          kind !== 'other'
            ? (loaded.text ?? new TextDecoder().decode(loaded.content))
            : decodeUtf8Strict(loaded.content);
        if (rawText !== undefined) {
          if (!secrets) throw secretsUnavailable();
          await secrets.warmTenant?.(ctx);
          const redacted = secrets.redactText(ctx, rawText);
          sendBytes(res, 200, Buffer.from(redacted, 'utf8'), responseContentType, {
            'content-disposition': 'attachment',
          });
          return;
        }
        sendBytes(res, 200, loaded.content, responseContentType, {
          'content-disposition': 'attachment',
        });
        return;
      }

      // goals@1
      case 'goals.list': {
        const goals = kernel.getPort<GoalsPort>(GOALS_PORT);
        if (!goals) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${GOALS_PORT}" is not loaded.`);
        const statusRaw = parsedUrl.searchParams.get('status');
        if (statusRaw !== null && !VALID_GOAL_STATUSES.has(statusRaw as GoalStatus)) {
          throw new HttpError(400, 'INVALID_URL', `Invalid goal status "${statusRaw}".`);
        }
        const limit = parseBoundedIntParam(parsedUrl.searchParams.get('limit'), 'limit', 1, 500) ?? 100;
        const list = await goals.listGoals(makeContext(principal, req), {
          ...(statusRaw !== null ? { status: statusRaw as GoalStatus } : {}),
          limit,
        });
        sendJson(res, 200, { goals: list });
        return;
      }

      case 'goals.create': {
        const goals = kernel.getPort<GoalsPort>(GOALS_PORT);
        if (!goals) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${GOALS_PORT}" is not loaded.`);
        const body = parseJsonBody(await readRawBody(req, maxBodyBytes));
        if (typeof body.title !== 'string' || body.title.trim().length === 0) {
          throw new HttpError(400, 'INVALID_GOAL', 'Goal title must be a non-empty string.');
        }
        if (body.id !== undefined && (typeof body.id !== 'string' || body.id.trim().length === 0)) {
          throw new HttpError(400, 'INVALID_GOAL', 'Goal id must be a non-empty string when provided.');
        }
        if (body.description !== undefined && typeof body.description !== 'string') {
          throw new HttpError(400, 'INVALID_GOAL', 'Goal description must be a string when provided.');
        }
        if (body.kind !== undefined && body.kind !== 'finite' && body.kind !== 'continuous') {
          throw new HttpError(400, 'INVALID_GOAL', 'Goal kind must be "finite" or "continuous".');
        }
        if (body.scope !== undefined && (body.scope === null || typeof body.scope !== 'object' || Array.isArray(body.scope))) {
          throw new HttpError(400, 'INVALID_GOAL', 'Goal scope must be an object when provided.');
        }
        if (body.acceptanceCriteria !== undefined && !Array.isArray(body.acceptanceCriteria)) {
          throw new HttpError(400, 'INVALID_GOAL', 'Goal acceptanceCriteria must be an array when provided.');
        }
        if (body.requireEvidence !== undefined && typeof body.requireEvidence !== 'boolean') {
          throw new HttpError(400, 'INVALID_GOAL', 'Goal requireEvidence must be a boolean when provided.');
        }
        const ctx = makeContext(principal, req);
        const goal = await goals.createGoal(ctx, {
          ...(typeof body.id === 'string' ? { id: body.id.trim() } : {}),
          title: body.title.trim(),
          ...(typeof body.description === 'string' ? { description: body.description } : {}),
          ...(body.kind !== undefined ? { kind: body.kind as GoalKind } : {}),
          ...(body.scope !== undefined ? { scope: body.scope as Record<string, unknown> } : {}),
          ...(body.acceptanceCriteria !== undefined
            ? { acceptanceCriteria: body.acceptanceCriteria as readonly GoalCriterion[] }
            : {}),
          ...(typeof body.requireEvidence === 'boolean' ? { requireEvidence: body.requireEvidence } : {}),
        });
        await kernel.settleEvents();
        sendJson(res, 201, { goal });
        return;
      }

      case 'goals.get': {
        const goals = kernel.getPort<GoalsPort>(GOALS_PORT);
        if (!goals) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${GOALS_PORT}" is not loaded.`);
        const goal = await goals.getGoal(makeContext(principal, req), params.id!);
        if (!goal) {
          throw new HttpError(404, 'GOAL_NOT_FOUND', `Goal "${params.id}" was not found.`);
        }
        sendJson(res, 200, { goal });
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

      case 'proposals.route_defects': {
        const proposals = kernel.getPort<ProposalsPort>(PROPOSALS_PORT);
        if (!proposals?.routeDefectsToTargets) {
          throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${PROPOSALS_PORT}" does not route defects to targets.`);
        }
        const rawLimit = parsedUrl.searchParams.get('limit');
        const limit = rawLimit === null ? undefined : Number(rawLimit);
        if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) {
          throw new HttpError(400, 'INVALID_URL', 'Query parameter "limit" must be a positive integer.');
        }
        const routes = await proposals.routeDefectsToTargets(makeContext(principal, req), limit !== undefined ? { limit } : {});
        sendJson(res, 200, { routes });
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
        let trialLimits:
          | { readonly maxCostUsd: number; readonly maxTokens?: number; readonly maxSteps?: number }
          | undefined;
        if (body.trialLimits !== undefined) {
          if (body.trialLimits === null || typeof body.trialLimits !== 'object' || Array.isArray(body.trialLimits)) {
            throw new HttpError(400, 'INVALID_PROPOSAL', 'trialLimits must be an object.');
          }
          const tl = body.trialLimits as Record<string, unknown>;
          if (typeof tl.maxCostUsd !== 'number' || !Number.isFinite(tl.maxCostUsd) || tl.maxCostUsd <= 0) {
            throw new HttpError(400, 'INVALID_PROPOSAL', 'trialLimits.maxCostUsd must be a positive finite number.');
          }
          if (tl.maxTokens !== undefined && (typeof tl.maxTokens !== 'number' || !Number.isInteger(tl.maxTokens) || tl.maxTokens <= 0)) {
            throw new HttpError(400, 'INVALID_PROPOSAL', 'trialLimits.maxTokens must be a positive integer.');
          }
          if (tl.maxSteps !== undefined && (typeof tl.maxSteps !== 'number' || !Number.isInteger(tl.maxSteps) || tl.maxSteps <= 0)) {
            throw new HttpError(400, 'INVALID_PROPOSAL', 'trialLimits.maxSteps must be a positive integer.');
          }
          trialLimits = {
            maxCostUsd: tl.maxCostUsd,
            ...(typeof tl.maxTokens === 'number' ? { maxTokens: tl.maxTokens } : {}),
            ...(typeof tl.maxSteps === 'number' ? { maxSteps: tl.maxSteps } : {}),
          };
        }
        const trialDeadlineMs =
          typeof body.trialDeadlineMs === 'number' && Number.isFinite(body.trialDeadlineMs) && body.trialDeadlineMs > 0
            ? body.trialDeadlineMs
            : undefined;
        const targetKind =
          body.targetKind === 'agent_def' ||
          body.targetKind === 'skill' ||
          body.targetKind === 'rule_table' ||
          body.targetKind === 'model_route' ||
          body.targetKind === 'constraint_set'
            ? body.targetKind
            : undefined;
        if (body.targetKind !== undefined && targetKind === undefined) {
          throw new HttpError(
            400,
            'INVALID_PROPOSAL',
            'targetKind must be agent_def, skill, rule_table, model_route, or constraint_set.'
          );
        }
        const targetName =
          typeof body.targetName === 'string' && body.targetName.trim().length > 0
            ? body.targetName.trim()
            : undefined;
        const proposal = await proposals.draftProposal(makeContext(principal, req), {
          agentDefName: body.agentDefName.trim(),
          ...(targetKind !== undefined ? { targetKind } : {}),
          ...(targetName !== undefined ? { targetName } : {}),
          ...(maxRuns !== undefined ? { maxRuns } : {}),
          ...(trialLimits !== undefined ? { trialLimits } : {}),
          ...(trialDeadlineMs !== undefined ? { trialDeadlineMs } : {}),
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
          'evaluating',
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
        let target:
          | {
              readonly kind: 'agent_def' | 'skill' | 'rule_table' | 'model_route' | 'constraint_set';
              readonly id: string;
              readonly name?: string;
            }
          | undefined;
        if (body.target !== undefined) {
          if (body.target === null || typeof body.target !== 'object' || Array.isArray(body.target)) {
            throw new HttpError(400, 'INVALID_RELEASE', 'target must be an object.');
          }
          const t = body.target as Record<string, unknown>;
          if (
            t.kind !== 'agent_def' &&
            t.kind !== 'skill' &&
            t.kind !== 'rule_table' &&
            t.kind !== 'model_route' &&
            t.kind !== 'constraint_set'
          ) {
            throw new HttpError(
              400,
              'INVALID_RELEASE',
              'target.kind must be agent_def, skill, rule_table, model_route, or constraint_set.'
            );
          }
          if (typeof t.id !== 'string' || t.id.trim().length === 0) {
            throw new HttpError(400, 'INVALID_RELEASE', 'target.id must be a non-empty string.');
          }
          target = {
            kind: t.kind,
            id: t.id.trim(),
            ...(typeof t.name === 'string' && t.name.trim().length > 0 ? { name: t.name.trim() } : {}),
          };
        }
        const agentDefId =
          typeof body.agentDefId === 'string' && body.agentDefId.trim().length > 0
            ? body.agentDefId.trim()
            : undefined;
        if (target === undefined && agentDefId === undefined) {
          throw new HttpError(400, 'INVALID_RELEASE', 'agentDefId or target must be provided.');
        }
        const release = await releases.createCandidate(makeContext(principal, req), {
          ...(agentDefId !== undefined ? { agentDefId } : {}),
          ...(target !== undefined ? { target } : {}),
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
        let trialLimits:
          | { readonly maxCostUsd: number; readonly maxTokens?: number; readonly maxSteps?: number }
          | undefined;
        if (body.trialLimits !== undefined) {
          if (body.trialLimits === null || typeof body.trialLimits !== 'object' || Array.isArray(body.trialLimits)) {
            throw new HttpError(400, 'INVALID_RELEASE', 'trialLimits must be an object.');
          }
          const tl = body.trialLimits as Record<string, unknown>;
          if (typeof tl.maxCostUsd !== 'number' || !Number.isFinite(tl.maxCostUsd) || tl.maxCostUsd <= 0) {
            throw new HttpError(400, 'INVALID_RELEASE', 'trialLimits.maxCostUsd must be a positive finite number.');
          }
          if (tl.maxTokens !== undefined && (typeof tl.maxTokens !== 'number' || !Number.isInteger(tl.maxTokens) || tl.maxTokens <= 0)) {
            throw new HttpError(400, 'INVALID_RELEASE', 'trialLimits.maxTokens must be a positive integer.');
          }
          if (tl.maxSteps !== undefined && (typeof tl.maxSteps !== 'number' || !Number.isInteger(tl.maxSteps) || tl.maxSteps <= 0)) {
            throw new HttpError(400, 'INVALID_RELEASE', 'trialLimits.maxSteps must be a positive integer.');
          }
          trialLimits = {
            maxCostUsd: tl.maxCostUsd,
            ...(typeof tl.maxTokens === 'number' ? { maxTokens: tl.maxTokens } : {}),
            ...(typeof tl.maxSteps === 'number' ? { maxSteps: tl.maxSteps } : {}),
          };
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
          ...(trialLimits !== undefined ? { trialLimits } : {}),
          ...(typeof body.pairWith === 'string' && body.pairWith.trim().length > 0
            ? { pairWith: body.pairWith.trim() }
            : {}),
          ...(typeof body.deadlineMs === 'number' && Number.isFinite(body.deadlineMs) && body.deadlineMs > 0
            ? { deadlineMs: body.deadlineMs }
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

      case 'releases.canary.start': {
        const releases = kernel.getPort<ReleasesPort>(RELEASES_PORT);
        if (!releases?.startCanary) {
          throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${RELEASES_PORT}" with startCanary is not loaded.`);
        }
        const raw = await readRawBody(req, maxBodyBytes);
        const body = raw.trim().length > 0 ? parseJsonBody(raw) : {};
        const input: StartCanaryInput = {
          releaseId: params.id!,
          ...(typeof body.evalRunId === 'string' ? { evalRunId: body.evalRunId } : {}),
          ...(body.criteria !== null && typeof body.criteria === 'object' ? { criteria: body.criteria as ReleaseGateCriteria } : {}),
          ...(body.allowCostIncrease === true ? { allowCostIncrease: true } : {}),
          ...(body.policy !== null && typeof body.policy === 'object' ? { policy: body.policy as Partial<CanaryPolicy> } : {}),
        };
        const release = await releases.startCanary(makeContext(principal, req), input);
        await kernel.settleEvents();
        sendJson(res, 200, { release });
        return;
      }

      case 'releases.canary.get': {
        const releases = kernel.getPort<ReleasesPort>(RELEASES_PORT);
        if (!releases) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${RELEASES_PORT}" is not loaded.`);
        const [release] = await releases.listReleases(makeContext(principal, req), { name: params.name!, state: 'canary' });
        if (!release) throw new HttpError(404, 'RELEASE_NOT_FOUND', `Release name "${params.name}" has no release in canary.`);
        sendJson(res, 200, { release });
        return;
      }

      case 'releases.canary.abort': {
        const releases = kernel.getPort<ReleasesPort>(RELEASES_PORT);
        if (!releases?.abortCanary) {
          throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${RELEASES_PORT}" with abortCanary is not loaded.`);
        }
        const body = parseJsonBody(await readRawBody(req, maxBodyBytes));
        if (typeof body.reason !== 'string' || body.reason.trim().length === 0) {
          throw new HttpError(400, 'INVALID_RELEASE', 'Canary abort reason must be a non-empty string.');
        }
        const release = await releases.abortCanary(makeContext(principal, req), { name: params.name!, reason: body.reason.trim() });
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

      case 'evals.suites.configure': {
        const evals = kernel.getPort<EvalsPort>(EVALS_PORT);
        if (!evals?.configureSuite) {
          throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${EVALS_PORT}" does not support configureSuite.`);
        }
        const suiteName = params.suite!;
        if (!EVAL_SUITE_NAME_RE.test(suiteName)) {
          throw new HttpError(
            400,
            'INVALID_EVAL_SUITE',
            `Suite name "${suiteName}" must be 1-64 letters, digits, ".", "_" or "-".`
          );
        }
        const body = parseJsonBody(await readRawBody(req, maxBodyBytes));
        if (body.kind !== undefined && body.kind !== 'replay' && body.kind !== 'trial') {
          throw new HttpError(400, 'INVALID_EVAL_SUITE', 'Suite kind must be "replay" or "trial".');
        }
        if (body.heldOut !== undefined && typeof body.heldOut !== 'boolean') {
          throw new HttpError(400, 'INVALID_EVAL_SUITE', 'Suite heldOut must be a boolean.');
        }
        if (body.locked !== undefined && typeof body.locked !== 'boolean') {
          throw new HttpError(400, 'INVALID_EVAL_SUITE', 'Suite locked must be a boolean.');
        }
        if (body.description !== undefined && typeof body.description !== 'string') {
          throw new HttpError(400, 'INVALID_EVAL_SUITE', 'Suite description must be a string.');
        }
        const suite = await evals.configureSuite(makeContext(principal, req), suiteName, {
          ...(body.kind !== undefined ? { kind: body.kind } : {}),
          ...(typeof body.heldOut === 'boolean' ? { heldOut: body.heldOut } : {}),
          ...(typeof body.locked === 'boolean' ? { locked: body.locked } : {}),
          ...(typeof body.description === 'string' ? { description: body.description } : {}),
        });
        await kernel.settleEvents();
        sendJson(res, 200, { suite });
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

      case 'evals.trial_cases.list': {
        const evals = kernel.getPort<EvalsPort>(EVALS_PORT);
        if (!evals?.listTrialCases) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${EVALS_PORT}" does not support trial suites.`);
        const cases = await evals.listTrialCases(makeContext(principal, req), params.suite!);
        sendJson(res, 200, { cases });
        return;
      }

      case 'evals.trial_cases.create': {
        const evals = kernel.getPort<EvalsPort>(EVALS_PORT);
        if (!evals?.createTrialCase) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${EVALS_PORT}" does not support trial suites.`);
        const body = parseJsonBody(await readRawBody(req, maxBodyBytes));
        if (typeof body.name !== 'string' || body.name.trim().length === 0) {
          throw new HttpError(400, 'INVALID_EVAL_TRIAL', 'Trial case name must be a non-empty string.');
        }
        const rawInput = body.input as Record<string, unknown> | undefined;
        if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput) || typeof rawInput.prompt !== 'string') {
          throw new HttpError(400, 'INVALID_EVAL_TRIAL', 'Trial case input.prompt must be a string.');
        }
        const rawCheck = body.check as Record<string, unknown> | undefined;
        if (!rawCheck || typeof rawCheck !== 'object' || Array.isArray(rawCheck)) {
          throw new HttpError(400, 'INVALID_EVAL_TRIAL', 'Trial case check must be an object.');
        }
        const trialCase = await evals.createTrialCase(
          makeContext(principal, req),
          params.suite!,
          {
            name: body.name,
            input: rawInput as unknown as CreateTrialCaseInput['input'],
            check: rawCheck as unknown as CreateTrialCaseInput['check'],
            ...(typeof body.sourceRunId === 'string' && body.sourceRunId.trim().length > 0
              ? { sourceRunId: body.sourceRunId.trim() }
              : {}),
          }
        );
        await kernel.settleEvents();
        sendJson(res, 201, { trialCase });
        return;
      }

      case 'evals.trial_runs.start': {
        const evals = kernel.getPort<EvalsPort>(EVALS_PORT);
        if (!evals?.startTrialRun) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${EVALS_PORT}" does not support trial runs.`);
        const body = parseJsonBody(await readRawBody(req, maxBodyBytes));
        const rawLimits = body.limits as Record<string, unknown> | undefined;
        if (!rawLimits || typeof rawLimits !== 'object' || Array.isArray(rawLimits) || typeof rawLimits.maxCostUsd !== 'number') {
          throw new HttpError(400, 'EVAL_TRIAL_BUDGET_REQUIRED', 'startTrialRun requires limits.maxCostUsd.');
        }
        const target = parseOptionalTargetRef(body.target, 'INVALID_EVAL_TRIAL', 'target');
        const pairWithTarget = parseOptionalTargetRef(body.pairWithTarget, 'INVALID_EVAL_TRIAL', 'pairWithTarget');
        const options: StartTrialRunOptions = {
          limits: {
            maxCostUsd: rawLimits.maxCostUsd,
            ...(typeof rawLimits.maxTokens === 'number' ? { maxTokens: rawLimits.maxTokens } : {}),
            ...(typeof rawLimits.maxSteps === 'number' ? { maxSteps: rawLimits.maxSteps } : {}),
          },
          ...(typeof body.repeats === 'number' ? { repeats: body.repeats } : {}),
          ...(typeof body.agentDefId === 'string' ? { agentDefId: body.agentDefId } : {}),
          ...(target !== undefined ? { target } : {}),
          ...(typeof body.pairWith === 'string' ? { pairWith: body.pairWith } : {}),
          ...(pairWithTarget !== undefined ? { pairWithTarget } : {}),
          ...(typeof body.deadlineMs === 'number' ? { deadlineMs: body.deadlineMs } : {}),
          ...(typeof body.costIncreaseThresholdRatio === 'number'
            ? { costIncreaseThresholdRatio: body.costIncreaseThresholdRatio }
            : {}),
          ...(typeof body.maxJudgeCostUsd === 'number' ? { maxJudgeCostUsd: body.maxJudgeCostUsd } : {}),
        };
        const report = await evals.startTrialRun(makeContext(principal, req), params.suite!, options);
        await kernel.settleEvents();
        sendJson(res, 202, { report });
        return;
      }

      case 'evals.trial_runs.cancel': {
        const evals = kernel.getPort<EvalsPort>(EVALS_PORT);
        if (!evals?.cancelTrialRun) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${EVALS_PORT}" does not support trial runs.`);
        const report = await evals.cancelTrialRun(makeContext(principal, req), params.id!);
        await kernel.settleEvents();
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
        const includeTrials = parsedUrl.searchParams.get('includeTrials') === 'true';
        const runs = await diagnostics.listRuns(makeContext(principal, req), {
          ...(status ? { status } : {}),
          ...(category && RUN_CATEGORIES.includes(category as RunCategory)
            ? { category: category as RunCategory }
            : {}),
          ...(feedback === 'up' || feedback === 'down' ? { feedback } : {}),
          ...(limitRaw && /^\d+$/.test(limitRaw) ? { limit: Number(limitRaw) } : {}),
          includeShadow,
          ...(includeTrials ? { includeTrials: true } : {}),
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
        const includeTrials = parsedUrl.searchParams.get('includeTrials') === 'true';
        const releaseId = parsedUrl.searchParams.get('releaseId')?.trim() || undefined;
        const report = await diagnostics.report(makeContext(principal, req), by as ReportGrouping, {
          includeShadow,
          ...(includeTrials ? { includeTrials: true } : {}),
          ...(releaseId !== undefined ? { releaseId } : {}),
        });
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
        const privileged = isPrivilegedPrincipal(principal);
        if (!privileged) {
          // Clients cannot inject self-learning proposal corrections or spoof feedback source.
          if (typeof body.correction === 'string' && body.correction.trim().length > 0) {
            throw new HttpError(
              403,
              'FORBIDDEN',
              'Only operators or approvers may submit proposal-eligible correction text.'
            );
          }
          if (body.source !== undefined && body.source !== 'person') {
            throw new HttpError(403, 'FORBIDDEN', 'Only operators or approvers may specify a custom feedback source.');
          }
        }
        const source = typeof body.source === 'string' ? body.source : 'person';
        if (!FEEDBACK_SOURCES.includes(source as FeedbackSource)) {
          throw new HttpError(400, 'INVALID_FEEDBACK', `Invalid feedback source "${source}".`);
        }
        const ctx = makeContext(principal, req);
        if (!privileged) {
          // Clients may only rate runs belonging to their own tasks (prevents cross-actor rating & poisoning).
          const tasks = kernel.getPort<TasksPort>(TASKS_PORT);
          if (!tasks) {
            throw new HttpError(403, 'FORBIDDEN', 'Cannot verify task ownership for client feedback.');
          }
          let ownerTaskId = typeof body.taskId === 'string' ? body.taskId : undefined;
          if (typeof body.runId === 'string') {
            const run = await tasks.getRun(ctx, body.runId);
            if (!run) throw new HttpError(404, 'RUN_NOT_FOUND', `Run "${body.runId}" was not found.`);
            ownerTaskId = run.taskId;
          }
          const ownerTask = ownerTaskId ? await tasks.getTask(ctx, ownerTaskId) : undefined;
          if (!ownerTask) {
            throw new HttpError(404, 'TASK_NOT_FOUND', `Task "${ownerTaskId ?? ''}" was not found.`);
          }
          if (ownerTask.actorId !== principal.actorId) {
            throw new HttpError(403, 'FORBIDDEN', `Actor "${principal.actorId}" cannot submit feedback on another actor's run.`);
          }
        }
        const labels = Array.isArray(body.labels)
          ? body.labels.filter((l): l is string => typeof l === 'string')
          : undefined;
        const record = await diagnostics.recordFeedback(ctx, {
          ...(typeof body.runId === 'string' ? { runId: body.runId } : {}),
          ...(typeof body.taskId === 'string' ? { taskId: body.taskId } : {}),
          rating: body.rating,
          ...(typeof body.comment === 'string' ? { comment: body.comment } : {}),
          ...(privileged && typeof body.correction === 'string' ? { correction: body.correction } : {}),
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

      case 'diagnostics.defect_definitions.list': {
        const diagnostics = kernel.getPort<DiagnosticsPort>(DIAGNOSTICS_PORT);
        if (!diagnostics?.listDefectDefinitions) {
          throw new HttpError(
            503,
            'PORT_UNAVAILABLE',
            `Port "${DIAGNOSTICS_PORT}" does not support defect definitions.`
          );
        }
        const definitions = await diagnostics.listDefectDefinitions(makeContext(principal, req));
        sendJson(res, 200, { definitions });
        return;
      }

      case 'diagnostics.defect_definitions.register': {
        const diagnostics = kernel.getPort<DiagnosticsPort>(DIAGNOSTICS_PORT);
        if (!diagnostics?.registerDefectDefinition) {
          throw new HttpError(
            503,
            'PORT_UNAVAILABLE',
            `Port "${DIAGNOSTICS_PORT}" does not support defect definitions.`
          );
        }
        const body = parseJsonBody(await readRawBody(req, maxBodyBytes));
        if (typeof body.id !== 'string' || body.id.trim().length === 0) {
          throw new HttpError(400, 'INVALID_DEFECT_DEFINITION', 'Defect definition id must be a non-empty string.');
        }
        if (typeof body.title !== 'string' || body.title.trim().length === 0) {
          throw new HttpError(400, 'INVALID_DEFECT_DEFINITION', 'Defect definition title must be a non-empty string.');
        }
        if (typeof body.severity !== 'string' || !DEFECT_SEVERITIES.includes(body.severity as DefectSeverity)) {
          throw new HttpError(
            400,
            'INVALID_DEFECT_DEFINITION',
            `Defect severity must be one of ${DEFECT_SEVERITIES.join(', ')}.`
          );
        }
        if (
          body.ownerLayer !== undefined &&
          (typeof body.ownerLayer !== 'string' || !DEFECT_OWNER_LAYERS.includes(body.ownerLayer as DefectOwnerLayer))
        ) {
          throw new HttpError(
            400,
            'INVALID_DEFECT_DEFINITION',
            `Defect ownerLayer must be one of ${DEFECT_OWNER_LAYERS.join(', ')}.`
          );
        }
        if (body.remediationTarget !== undefined && typeof body.remediationTarget !== 'string') {
          throw new HttpError(400, 'INVALID_DEFECT_DEFINITION', 'remediationTarget must be a string when provided.');
        }
        if (body.description !== undefined && typeof body.description !== 'string') {
          throw new HttpError(400, 'INVALID_DEFECT_DEFINITION', 'description must be a string when provided.');
        }
        const definition = await diagnostics.registerDefectDefinition(makeContext(principal, req), {
          id: body.id.trim(),
          title: body.title.trim(),
          severity: body.severity as DefectSeverity,
          ...(typeof body.ownerLayer === 'string' ? { ownerLayer: body.ownerLayer as DefectOwnerLayer } : {}),
          ...(typeof body.remediationTarget === 'string' ? { remediationTarget: body.remediationTarget } : {}),
          ...(typeof body.description === 'string' ? { description: body.description } : {}),
        });
        await kernel.settleEvents();
        sendJson(res, 201, { definition });
        return;
      }

      case 'diagnostics.defects.list': {
        const diagnostics = kernel.getPort<DiagnosticsPort>(DIAGNOSTICS_PORT);
        if (!diagnostics?.listRunDefects) {
          throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${DIAGNOSTICS_PORT}" does not support run defects.`);
        }
        const runId = parsedUrl.searchParams.get('runId')?.trim() || undefined;
        const defectId = parsedUrl.searchParams.get('defectId')?.trim() || undefined;
        const afterId = parsedUrl.searchParams.get('afterId')?.trim() || undefined;
        const limit = parseBoundedIntParam(parsedUrl.searchParams.get('limit'), 'limit', 1, 1000);
        const defects = await diagnostics.listRunDefects(makeContext(principal, req), {
          ...(runId !== undefined ? { runId } : {}),
          ...(defectId !== undefined ? { defectId } : {}),
          ...(limit !== undefined ? { limit } : {}),
          ...(afterId !== undefined ? { afterId } : {}),
        });
        sendJson(res, 200, { defects });
        return;
      }

      case 'diagnostics.defects.tag': {
        const diagnostics = kernel.getPort<DiagnosticsPort>(DIAGNOSTICS_PORT);
        if (!diagnostics?.tagRunDefect) {
          throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${DIAGNOSTICS_PORT}" does not support run defects.`);
        }
        const body = parseJsonBody(await readRawBody(req, maxBodyBytes));
        if (typeof body.runId !== 'string' || body.runId.trim().length === 0) {
          throw new HttpError(400, 'INVALID_DEFECT', 'runId must be a non-empty string.');
        }
        if (typeof body.defectId !== 'string' || body.defectId.trim().length === 0) {
          throw new HttpError(400, 'INVALID_DEFECT', 'defectId must be a non-empty string.');
        }
        const source = body.source === undefined ? 'person' : body.source;
        if (typeof source !== 'string' || !RUN_DEFECT_SOURCES.includes(source as RunDefectSource)) {
          throw new HttpError(
            400,
            'INVALID_DEFECT',
            `Run defect source must be one of ${RUN_DEFECT_SOURCES.join(', ')}.`
          );
        }
        if (body.summary !== undefined && typeof body.summary !== 'string') {
          throw new HttpError(400, 'INVALID_DEFECT', 'summary must be a string when provided.');
        }
        if (body.evidenceArtifactId !== undefined && typeof body.evidenceArtifactId !== 'string') {
          throw new HttpError(400, 'INVALID_DEFECT', 'evidenceArtifactId must be a string when provided.');
        }
        if (body.dedupeKey !== undefined && typeof body.dedupeKey !== 'string') {
          throw new HttpError(400, 'INVALID_DEFECT', 'dedupeKey must be a string when provided.');
        }
        const ctx = makeContext(principal, req);
        const runId = body.runId.trim();
        const existingRun = await diagnostics.getRun(ctx, runId);
        if (!existingRun) {
          throw new HttpError(404, 'RUN_NOT_FOUND', `Run "${runId}" was not found.`);
        }
        const defect = await diagnostics.tagRunDefect(ctx, {
          runId,
          defectId: body.defectId.trim(),
          source: source as RunDefectSource,
          ...(typeof body.summary === 'string' ? { summary: body.summary } : {}),
          ...(typeof body.evidenceArtifactId === 'string' ? { evidenceArtifactId: body.evidenceArtifactId } : {}),
          ...(typeof body.dedupeKey === 'string' ? { dedupeKey: body.dedupeKey } : {}),
        });
        await kernel.settleEvents();
        sendJson(res, 201, { defect });
        return;
      }

      // blackboard@1
      case 'blackboard.leases.list': {
        const blackboard = kernel.getPort<BlackboardPort>(BLACKBOARD_PORT);
        if (!blackboard) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${BLACKBOARD_PORT}" is not loaded.`);
        const resourceScope = parsedUrl.searchParams.get('resourceScope')?.trim() || undefined;
        const holderTaskId = parsedUrl.searchParams.get('holderTaskId')?.trim() || undefined;
        const limit = parseBoundedIntParam(parsedUrl.searchParams.get('limit'), 'limit', 1, 1000);
        const leases = await blackboard.listLeases(makeContext(principal, req), {
          ...(resourceScope !== undefined ? { resourceScope } : {}),
          ...(holderTaskId !== undefined ? { holderTaskId } : {}),
          ...(limit !== undefined ? { limit } : {}),
        });
        sendJson(res, 200, { leases });
        return;
      }
      case 'blackboard.contracts.list': {
        const blackboard = kernel.getPort<BlackboardPort>(BLACKBOARD_PORT);
        if (!blackboard) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${BLACKBOARD_PORT}" is not loaded.`);
        const resourceScope = parsedUrl.searchParams.get('resourceScope')?.trim() || undefined;
        const contractKey = parsedUrl.searchParams.get('contractKey')?.trim() || undefined;
        const frozenOnly = parsedUrl.searchParams.get('frozenOnly') === 'true' ? true : undefined;
        const limit = parseBoundedIntParam(parsedUrl.searchParams.get('limit'), 'limit', 1, 1000);
        const contracts = await blackboard.listContracts(makeContext(principal, req), {
          ...(resourceScope !== undefined ? { resourceScope } : {}),
          ...(contractKey !== undefined ? { contractKey } : {}),
          ...(frozenOnly !== undefined ? { frozenOnly } : {}),
          ...(limit !== undefined ? { limit } : {}),
        });
        sendJson(res, 200, { contracts });
        return;
      }
      case 'blackboard.notes.list': {
        const blackboard = kernel.getPort<BlackboardPort>(BLACKBOARD_PORT);
        if (!blackboard) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${BLACKBOARD_PORT}" is not loaded.`);
        const resourceScope = parsedUrl.searchParams.get('resourceScope')?.trim() || undefined;
        const kindRaw = parsedUrl.searchParams.get('kind')?.trim();
        const kind =
          kindRaw === 'symbol_map' || kindRaw === 'constraint' || kindRaw === 'interface_spec' || kindRaw === 'discovery'
            ? kindRaw
            : undefined;
        const limit = parseBoundedIntParam(parsedUrl.searchParams.get('limit'), 'limit', 1, 1000);
        const notes = await blackboard.listNotes(makeContext(principal, req), {
          ...(resourceScope !== undefined ? { resourceScope } : {}),
          ...(kind !== undefined ? { kind } : {}),
          ...(limit !== undefined ? { limit } : {}),
        });
        sendJson(res, 200, { notes });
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

      case 'budget.scope.get': {
        const budget = kernel.getPort<BudgetPort>(BUDGET_PORT);
        if (!budget) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${BUDGET_PORT}" is not loaded.`);
        const ledger = await budget.getScopeBudget(makeContext(principal, req), params.scopeId!);
        if (!ledger) {
          throw new HttpError(
            404,
            'BUDGET_SCOPE_NOT_FOUND',
            `Budget scope "${params.scopeId}" was not found.`
          );
        }
        sendJson(res, 200, { ledger });
        return;
      }

      case 'budget.scope.set': {
        const budget = kernel.getPort<BudgetPort>(BUDGET_PORT);
        if (!budget) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${BUDGET_PORT}" is not loaded.`);
        const body = parseJsonBody(await readRawBody(req, maxBodyBytes));
        const source =
          body.limits !== undefined && body.limits !== null && typeof body.limits === 'object' && !Array.isArray(body.limits)
            ? (body.limits as Record<string, unknown>)
            : body;
        // setScopeBudget replaces every limit, so an empty or misspelled body would leave the scope
        // unlimited: refuse unknown keys and require at least one limit.
        const knownLimitKeys = new Set(['maxSteps', 'maxActions', 'maxTokens', 'maxCostUsd', 'maxDurationMs']);
        const unknownKeys = Object.keys(source).filter((k) => !knownLimitKeys.has(k) && !(source === body && k === 'limits'));
        if (unknownKeys.length > 0) {
          throw new HttpError(400, 'INVALID_BUDGET', `Unknown budget field(s): ${unknownKeys.join(', ')}.`);
        }
        const limits: BudgetLimits = {};
        for (const key of ['maxSteps', 'maxActions', 'maxTokens'] as const) {
          if (source[key] !== undefined) {
            if (typeof source[key] !== 'number' || !Number.isInteger(source[key]) || (source[key] as number) < 0) {
              throw new HttpError(400, 'INVALID_BUDGET', `Budget "${key}" must be a non-negative integer.`);
            }
            limits[key] = source[key] as number;
          }
        }
        if (source.maxDurationMs !== undefined) {
          if (typeof source.maxDurationMs !== 'number' || !Number.isInteger(source.maxDurationMs) || source.maxDurationMs < 1) {
            throw new HttpError(400, 'INVALID_BUDGET', 'Budget "maxDurationMs" must be a positive integer.');
          }
          limits.maxDurationMs = source.maxDurationMs;
        }
        if (source.maxCostUsd !== undefined) {
          if (typeof source.maxCostUsd !== 'number' || !Number.isFinite(source.maxCostUsd) || source.maxCostUsd < 0) {
            throw new HttpError(400, 'INVALID_BUDGET', 'Budget "maxCostUsd" must be a non-negative finite number.');
          }
          limits.maxCostUsd = source.maxCostUsd;
        }
        if (Object.keys(limits).length === 0) {
          throw new HttpError(
            400,
            'INVALID_BUDGET',
            'A scope budget needs at least one of maxSteps, maxActions, maxTokens, maxCostUsd or maxDurationMs.'
          );
        }
        const ledger = await budget.setScopeBudget(makeContext(principal, req), params.scopeId!, limits);
        await kernel.settleEvents();
        sendJson(res, 200, { ledger });
        return;
      }

      case 'budget.attempts.reserve': {
        const budget = kernel.getPort<BudgetPort>(BUDGET_PORT);
        if (!budget?.reserveAttempt) {
          throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${BUDGET_PORT}" does not support reserveAttempt.`);
        }
        const body = parseJsonBody(await readRawBody(req, maxBodyBytes));
        if (typeof body.scopeId !== 'string' || body.scopeId.trim().length === 0) {
          throw new HttpError(400, 'INVALID_BUDGET', 'Field "scopeId" must be a non-empty string.');
        }
        if (typeof body.attemptId !== 'string' || body.attemptId.trim().length === 0) {
          throw new HttpError(400, 'INVALID_BUDGET', 'Field "attemptId" must be a non-empty string.');
        }
        if (typeof body.maxTokens !== 'number' || !Number.isInteger(body.maxTokens) || body.maxTokens < 1) {
          throw new HttpError(400, 'INVALID_BUDGET', 'Field "maxTokens" must be a positive integer.');
        }
        if (body.maxCostUsd !== undefined && (typeof body.maxCostUsd !== 'number' || !Number.isFinite(body.maxCostUsd) || body.maxCostUsd < 0)) {
          throw new HttpError(400, 'INVALID_BUDGET', 'Field "maxCostUsd" must be a non-negative finite number.');
        }
        if (body.claimEpoch !== undefined && (typeof body.claimEpoch !== 'number' || !Number.isInteger(body.claimEpoch) || body.claimEpoch < 0)) {
          throw new HttpError(400, 'INVALID_BUDGET', 'Field "claimEpoch" must be a non-negative integer.');
        }
        if (body.claimEpoch !== undefined && (typeof body.runId !== 'string' || body.runId.trim().length === 0)) {
          throw new HttpError(400, 'INVALID_BUDGET', 'Field "runId" is required when "claimEpoch" is provided.');
        }
        if (body.ttlMs !== undefined && (typeof body.ttlMs !== 'number' || !Number.isInteger(body.ttlMs) || body.ttlMs < 1)) {
          throw new HttpError(400, 'INVALID_BUDGET', 'Field "ttlMs" must be a positive integer.');
        }
        const input: ReserveAttemptInput = {
          scopeId: body.scopeId.trim(),
          attemptId: body.attemptId.trim(),
          ...(typeof body.runId === 'string' && body.runId.trim().length > 0 ? { runId: body.runId.trim() } : {}),
          ...(typeof body.claimEpoch === 'number' ? { claimEpoch: body.claimEpoch } : {}),
          maxTokens: body.maxTokens,
          ...(typeof body.maxCostUsd === 'number' ? { maxCostUsd: body.maxCostUsd } : {}),
          ...(typeof body.modelId === 'string' && body.modelId.trim().length > 0 ? { modelId: body.modelId.trim() } : {}),
          ...(typeof body.ttlMs === 'number' ? { ttlMs: body.ttlMs } : {}),
        };
        const result = await budget.reserveAttempt(makeContext(principal, req), input);
        await kernel.settleEvents();
        if (result.ok) {
          sendJson(res, 200, result);
        } else {
          const refusal = reserveRefusal(result.code, result.reason);
          sendJson(res, refusal.status, { ...result, error: refusal.code, message: refusal.message });
        }
        return;
      }

      case 'budget.attempts.settle': {
        const budget = kernel.getPort<BudgetPort>(BUDGET_PORT);
        if (!budget?.settleAttempt) {
          throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${BUDGET_PORT}" does not support settleAttempt.`);
        }
        const body = parseJsonBody(await readRawBody(req, maxBodyBytes));
        if (typeof body.scopeId !== 'string' || body.scopeId.trim().length === 0) {
          throw new HttpError(400, 'INVALID_BUDGET', 'Field "scopeId" must be a non-empty string.');
        }
        const uSrc =
          body.usage !== undefined && body.usage !== null && typeof body.usage === 'object' && !Array.isArray(body.usage)
            ? (body.usage as Record<string, unknown>)
            : body;
        if (
          typeof uSrc.inputTokens !== 'number' ||
          !Number.isFinite(uSrc.inputTokens) ||
          uSrc.inputTokens < 0 ||
          typeof uSrc.outputTokens !== 'number' ||
          !Number.isFinite(uSrc.outputTokens) ||
          uSrc.outputTokens < 0 ||
          typeof uSrc.costUsd !== 'number' ||
          !Number.isFinite(uSrc.costUsd) ||
          uSrc.costUsd < 0
        ) {
          throw new HttpError(
            400,
            'INVALID_BUDGET',
            'Fields "inputTokens", "outputTokens", and "costUsd" must be non-negative finite numbers.'
          );
        }
        const usage: ModelUsageRecord = {
          inputTokens: uSrc.inputTokens,
          outputTokens: uSrc.outputTokens,
          costUsd: uSrc.costUsd,
        };
        const ledger = await budget.settleAttempt(
          makeContext(principal, req),
          body.scopeId.trim(),
          params.attemptId!,
          usage
        );
        await kernel.settleEvents();
        sendJson(res, 200, { ledger: ledger ?? null });
        return;
      }

      case 'budget.attempts.uncertain': {
        const budget = kernel.getPort<BudgetPort>(BUDGET_PORT);
        if (!budget?.markAttemptUncertain) {
          throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${BUDGET_PORT}" does not support markAttemptUncertain.`);
        }
        const body = parseJsonBody(await readRawBody(req, maxBodyBytes));
        if (typeof body.scopeId !== 'string' || body.scopeId.trim().length === 0) {
          throw new HttpError(400, 'INVALID_BUDGET', 'Field "scopeId" must be a non-empty string.');
        }
        if (typeof body.reason !== 'string' || body.reason.trim().length === 0) {
          throw new HttpError(400, 'INVALID_BUDGET', 'Field "reason" must be a non-empty string.');
        }
        const scopeId = body.scopeId.trim();
        const held = await heldAttempt(budget, makeContext(principal, req), scopeId, params.attemptId!);
        if (!held) {
          throw new HttpError(404, 'ATTEMPT_NOT_FOUND', `Attempt "${params.attemptId}" holds no reservation on scope "${scopeId}".`);
        }
        await budget.markAttemptUncertain(
          makeContext(principal, req),
          scopeId,
          params.attemptId!,
          body.reason.trim()
        );
        await kernel.settleEvents();
        sendJson(res, 200, { scopeId, attemptId: params.attemptId!, state: 'uncertain' });
        return;
      }

      case 'budget.attempts.release': {
        const budget = kernel.getPort<BudgetPort>(BUDGET_PORT);
        if (!budget?.releaseAttempt) {
          throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${BUDGET_PORT}" does not support releaseAttempt.`);
        }
        const body = parseJsonBody(await readRawBody(req, maxBodyBytes));
        if (typeof body.scopeId !== 'string' || body.scopeId.trim().length === 0) {
          throw new HttpError(400, 'INVALID_BUDGET', 'Field "scopeId" must be a non-empty string.');
        }
        const scopeId = body.scopeId.trim();
        // Idempotent for a relay that retries: an attempt holding nothing (already settled or released)
        // answers released: false; only an unknown scope is a 404.
        const held = await heldAttempt(budget, makeContext(principal, req), scopeId, params.attemptId!);
        if (held) await budget.releaseAttempt(makeContext(principal, req), scopeId, params.attemptId!);
        await kernel.settleEvents();
        sendJson(res, 200, { scopeId, attemptId: params.attemptId!, released: held });
        return;
      }

      // grants@1
      case 'grants.list': {
        const grants = kernel.getPort<GrantsPort>(GRANTS_PORT);
        if (!grants) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${GRANTS_PORT}" is not loaded.`);
        const goalId = parsedUrl.searchParams.get('goalId')?.trim() || undefined;
        const statusRaw = parsedUrl.searchParams.get('status');
        if (statusRaw !== null && statusRaw !== 'active' && statusRaw !== 'revoked') {
          throw new HttpError(400, 'INVALID_URL', `Invalid grant status "${statusRaw}".`);
        }
        const includeSeals = parsedUrl.searchParams.get('includeSeals') === 'true';
        const ctx = makeContext(principal, req);
        const list = await grants.listGrants(ctx, {
          ...(goalId !== undefined ? { goalId } : {}),
          ...(statusRaw !== null ? { status: statusRaw as GrantStatus } : {}),
        });
        const standingSeals = includeSeals && grants.listStandingSeals ? await grants.listStandingSeals(ctx) : undefined;
        sendJson(res, 200, {
          grants: list,
          ...(standingSeals !== undefined ? { standingSeals } : {}),
        });
        return;
      }

      case 'grants.issue': {
        const grants = kernel.getPort<GrantsPort>(GRANTS_PORT);
        if (!grants) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${GRANTS_PORT}" is not loaded.`);
        const body = parseJsonBody(await readRawBody(req, maxBodyBytes));
        if (
          !Array.isArray(body.tools) ||
          body.tools.length === 0 ||
          body.tools.some((t) => typeof t !== 'string' || t.trim().length === 0)
        ) {
          throw new HttpError(400, 'INVALID_GRANT', 'Field "tools" must be a non-empty array of strings.');
        }
        let effects: ActionEffectKind[] | undefined;
        if (body.effects !== undefined) {
          if (
            !Array.isArray(body.effects) ||
            body.effects.length === 0 ||
            body.effects.some((e) => typeof e !== 'string' || !VALID_ACTION_EFFECTS.has(e as ActionEffectKind))
          ) {
            throw new HttpError(400, 'INVALID_GRANT', 'Field "effects" must be a non-empty array of valid action effects.');
          }
          effects = [...new Set(body.effects as ActionEffectKind[])];
        }
        for (const intKey of ['goalRevision', 'maxUses'] as const) {
          if (body[intKey] !== undefined && (typeof body[intKey] !== 'number' || !Number.isInteger(body[intKey]) || (body[intKey] as number) < 1)) {
            throw new HttpError(400, 'INVALID_GRANT', `Field "${intKey}" must be a positive integer.`);
          }
        }
        if (body.expiresAtMs !== undefined && (typeof body.expiresAtMs !== 'number' || !Number.isFinite(body.expiresAtMs))) {
          throw new HttpError(400, 'INVALID_GRANT', 'Field "expiresAtMs" must be a finite number.');
        }
        const grant = await grants.issueGrant(makeContext(principal, req), {
          ...(typeof body.id === 'string' && body.id.trim().length > 0 ? { id: body.id.trim() } : {}),
          ...(typeof body.policyVersion === 'string' && body.policyVersion.trim().length > 0
            ? { policyVersion: body.policyVersion.trim() }
            : {}),
          ...(typeof body.actorId === 'string' && body.actorId.trim().length > 0 ? { actorId: body.actorId.trim() } : {}),
          ...(typeof body.goalId === 'string' && body.goalId.trim().length > 0 ? { goalId: body.goalId.trim() } : {}),
          ...(typeof body.goalRevision === 'number' ? { goalRevision: body.goalRevision } : {}),
          ...(typeof body.paramsHash === 'string' && body.paramsHash.trim().length > 0
            ? { paramsHash: body.paramsHash.trim() }
            : {}),
          ...(typeof body.opKey === 'string' && body.opKey.trim().length > 0 ? { opKey: body.opKey.trim() } : {}),
          ...(typeof body.taskId === 'string' && body.taskId.trim().length > 0 ? { taskId: body.taskId.trim() } : {}),
          tools: (body.tools as string[]).map((t) => t.trim()),
          ...(effects !== undefined ? { effects } : {}),
          ...(typeof body.maxUses === 'number' ? { maxUses: body.maxUses } : {}),
          ...(typeof body.expiresAtMs === 'number' ? { expiresAtMs: body.expiresAtMs } : {}),
        });
        await kernel.settleEvents();
        sendJson(res, 201, { grant });
        return;
      }

      case 'grants.revoke': {
        const grants = kernel.getPort<GrantsPort>(GRANTS_PORT);
        if (!grants) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${GRANTS_PORT}" is not loaded.`);
        const body = parseJsonBody(await readRawBody(req, maxBodyBytes));
        const ctx = makeContext(principal, req);
        const existing = await grants.getGrant(ctx, params.id!);
        if (!existing) {
          throw new HttpError(404, 'GRANT_NOT_FOUND', `Grant "${params.id}" was not found.`);
        }
        const reason = typeof body.reason === 'string' && body.reason.trim().length > 0 ? body.reason.trim() : undefined;
        const grant = await grants.revokeGrant(ctx, params.id!, reason);
        await kernel.settleEvents();
        sendJson(res, 200, { grant });
        return;
      }

      case 'grants.standing_seals.issue': {
        const grants = kernel.getPort<GrantsPort>(GRANTS_PORT);
        if (!grants) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${GRANTS_PORT}" is not loaded.`);
        const body = parseJsonBody(await readRawBody(req, maxBodyBytes));
        if (typeof body.workKind !== 'string' || body.workKind.trim().length === 0) {
          throw new HttpError(400, 'INVALID_STANDING_SEAL', 'Field "workKind" must be a non-empty string.');
        }
        if (
          !Array.isArray(body.tools) ||
          body.tools.length === 0 ||
          body.tools.some((t) => typeof t !== 'string' || t.trim().length === 0)
        ) {
          throw new HttpError(400, 'INVALID_STANDING_SEAL', 'Field "tools" must be a non-empty array of strings.');
        }
        let effects: ActionEffectKind[] | undefined;
        if (body.effects !== undefined) {
          if (
            !Array.isArray(body.effects) ||
            body.effects.length === 0 ||
            body.effects.some((e) => typeof e !== 'string' || !VALID_ACTION_EFFECTS.has(e as ActionEffectKind))
          ) {
            throw new HttpError(
              400,
              'INVALID_STANDING_SEAL',
              'Field "effects" must be a non-empty array of valid action effects.'
            );
          }
          effects = [...new Set(body.effects as ActionEffectKind[])];
        }
        const standingSeal = await grants.issueStandingSeal(makeContext(principal, req), {
          ...(typeof body.id === 'string' && body.id.trim().length > 0 ? { id: body.id.trim() } : {}),
          workKind: body.workKind.trim(),
          ...(typeof body.policyVersion === 'string' && body.policyVersion.trim().length > 0
            ? { policyVersion: body.policyVersion.trim() }
            : {}),
          tools: (body.tools as string[]).map((t) => t.trim()),
          ...(effects !== undefined ? { effects } : {}),
        });
        await kernel.settleEvents();
        sendJson(res, 201, { standingSeal });
        return;
      }

      case 'grants.standing_seals.revoke': {
        const grants = kernel.getPort<GrantsPort>(GRANTS_PORT);
        if (!grants) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${GRANTS_PORT}" is not loaded.`);
        const ctx = makeContext(principal, req);
        if (grants.getStandingSeal) {
          const existing = await grants.getStandingSeal(ctx, params.id!);
          if (!existing) {
            throw new HttpError(404, 'STANDING_SEAL_NOT_FOUND', `Standing seal "${params.id}" was not found.`);
          }
        }
        const standingSeal = await grants.revokeStandingSeal(ctx, params.id!);
        await kernel.settleEvents();
        sendJson(res, 200, { standingSeal });
        return;
      }

      // scopes@1
      case 'scopes.list': {
        const scopes = kernel.getPort<ScopesPort>(SCOPES_PORT);
        if (!scopes) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${SCOPES_PORT}" is not loaded.`);
        const actorId = parsedUrl.searchParams.get('actorId')?.trim() || undefined;
        if (!actorId) {
          throw new HttpError(400, 'INVALID_URL', 'GET /scopes requires query parameter "actorId".');
        }
        const list = await scopes.listActorScopes(makeContext(principal, req), actorId);
        sendJson(res, 200, { scopes: list });
        return;
      }

      case 'scopes.grant': {
        const scopes = kernel.getPort<ScopesPort>(SCOPES_PORT);
        if (!scopes) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${SCOPES_PORT}" is not loaded.`);
        const body = parseJsonBody(await readRawBody(req, maxBodyBytes));
        if (typeof body.actorId !== 'string' || body.actorId.trim().length === 0) {
          throw new HttpError(400, 'INVALID_SCOPE', 'Field "actorId" must be a non-empty string.');
        }
        let allowedProducers: string[] | undefined;
        if (body.allowedProducers !== undefined) {
          if (
            !Array.isArray(body.allowedProducers) ||
            body.allowedProducers.some((p) => typeof p !== 'string' || p.trim().length === 0)
          ) {
            throw new HttpError(400, 'INVALID_SCOPE', 'Field "allowedProducers" must be an array of non-empty strings.');
          }
          allowedProducers = (body.allowedProducers as string[]).map((p) => p.trim());
        }
        const id = typeof body.id === 'string' && body.id.trim().length > 0 ? body.id.trim() : ids.next('scope');
        const scope = await scopes.grantScope(makeContext(principal, req), {
          id,
          tenantId: principal.tenantId,
          actorId: body.actorId.trim(),
          ...(allowedProducers !== undefined ? { allowedProducers } : {}),
        });
        await kernel.settleEvents();
        sendJson(res, 201, { scope });
        return;
      }

      case 'scopes.revoke': {
        const scopes = kernel.getPort<ScopesPort>(SCOPES_PORT);
        if (!scopes) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${SCOPES_PORT}" is not loaded.`);
        await scopes.revokeScope(makeContext(principal, req), params.id!);
        await kernel.settleEvents();
        sendJson(res, 200, { scopeId: params.id!, revoked: true });
        return;
      }

      // planner@1
      case 'plans.list': {
        const planner = kernel.getPort<PlannerPort>(PLANNER_PORT);
        if (!planner) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${PLANNER_PORT}" is not loaded.`);
        const statusRaw = parsedUrl.searchParams.get('status');
        if (statusRaw !== null && !VALID_PLAN_STATUSES.has(statusRaw as PlanStatus)) {
          throw new HttpError(400, 'INVALID_URL', `Invalid plan status "${statusRaw}".`);
        }
        const goalId = parsedUrl.searchParams.get('goalId')?.trim() || undefined;
        const list = await planner.listPlans(makeContext(principal, req), {
          ...(statusRaw !== null ? { status: statusRaw as PlanStatus } : {}),
        });
        const filtered = goalId ? list.filter((p) => p.goalId === goalId) : list;
        sendJson(res, 200, { plans: filtered });
        return;
      }

      case 'plans.create': {
        const planner = kernel.getPort<PlannerPort>(PLANNER_PORT);
        if (!planner) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${PLANNER_PORT}" is not loaded.`);
        const body = parseJsonBody(await readRawBody(req, maxBodyBytes));
        if (typeof body.goalId !== 'string' || body.goalId.trim().length === 0) {
          throw new HttpError(400, 'INVALID_PLAN', 'Field "goalId" must be a non-empty string.');
        }
        if (body.steps !== undefined && (!Array.isArray(body.steps) || body.steps.some((s) => s === null || typeof s !== 'object' || Array.isArray(s)))) {
          throw new HttpError(400, 'INVALID_PLAN', 'Field "steps" must be an array of step objects.');
        }
        assertPromptsWithinLimit(body.steps, maxPromptChars, 'INVALID_PLAN', 'Plan step');
        // A plan's id derives from its goal, and subtask/parallelism limits are planner kit config
        // (maxSubtasksPerGoal, maxParallelSteps): refuse them rather than silently dropping them.
        if (body.id !== undefined || body.maxSubtasks !== undefined || body.maxParallelSteps !== undefined) {
          throw new HttpError(
            400,
            'INVALID_PLAN',
            'Plans take no id, maxSubtasks or maxParallelSteps; limits are planner kit config.'
          );
        }
        if (body.continueOnStepFailure !== undefined && typeof body.continueOnStepFailure !== 'boolean') {
          throw new HttpError(400, 'INVALID_PLAN', 'Field "continueOnStepFailure" must be a boolean when provided.');
        }
        const input: CreatePlanInput = {
          goalId: body.goalId.trim(),
          ...(Array.isArray(body.steps) ? { steps: body.steps as readonly PlanStepInput[] } : {}),
          ...(typeof body.checkIntervalMs === 'number' ? { checkIntervalMs: body.checkIntervalMs } : {}),
          ...(typeof body.checkPrompt === 'string' ? { checkPrompt: body.checkPrompt } : {}),
          ...(typeof body.startImmediately === 'boolean' ? { startImmediately: body.startImmediately } : {}),
          ...(body.continueOnStepFailure === true ? { continueOnStepFailure: true } : {}),
        };
        const plan = await planner.createPlan(makeContext(principal, req), input);
        await kernel.settleEvents();
        sendJson(res, 201, { plan });
        return;
      }

      case 'plans.get': {
        const planner = kernel.getPort<PlannerPort>(PLANNER_PORT);
        if (!planner) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${PLANNER_PORT}" is not loaded.`);
        const plan = await planner.getPlan(makeContext(principal, req), params.id!);
        if (!plan) throw new HttpError(404, 'PLAN_NOT_FOUND', `Plan "${params.id}" was not found.`);
        sendJson(res, 200, { plan });
        return;
      }

      case 'plans.revise': {
        const planner = kernel.getPort<PlannerPort>(PLANNER_PORT);
        if (!planner) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${PLANNER_PORT}" is not loaded.`);
        const body = parseJsonBody(await readRawBody(req, maxBodyBytes));
        if (body.steps !== undefined && (!Array.isArray(body.steps) || body.steps.some((s) => s === null || typeof s !== 'object' || Array.isArray(s)))) {
          throw new HttpError(400, 'INVALID_PLAN', 'Field "steps" must be an array of step objects.');
        }
        assertPromptsWithinLimit(body.steps, maxPromptChars, 'INVALID_PLAN', 'Plan step');
        const ctx = makeContext(principal, req);
        const existing = await planner.getPlan(ctx, params.id!);
        if (!existing) throw new HttpError(404, 'PLAN_NOT_FOUND', `Plan "${params.id}" was not found.`);
        // RevisePlanInput carries only steps, checkIntervalMs and checkPrompt; subtask and parallelism
        // limits are planner kit config, so they are refused here rather than silently ignored.
        if (body.maxSubtasks !== undefined || body.maxParallelSteps !== undefined) {
          throw new HttpError(400, 'INVALID_PLAN', 'maxSubtasks and maxParallelSteps are planner kit config, not plan fields.');
        }
        const patch: RevisePlanInput = {
          ...(Array.isArray(body.steps) ? { steps: body.steps as readonly PlanStepInput[] } : {}),
          ...(typeof body.checkIntervalMs === 'number' ? { checkIntervalMs: body.checkIntervalMs } : {}),
          ...(typeof body.checkPrompt === 'string' ? { checkPrompt: body.checkPrompt } : {}),
        };
        const plan = await planner.revisePlan(ctx, params.id!, patch);
        await kernel.settleEvents();
        sendJson(res, 200, { plan });
        return;
      }

      case 'plans.status': {
        const planner = kernel.getPort<PlannerPort>(PLANNER_PORT);
        if (!planner) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${PLANNER_PORT}" is not loaded.`);
        const body = parseJsonBody(await readRawBody(req, maxBodyBytes));
        if (body.status !== 'active' && body.status !== 'paused' && body.status !== 'cancelled') {
          throw new HttpError(400, 'INVALID_PLAN', 'Plan status must be "active", "paused", or "cancelled".');
        }
        const ctx = makeContext(principal, req);
        const existing = await planner.getPlan(ctx, params.id!);
        if (!existing) throw new HttpError(404, 'PLAN_NOT_FOUND', `Plan "${params.id}" was not found.`);
        const plan = await planner.setPlanStatus(ctx, params.id!, body.status);
        await kernel.settleEvents();
        sendJson(res, 200, { plan });
        return;
      }

      // delegation@1
      case 'delegations.list': {
        const delegation = kernel.getPort<DelegationPort>(DELEGATION_PORT);
        if (!delegation) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${DELEGATION_PORT}" is not loaded.`);
        const id = parsedUrl.searchParams.get('id')?.trim() || undefined;
        const parentTaskId = parsedUrl.searchParams.get('parentTaskId')?.trim() || undefined;
        const childTaskId = parsedUrl.searchParams.get('childTaskId')?.trim() || undefined;
        if (!id && !parentTaskId && !childTaskId) {
          throw new HttpError(400, 'INVALID_URL', 'GET /delegations requires id, parentTaskId, or childTaskId.');
        }
        const ctx = makeContext(principal, req);
        if (id) {
          const single = await delegation.getDelegation(ctx, id);
          sendJson(res, 200, { delegations: single ? [single] : [] });
          return;
        }
        if (childTaskId) {
          const single = await delegation.getByChildTask(ctx, childTaskId);
          sendJson(res, 200, { delegations: single ? [single] : [] });
          return;
        }
        const limit = parseBoundedIntParam(parsedUrl.searchParams.get('limit'), 'limit', 1, 500);
        const afterId = parsedUrl.searchParams.get('afterId')?.trim() || undefined;
        const delegations = await delegation.listForParent(ctx, parentTaskId!, {
          ...(limit !== undefined ? { limit } : {}),
          ...(afterId !== undefined ? { afterId } : {}),
        });
        sendJson(res, 200, { delegations });
        return;
      }

      case 'delegations.batches.spawn': {
        const delegation = kernel.getPort<DelegationPort>(DELEGATION_PORT);
        if (!delegation?.spawnBatch) {
          throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${DELEGATION_PORT}" does not support spawnBatch.`);
        }
        const body = parseJsonBody(await readRawBody(req, maxBodyBytes));
        if (typeof body.parentTaskId !== 'string' || body.parentTaskId.trim().length === 0) {
          throw new HttpError(400, 'INVALID_DELEGATION', 'Field "parentTaskId" must be a non-empty string.');
        }
        if (
          !Array.isArray(body.items) ||
          body.items.length === 0 ||
          body.items.some(
            (item) =>
              item === null ||
              typeof item !== 'object' ||
              Array.isArray(item) ||
              typeof (item as Record<string, unknown>).prompt !== 'string' ||
              ((item as Record<string, unknown>).prompt as string).trim().length === 0
          )
        ) {
          throw new HttpError(
            400,
            'INVALID_DELEGATION',
            'Field "items" must be a non-empty array of delegation items with non-empty "prompt".'
          );
        }
        assertPromptsWithinLimit(body.items, maxPromptChars, 'INVALID_DELEGATION', 'Delegation item');
        const result = await delegation.spawnBatch(makeContext(principal, req), {
          parentTaskId: body.parentTaskId.trim(),
          ...(typeof body.batchKey === 'string' && body.batchKey.trim().length > 0
            ? { batchKey: body.batchKey.trim() }
            : {}),
          items: body.items as SpawnBatchInput['items'],
        });
        await kernel.settleEvents();
        sendJson(res, 201, result);
        return;
      }

      case 'delegations.disputes.list': {
        const delegation = kernel.getPort<DelegationPort>(DELEGATION_PORT);
        if (!delegation) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${DELEGATION_PORT}" is not loaded.`);
        const taskId = parsedUrl.searchParams.get('taskId')?.trim() || undefined;
        const statusRaw = parsedUrl.searchParams.get('status');
        if (statusRaw !== null && statusRaw !== 'open' && statusRaw !== 'resolved') {
          throw new HttpError(400, 'INVALID_URL', `Invalid dispute status "${statusRaw}".`);
        }
        const disputes = await delegation.listDisputes(makeContext(principal, req), {
          ...(taskId !== undefined ? { taskId } : {}),
          ...(statusRaw !== null ? { status: statusRaw as DisputeStatus } : {}),
        });
        sendJson(res, 200, { disputes });
        return;
      }

      case 'delegations.disputes.resolve': {
        const delegation = kernel.getPort<DelegationPort>(DELEGATION_PORT);
        if (!delegation) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${DELEGATION_PORT}" is not loaded.`);
        const body = parseJsonBody(await readRawBody(req, maxBodyBytes));
        if (typeof body.decision !== 'string' || body.decision.trim().length === 0) {
          throw new HttpError(400, 'INVALID_DELEGATION', 'Field "decision" must be a non-empty string.');
        }
        const ctx = makeContext(principal, req);
        const existing = await delegation.getDispute(ctx, params.id!);
        if (!existing) throw new HttpError(404, 'DISPUTE_NOT_FOUND', `Dispute "${params.id}" was not found.`);
        const dispute = await delegation.resolveDispute(ctx, {
          disputeId: params.id!,
          decision: body.decision.trim(),
          ...(typeof body.chosenAgentId === 'string' && body.chosenAgentId.trim().length > 0
            ? { chosenAgentId: body.chosenAgentId.trim() }
            : {}),
          ...(typeof body.rationale === 'string' ? { rationale: body.rationale } : {}),
        });
        await kernel.settleEvents();
        sendJson(res, 200, { dispute });
        return;
      }

      // versioned targets (executor@1, skills@1, rules@1, model-router@1)
      case 'agent_defs.list': {
        const executor = kernel.getPort<ExecutorPort>(EXECUTOR_PORT);
        if (!executor?.listAgentDefs || !executor.getActiveAgentDef) {
          throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${EXECUTOR_PORT}" does not support agent definitions.`);
        }
        const name = parsedUrl.searchParams.get('name')?.trim() || undefined;
        const ctx = makeContext(principal, req);
        const agentDefs = await executor.listAgentDefs(ctx, name);
        const active = await executor.getActiveAgentDef(ctx, name);
        sendJson(res, 200, { agentDefs, active: active ?? null });
        return;
      }

      case 'agent_defs.register': {
        const executor = kernel.getPort<ExecutorPort>(EXECUTOR_PORT);
        if (!executor?.registerAgentDef || !executor.setActiveAgentDef) {
          throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${EXECUTOR_PORT}" does not support agent definitions.`);
        }
        const body = parseJsonBody(await readRawBody(req, maxBodyBytes));
        if (typeof body.instructions !== 'string' || body.instructions.trim().length === 0) {
          throw new HttpError(400, 'INVALID_AGENT_DEF', 'Field "instructions" must be a non-empty string.');
        }
        let toolAllowlist: string[] | undefined;
        if (body.toolAllowlist !== undefined) {
          if (
            !Array.isArray(body.toolAllowlist) ||
            body.toolAllowlist.some((t) => typeof t !== 'string' || t.trim().length === 0)
          ) {
            throw new HttpError(400, 'INVALID_AGENT_DEF', 'Field "toolAllowlist" must be an array of non-empty strings.');
          }
          toolAllowlist = (body.toolAllowlist as string[]).map((t) => t.trim());
        }
        if (body.maxSteps !== undefined && (typeof body.maxSteps !== 'number' || !Number.isInteger(body.maxSteps) || body.maxSteps < 1)) {
          throw new HttpError(400, 'INVALID_AGENT_DEF', 'Field "maxSteps" must be a positive integer.');
        }
        if (body.temperature !== undefined && (typeof body.temperature !== 'number' || !Number.isFinite(body.temperature) || body.temperature < 0 || body.temperature > 2)) {
          throw new HttpError(400, 'INVALID_AGENT_DEF', 'Field "temperature" must be a finite number in [0, 2].');
        }
        if (body.activate === true) {
          assertReleaseGateAllowsDirectActivation(kernel, { kind: 'agent_def', promoteHint: RELEASE_PROMOTE_HINT });
        }
        const ctx = makeContext(principal, req);
        const agentDef = await executor.registerAgentDef(ctx, {
          ...(typeof body.name === 'string' && body.name.trim().length > 0 ? { name: body.name.trim() } : {}),
          instructions: body.instructions,
          ...(typeof body.model === 'string' && body.model.trim().length > 0 ? { model: body.model.trim() } : {}),
          ...(toolAllowlist !== undefined ? { toolAllowlist } : {}),
          ...(typeof body.maxSteps === 'number' ? { maxSteps: body.maxSteps } : {}),
          ...(typeof body.temperature === 'number' ? { temperature: body.temperature } : {}),
        });
        const active =
          body.activate === true
            ? await executor.setActiveAgentDef(ctx, {
                agentDefId: agentDef.id,
                ...(body.setAsDefault === true ? { setAsDefault: true } : {}),
              })
            : undefined;
        await kernel.settleEvents();
        sendJson(res, 201, { agentDef, ...(active ? { active } : {}) });
        return;
      }

      case 'skills.list': {
        const skills = kernel.getPort<SkillsPort>(SKILLS_PORT);
        if (!skills) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${SKILLS_PORT}" is not loaded.`);
        const name = parsedUrl.searchParams.get('name')?.trim() || undefined;
        const ctx = makeContext(principal, req);
        const list = await skills.listSkills(ctx, name);
        const activeSkills = await skills.listActiveSkills(ctx);
        sendJson(res, 200, { skills: list, activeSkills });
        return;
      }

      case 'skills.register': {
        const skills = kernel.getPort<SkillsPort>(SKILLS_PORT);
        if (!skills) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${SKILLS_PORT}" is not loaded.`);
        const body = parseJsonBody(await readRawBody(req, maxBodyBytes));
        for (const reqKey of ['name', 'workKind', 'title', 'instructions'] as const) {
          if (typeof body[reqKey] !== 'string' || (body[reqKey] as string).trim().length === 0) {
            throw new HttpError(400, 'INVALID_SKILL', `Field "${reqKey}" must be a non-empty string.`);
          }
        }
        let triggers: string[] | undefined;
        if (body.triggers !== undefined) {
          if (!Array.isArray(body.triggers) || body.triggers.some((t) => typeof t !== 'string' || t.trim().length === 0)) {
            throw new HttpError(400, 'INVALID_SKILL', 'Field "triggers" must be an array of non-empty strings.');
          }
          triggers = (body.triggers as string[]).map((t) => t.trim());
        }
        let script: SkillScriptSpec | undefined;
        if (body.script !== undefined) {
          if (
            body.script === null ||
            typeof body.script !== 'object' ||
            Array.isArray(body.script) ||
            typeof (body.script as Record<string, unknown>).command !== 'string' ||
            ((body.script as Record<string, unknown>).command as string).trim().length === 0
          ) {
            throw new HttpError(400, 'INVALID_SKILL', 'Field "script" must be an object with non-empty "command".');
          }
          script = body.script as SkillScriptSpec;
        }
        if (body.activate === true) {
          assertReleaseGateAllowsDirectActivation(kernel, { kind: 'skill', promoteHint: RELEASE_PROMOTE_HINT });
        }
        const ctx = makeContext(principal, req);
        const skill = await skills.registerSkill(ctx, {
          name: (body.name as string).trim(),
          workKind: (body.workKind as string).trim(),
          title: (body.title as string).trim(),
          instructions: body.instructions as string,
          ...(triggers !== undefined ? { triggers } : {}),
          ...(script !== undefined ? { script } : {}),
        });
        const active = body.activate === true ? await skills.setActiveSkill(ctx, { skillVersionId: skill.id }) : undefined;
        await kernel.settleEvents();
        sendJson(res, 201, { skill, ...(active ? { active } : {}) });
        return;
      }

      case 'rules.list': {
        const rules = kernel.getPort<RulesPort>(RULES_PORT);
        if (!rules) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${RULES_PORT}" is not loaded.`);
        const name = parsedUrl.searchParams.get('name')?.trim() || undefined;
        const ctx = makeContext(principal, req);
        const ruleTables = await rules.listRuleTables(ctx, name);
        const activeRuleTables = await rules.listActiveRuleTables(ctx);
        sendJson(res, 200, { ruleTables, activeRuleTables });
        return;
      }

      case 'rules.register': {
        const rules = kernel.getPort<RulesPort>(RULES_PORT);
        if (!rules) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${RULES_PORT}" is not loaded.`);
        const body = parseJsonBody(await readRawBody(req, maxBodyBytes));
        if (typeof body.name !== 'string' || body.name.trim().length === 0) {
          throw new HttpError(400, 'INVALID_RULE_TABLE', 'Field "name" must be a non-empty string.');
        }
        if (typeof body.domain !== 'string' || body.domain.trim().length === 0) {
          throw new HttpError(400, 'INVALID_RULE_TABLE', 'Field "domain" must be a non-empty string.');
        }
        if (!Array.isArray(body.rules) || body.rules.some((r) => r === null || typeof r !== 'object' || Array.isArray(r))) {
          throw new HttpError(400, 'INVALID_RULE_TABLE', 'Field "rules" must be an array of rule objects.');
        }
        if (body.activate === true) {
          assertReleaseGateAllowsDirectActivation(kernel, { kind: 'rule_table', promoteHint: RELEASE_PROMOTE_HINT });
        }
        const ctx = makeContext(principal, req);
        // The kit's coded INVALID_RULE_TABLE refusal maps to 400; anything else stays an internal error.
        const ruleTable = await rules.registerRuleTable(ctx, {
          name: body.name.trim(),
          domain: body.domain.trim(),
          rules: body.rules as readonly DeclarativeRule[],
        });
        const active =
          body.activate === true ? await rules.setActiveRuleTable(ctx, { ruleTableVersionId: ruleTable.id }) : undefined;
        await kernel.settleEvents();
        sendJson(res, 201, { ruleTable, ...(active ? { active } : {}) });
        return;
      }

      case 'model_routes.list': {
        const router = kernel.getPort<ModelRouterPort>(MODEL_ROUTER_PORT);
        if (!router) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${MODEL_ROUTER_PORT}" is not loaded.`);
        const name = parsedUrl.searchParams.get('name')?.trim() || undefined;
        const ctx = makeContext(principal, req);
        const routes = await router.listRoutes(ctx);
        const routeVersions = router.listRouteVersions ? await router.listRouteVersions(ctx, name) : [];
        const active =
          name !== undefined && router.getActiveRouteVersion ? await router.getActiveRouteVersion(ctx, name) : undefined;
        sendJson(res, 200, {
          routes,
          routeVersions,
          ...(name !== undefined ? { active: active ?? null } : {}),
        });
        return;
      }

      case 'model_routes.register': {
        const router = kernel.getPort<ModelRouterPort>(MODEL_ROUTER_PORT);
        if (!router?.registerRouteVersion || !router.setActiveRouteVersion) {
          throw new HttpError(
            503,
            'PORT_UNAVAILABLE',
            `Port "${MODEL_ROUTER_PORT}" does not support versioned model routes.`
          );
        }
        const body = parseJsonBody(await readRawBody(req, maxBodyBytes));
        if (typeof body.name !== 'string' || body.name.trim().length === 0) {
          throw new HttpError(400, 'INVALID_MODEL_ROUTE', 'Field "name" must be a non-empty string.');
        }
        if (
          !Array.isArray(body.candidates) ||
          body.candidates.length === 0 ||
          body.candidates.some((c) => typeof c !== 'string' || c.trim().length === 0)
        ) {
          throw new HttpError(400, 'INVALID_MODEL_ROUTE', 'Field "candidates" must be a non-empty array of strings.');
        }
        for (const key of ['maxInputUsdPerMillion', 'maxOutputUsdPerMillion'] as const) {
          if (body[key] !== undefined && (typeof body[key] !== 'number' || !Number.isFinite(body[key]) || (body[key] as number) <= 0)) {
            throw new HttpError(400, 'INVALID_MODEL_ROUTE', `Field "${key}" must be a positive finite number.`);
          }
        }
        if (body.activate === true) {
          assertReleaseGateAllowsDirectActivation(kernel, { kind: 'model_route', promoteHint: RELEASE_PROMOTE_HINT });
        }
        const ctx = makeContext(principal, req);
        const routeVersion = await router.registerRouteVersion(ctx, {
          name: body.name.trim(),
          candidates: (body.candidates as string[]).map((c) => c.trim()),
          ...(typeof body.maxInputUsdPerMillion === 'number'
            ? { maxInputUsdPerMillion: body.maxInputUsdPerMillion }
            : {}),
          ...(typeof body.maxOutputUsdPerMillion === 'number'
            ? { maxOutputUsdPerMillion: body.maxOutputUsdPerMillion }
            : {}),
          ...(typeof body.requireTools === 'boolean' ? { requireTools: body.requireTools } : {}),
          ...(typeof body.requireJsonSchema === 'boolean' ? { requireJsonSchema: body.requireJsonSchema } : {}),
        });
        const active =
          body.activate === true
            ? await router.setActiveRouteVersion(ctx, { routeVersionId: routeVersion.id })
            : undefined;
        await kernel.settleEvents();
        sendJson(res, 201, { routeVersion, ...(active ? { active } : {}) });
        return;
      }

      case 'working_states.get': {
        const ws = kernel.getPort<WorkingStatePort>(WORKING_STATE_PORT);
        if (!ws) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${WORKING_STATE_PORT}" is not loaded.`);
        const scopeId = params.scopeId!;
        const state = await ws.getState(makeContext(principal, req), scopeId);
        if (!state) {
          throw new HttpError(404, 'WORKING_STATE_NOT_FOUND', `Working state "${scopeId}" was not found.`);
        }
        sendJson(res, 200, { workingState: state });
        return;
      }

      case 'working_states.update': {
        const ws = kernel.getPort<WorkingStatePort>(WORKING_STATE_PORT);
        if (!ws) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${WORKING_STATE_PORT}" is not loaded.`);
        const scopeId = params.scopeId!;
        const body = parseJsonBody(await readRawBody(req, maxBodyBytes));
        const ctx = makeContext(principal, req);
        let state;
        if (body.fence !== undefined || body.setFrame === true) {
          if (body.fence !== undefined && (!Array.isArray(body.fence) || body.fence.some((f) => typeof f !== 'string'))) {
            throw new HttpError(400, 'INVALID_WORKING_STATE', 'Field "fence" must be an array of strings.');
          }
          state = await ws.setFrame(ctx, {
            scopeId,
            ...(typeof body.goalId === 'string' ? { goalId: body.goalId } : {}),
            ...(typeof body.taskId === 'string' ? { taskId: body.taskId } : {}),
            ...(typeof body.goalSummary === 'string' ? { goalSummary: body.goalSummary } : {}),
            ...(Array.isArray(body.fence) ? { fence: body.fence as readonly string[] } : {}),
          });
        } else {
          state = await ws.updateState(ctx, {
            scopeId,
            ...(typeof body.goalId === 'string' ? { goalId: body.goalId } : {}),
            ...(typeof body.taskId === 'string' ? { taskId: body.taskId } : {}),
            ...(typeof body.goalSummary === 'string' ? { goalSummary: body.goalSummary } : {}),
            ...(Array.isArray(body.known) ? { known: body.known as readonly string[] } : {}),
            ...(Array.isArray(body.addKnown) ? { addKnown: body.addKnown as readonly string[] } : {}),
            ...(Array.isArray(body.next) ? { next: body.next as readonly string[] } : {}),
            ...(Array.isArray(body.appendNever) ? { appendNever: body.appendNever as readonly string[] } : {}),
            fromModel: false,
          });
        }
        await kernel.settleEvents();
        sendJson(res, 200, { workingState: state });
        return;
      }

      case 'convergence.get': {
        const conv = kernel.getPort<ConvergencePort>(CONVERGENCE_PORT);
        if (!conv) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${CONVERGENCE_PORT}" is not loaded.`);
        const scopeId = params.scopeId!;
        const ledger = await conv.getLedger(makeContext(principal, req), scopeId);
        if (!ledger) {
          throw new HttpError(404, 'CONVERGENCE_NOT_FOUND', `Convergence ledger "${scopeId}" was not found.`);
        }
        sendJson(res, 200, { ledger });
        return;
      }

      case 'convergence.reset': {
        const conv = kernel.getPort<ConvergencePort>(CONVERGENCE_PORT);
        if (!conv) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${CONVERGENCE_PORT}" is not loaded.`);
        const scopeId = params.scopeId!;
        const ledger = await conv.resetScope(makeContext(principal, req), scopeId);
        if (!ledger) {
          throw new HttpError(404, 'CONVERGENCE_NOT_FOUND', `Convergence ledger "${scopeId}" was not found.`);
        }
        await kernel.settleEvents();
        sendJson(res, 200, { ledger });
        return;
      }

      case 'reviews.list': {
        const review = kernel.getPort<ReviewPort>(REVIEW_PORT);
        if (!review) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${REVIEW_PORT}" is not loaded.`);
        const statusRaw = parsedUrl.searchParams.get('status')?.trim() || undefined;
        const subjectId = parsedUrl.searchParams.get('subjectId')?.trim() || undefined;
        if (
          statusRaw !== undefined &&
          statusRaw !== 'pending' &&
          statusRaw !== 'approved' &&
          statusRaw !== 'rejected' &&
          statusRaw !== 'disagreed'
        ) {
          throw new HttpError(400, 'INVALID_REVIEW', `Invalid review status "${statusRaw}".`);
        }
        const reviews = await review.listReviews(makeContext(principal, req), {
          ...(statusRaw !== undefined ? { status: statusRaw as ReviewStatus } : {}),
          ...(subjectId !== undefined ? { subjectId } : {}),
        });
        sendJson(res, 200, { reviews });
        return;
      }

      case 'reviews.request': {
        const review = kernel.getPort<ReviewPort>(REVIEW_PORT);
        if (!review) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${REVIEW_PORT}" is not loaded.`);
        const body = parseJsonBody(await readRawBody(req, maxBodyBytes));
        if (body.subjectKind !== 'task' && body.subjectKind !== 'action' && body.subjectKind !== 'artifact') {
          throw new HttpError(400, 'INVALID_REVIEW', 'Field "subjectKind" must be task, action, or artifact.');
        }
        if (typeof body.subjectId !== 'string' || body.subjectId.trim().length === 0) {
          throw new HttpError(400, 'INVALID_REVIEW', 'Field "subjectId" must be a non-empty string.');
        }
        const created = await review.requestReview(makeContext(principal, req), {
          subjectKind: body.subjectKind as ReviewSubjectKind,
          subjectId: body.subjectId.trim(),
          ...(Array.isArray(body.artifactIds) ? { artifactIds: body.artifactIds as readonly string[] } : {}),
          ...(Array.isArray(body.evidenceArtifactIds)
            ? { evidenceArtifactIds: body.evidenceArtifactIds as readonly string[] }
            : {}),
          ...(typeof body.argsHash === 'string' ? { argsHash: body.argsHash } : {}),
          ...(typeof body.parentTaskId === 'string' ? { parentTaskId: body.parentTaskId } : {}),
          ...(typeof body.goalId === 'string' ? { goalId: body.goalId } : {}),
          ...(typeof body.instructions === 'string' ? { instructions: body.instructions } : {}),
          ...(typeof body.reviewerCount === 'number' ? { reviewerCount: body.reviewerCount } : {}),
          ...(typeof body.arbiterId === 'string' ? { arbiterId: body.arbiterId } : {}),
        });
        await kernel.settleEvents();
        sendJson(res, 201, { review: created });
        return;
      }

      case 'reviews.get': {
        const review = kernel.getPort<ReviewPort>(REVIEW_PORT);
        if (!review) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${REVIEW_PORT}" is not loaded.`);
        const found = await review.getReview(makeContext(principal, req), params.id!);
        if (!found) throw new HttpError(404, 'REVIEW_NOT_FOUND', `Review "${params.id}" was not found.`);
        sendJson(res, 200, { review: found });
        return;
      }

      case 'reviews.resolve': {
        const review = kernel.getPort<ReviewPort>(REVIEW_PORT);
        if (!review) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${REVIEW_PORT}" is not loaded.`);
        const body = parseJsonBody(await readRawBody(req, maxBodyBytes));
        if (body.decision !== 'approved' && body.decision !== 'rejected') {
          throw new HttpError(400, 'INVALID_REVIEW', 'Field "decision" must be "approved" or "rejected".');
        }
        const resolved = await review.resolveDisagreement(makeContext(principal, req), params.id!, {
          decision: body.decision,
          ...(typeof body.note === 'string' ? { note: body.note } : {}),
        });
        await kernel.settleEvents();
        sendJson(res, 200, { review: resolved });
        return;
      }

      case 'reversibility.policies.list': {
        const rev = kernel.getPort<ReversibilityPort>(REVERSIBILITY_PORT);
        if (!rev) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${REVERSIBILITY_PORT}" is not loaded.`);
        const activeOnly = parsedUrl.searchParams.get('activeOnly') === 'true';
        const policies = await rev.listPolicies(makeContext(principal, req), activeOnly ? { activeOnly: true } : {});
        sendJson(res, 200, { policies });
        return;
      }

      case 'reversibility.policies.upsert': {
        const rev = kernel.getPort<ReversibilityPort>(REVERSIBILITY_PORT);
        if (!rev) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${REVERSIBILITY_PORT}" is not loaded.`);
        const body = parseJsonBody(await readRawBody(req, maxBodyBytes));
        if (typeof body.name !== 'string' || body.name.trim().length === 0) {
          throw new HttpError(400, 'INVALID_REVERSIBILITY_POLICY', 'Field "name" must be a non-empty string.');
        }
        if (!Array.isArray(body.rules)) {
          throw new HttpError(400, 'INVALID_REVERSIBILITY_POLICY', 'Field "rules" must be an array.');
        }
        const policy = await rev.upsertPolicy(makeContext(principal, req), {
          name: body.name.trim(),
          ...(typeof body.active === 'boolean' ? { active: body.active } : {}),
          ...(body.defaultTierByEffect !== undefined
            ? { defaultTierByEffect: body.defaultTierByEffect as Readonly<Partial<Record<ActionEffectKind, UndoTier>>> }
            : {}),
          rules: body.rules as readonly ReversibilityRule[],
          ...(body.labelTierMap !== undefined
            ? { labelTierMap: body.labelTierMap as Readonly<Record<string, UndoTier>> }
            : {}),
          ...(typeof body.unknownLabelTier === 'string' ? { unknownLabelTier: body.unknownLabelTier as UndoTier } : {}),
          ...(Array.isArray(body.requireTrustedEvidenceTiers)
            ? { requireTrustedEvidenceTiers: body.requireTrustedEvidenceTiers as readonly UndoTier[] }
            : {}),
          ...(Array.isArray(body.requiredTraceToolsForCleanup)
            ? { requiredTraceToolsForCleanup: body.requiredTraceToolsForCleanup as readonly string[] }
            : {}),
        });
        await kernel.settleEvents();
        sendJson(res, 201, { policy });
        return;
      }

      case 'constraints.list': {
        const constraints = kernel.getPort<ConstraintsPort>(CONSTRAINTS_PORT);
        if (!constraints) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${CONSTRAINTS_PORT}" is not loaded.`);
        const name = parsedUrl.searchParams.get('name')?.trim() || undefined;
        const ctx = makeContext(principal, req);
        const constraintSets = await constraints.listConstraintSets(ctx, name);
        const active =
          name !== undefined ? await constraints.getActiveConstraintSet(ctx, name) : await constraints.listActiveConstraintSets(ctx);
        sendJson(res, 200, { constraintSets, active: active ?? null });
        return;
      }

      case 'constraints.register': {
        const constraints = kernel.getPort<ConstraintsPort>(CONSTRAINTS_PORT);
        if (!constraints) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${CONSTRAINTS_PORT}" is not loaded.`);
        const body = parseJsonBody(await readRawBody(req, maxBodyBytes));
        if (typeof body.name !== 'string' || body.name.trim().length === 0) {
          throw new HttpError(400, 'INVALID_CONSTRAINT_SET', 'Field "name" must be a non-empty string.');
        }
        if (!Array.isArray(body.entries) || body.entries.length === 0) {
          throw new HttpError(400, 'INVALID_CONSTRAINT_SET', 'Field "entries" must be a non-empty array.');
        }
        if (body.activate === true) {
          assertReleaseGateAllowsDirectActivation(kernel, { kind: 'constraint_set', promoteHint: RELEASE_PROMOTE_HINT });
        }
        const ctx = makeContext(principal, req);
        const constraintSet = await constraints.registerConstraintSet(ctx, {
          name: body.name.trim(),
          ...(typeof body.domain === 'string' && body.domain.trim().length > 0 ? { domain: body.domain.trim() } : {}),
          entries: body.entries as readonly ConstraintEntry[],
        });
        const active =
          body.activate === true
            ? await constraints.setActiveConstraintSet(ctx, { constraintSetVersionId: constraintSet.id })
            : undefined;
        await kernel.settleEvents();
        sendJson(res, 201, { constraintSet, ...(active ? { active } : {}) });
        return;
      }

      case 'constraints.activate': {
        const constraints = kernel.getPort<ConstraintsPort>(CONSTRAINTS_PORT);
        if (!constraints) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${CONSTRAINTS_PORT}" is not loaded.`);
        assertReleaseGateAllowsDirectActivation(kernel, { kind: 'constraint_set', promoteHint: RELEASE_PROMOTE_HINT });
        const body = parseJsonBody(await readRawBody(req, maxBodyBytes));
        if (typeof body.constraintSetVersionId !== 'string' || body.constraintSetVersionId.trim().length === 0) {
          throw new HttpError(400, 'INVALID_CONSTRAINT_SET', 'Field "constraintSetVersionId" must be a non-empty string.');
        }
        const active = await constraints.setActiveConstraintSet(makeContext(principal, req), {
          constraintSetVersionId: body.constraintSetVersionId.trim(),
          ...(typeof body.releaseId === 'string' && body.releaseId.trim().length > 0
            ? { releaseId: body.releaseId.trim() }
            : {}),
        });
        await kernel.settleEvents();
        sendJson(res, 200, { active });
        return;
      }

      // saga@1
      case 'sagas.list': {
        const sagaPort = kernel.getPort<SagaPort>(SAGA_PORT);
        if (!sagaPort) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${SAGA_PORT}" is not loaded.`);
        const statusRaw = parsedUrl.searchParams.get('status')?.trim();
        const status: SagaStatus | undefined =
          statusRaw === 'active' ||
          statusRaw === 'completed' ||
          statusRaw === 'compensating' ||
          statusRaw === 'compensated' ||
          statusRaw === 'needs_reconciliation' ||
          statusRaw === 'compensation_failed'
            ? statusRaw
            : undefined;
        const rootTaskId = parsedUrl.searchParams.get('rootTaskId')?.trim() || undefined;
        const sagas = await sagaPort.listSagas(makeContext(principal, req), {
          ...(status !== undefined ? { status } : {}),
          ...(rootTaskId !== undefined ? { rootTaskId } : {}),
        });
        sendJson(res, 200, { sagas });
        return;
      }
      case 'sagas.get': {
        const sagaPort = kernel.getPort<SagaPort>(SAGA_PORT);
        if (!sagaPort) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${SAGA_PORT}" is not loaded.`);
        const loaded = await sagaPort.getSaga(makeContext(principal, req), params.id!);
        if (!loaded) throw new HttpError(404, 'SAGA_NOT_FOUND', `Saga "${params.id!}" not found.`);
        sendJson(res, 200, loaded);
        return;
      }
      case 'sagas.resume_stalled': {
        const sagaPort = kernel.getPort<SagaPort>(SAGA_PORT);
        if (!sagaPort?.resumeStalledCompensations) {
          throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${SAGA_PORT}" with resumeStalledCompensations is not loaded.`);
        }
        const raw = await readRawBody(req, maxBodyBytes);
        const body = raw.trim().length > 0 ? parseJsonBody(raw) : {};
        const limit = typeof body.limit === 'number' && Number.isInteger(body.limit) && body.limit > 0 ? body.limit : undefined;
        const result = await sagaPort.resumeStalledCompensations(
          makeContext(principal, req),
          limit !== undefined ? { limit } : undefined
        );
        await kernel.settleEvents();
        sendJson(res, 200, result);
        return;
      }
      case 'sagas.compensate': {
        const sagaPort = kernel.getPort<SagaPort>(SAGA_PORT);
        if (!sagaPort) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${SAGA_PORT}" is not loaded.`);
        const raw = await readRawBody(req, maxBodyBytes);
        const body = raw.trim().length > 0 ? parseJsonBody(raw) : {};
        const reason = typeof body.reason === 'string' && body.reason.trim().length > 0 ? body.reason.trim() : undefined;
        const result = await sagaPort.compensateSaga(
          makeContext(principal, req),
          params.id!,
          reason !== undefined ? { reason } : undefined
        );
        await kernel.settleEvents();
        sendJson(res, 200, result);
        return;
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

        let targets: RetentionTarget[] | undefined;
        if (body.targets !== undefined) {
          if (!Array.isArray(body.targets) || body.targets.length === 0 || !body.targets.every(isRetentionTarget)) {
            throw new HttpError(
              400,
              'INVALID_RETENTION',
              `Field "targets" must be a non-empty array of ${RETENTION_TARGETS.join(', ')}.`
            );
          }
          targets = body.targets;
        }
        try {
          sendJson(res, 200, await pruneRetention(kernel, ctx, { beforeIso, ...(targets ? { targets } : {}) }));
        } catch (err) {
          if (err instanceof RetentionTargetUnavailableError) throw new HttpError(503, 'PORT_UNAVAILABLE', err.message);
          throw err;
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

      case 'admin.reload': {
        if (!options.reloadWorkspace) {
          throw new HttpError(501, 'RELOAD_NOT_CONFIGURED', 'Workspace hot-reload is not configured on this server.');
        }
        try {
          const outcome = await options.reloadWorkspace();
          useKernel(outcome.kernel);
          sendJson(res, 200, {
            reloaded: true,
            generation: outcome.generation,
            level: outcome.level,
            kits: outcome.kits,
          });
          return;
        } catch {
          // The cause names files, packages or a driver's error: it goes to the host's log (neusym-server
          // logs it in `reloadWorkspace`), never to the client.
          throw new HttpError(
            400,
            'RELOAD_FAILED',
            'Workspace hot-reload failed cleanly; previous generation remains active.'
          );
        }
      }

      case 'health':
      case 'livez':
      case 'readyz':
      case 'metrics':
      case 'webhooks.receive':
        throw new HttpError(404, 'NOT_FOUND', `Route ${method} ${parsedUrl.pathname} not found.`);

      default: {
        const _never: never = routeId;
        throw new HttpError(404, 'NOT_FOUND', `Unhandled route ${String(_never)}.`);
      }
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
