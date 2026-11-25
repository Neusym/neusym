export type RouteAuthMode = 'public' | 'webhook_hmac' | 'bearer';
export type RouteAccess = 'read' | 'write';
export type RouteRole = 'operator' | 'approver' | 'client';

export interface ServerRoutePolicy {
  readonly id:
    | 'health'
    | 'webhooks.receive'
    | 'tasks.create'
    | 'tasks.get'
    | 'tasks.run'
    | 'workers.run_pending'
    | 'workers.queues'
    | 'approvals.list'
    | 'approvals.get'
    | 'approvals.target_state'
    | 'approvals.decide'
    | 'operations.list'
    | 'operations.reconcile'
    | 'audit.list'
    | 'audit.verify'
    | 'audit.anchor'
    | 'waiting.list'
    | 'workspace.snapshot'
    | 'workspace.run'
    | 'workspace.task_tree'
    | 'events.stream'
    | 'artifacts.list'
    | 'artifacts.get'
    | 'artifacts.content'
    | 'goals.list'
    | 'goals.create'
    | 'goals.get'
    | 'proposals.list'
    | 'proposals.get'
    | 'proposals.draft'
    | 'proposals.reject'
    | 'releases.list'
    | 'releases.active'
    | 'releases.get'
    | 'releases.create'
    | 'releases.rollback'
    | 'releases.evaluate'
    | 'releases.promote'
    | 'releases.revoke'
    | 'evals.suites.list'
    | 'evals.suites.configure'
    | 'evals.cases.list'
    | 'evals.capture'
    | 'evals.suites.run'
    | 'evals.runs.get'
    | 'evals.trial_cases.list'
    | 'evals.trial_cases.create'
    | 'evals.trial_runs.start'
    | 'evals.trial_runs.cancel'
    | 'diagnostics.runs.list'
    | 'diagnostics.runs.get'
    | 'diagnostics.reports.get'
    | 'diagnostics.feedback.create'
    | 'diagnostics.sessions.list'
    | 'diagnostics.sessions.get'
    | 'diagnostics.defect_definitions.list'
    | 'diagnostics.defect_definitions.register'
    | 'diagnostics.defects.list'
    | 'diagnostics.defects.tag'
    | 'blackboard.leases.list'
    | 'memory.claims.list'
    | 'memory.claims.get'
    | 'memory.claims.verify'
    | 'memory.claims.invalidate'
    | 'budget.kill_switch.get'
    | 'budget.kill_switch.set'
    | 'budget.scope.get'
    | 'retention.prune';
  readonly method: 'GET' | 'POST';
  /** Path template segments; `:param` matches any single non-empty segment. */
  readonly segments: readonly string[];
  readonly auth: RouteAuthMode;
  /** Empty / omitted means any authenticated principal for `bearer` routes. */
  readonly roles?: readonly RouteRole[];
  readonly access: RouteAccess;
  readonly port?: string;
}

/**
 * Closed policy table for every HTTP route served by `@nsym/server`.
 *
 * No handler in `server.ts` executes unless the request matches an entry here first, so a newly
 * added endpoint cannot bypass authentication, role enforcement, or audit review.
 */
export const SERVER_ROUTES: readonly ServerRoutePolicy[] = Object.freeze([
  { id: 'health', method: 'GET', segments: ['health'], auth: 'public', access: 'read' },
  {
    id: 'webhooks.receive',
    method: 'POST',
    segments: ['webhooks', ':source'],
    auth: 'webhook_hmac',
    access: 'write',
    port: 'intake@1',
  },
  { id: 'tasks.create', method: 'POST', segments: ['tasks'], auth: 'bearer', access: 'write', port: 'tasks@1' },
  { id: 'tasks.get', method: 'GET', segments: ['tasks', ':id'], auth: 'bearer', access: 'read', port: 'tasks@1' },
  {
    id: 'tasks.run',
    method: 'POST',
    segments: ['tasks', ':id', 'run'],
    auth: 'bearer',
    access: 'write',
    port: 'tasks@1',
  },
  {
    id: 'workers.run_pending',
    method: 'POST',
    segments: ['workers', 'run-pending'],
    auth: 'bearer',
    roles: ['operator'],
    access: 'write',
    port: 'workers@1',
  },
  {
    id: 'workers.queues',
    method: 'GET',
    segments: ['workers', 'queues'],
    auth: 'bearer',
    roles: ['operator'],
    access: 'read',
    port: 'queue@1',
  },
  {
    id: 'approvals.list',
    method: 'GET',
    segments: ['approvals'],
    auth: 'bearer',
    roles: ['approver', 'operator'],
    access: 'read',
    port: 'approvals@1',
  },
  {
    id: 'approvals.get',
    method: 'GET',
    segments: ['approvals', ':id'],
    auth: 'bearer',
    roles: ['approver', 'operator'],
    access: 'read',
    port: 'approvals@1',
  },
  {
    id: 'approvals.target_state',
    method: 'GET',
    segments: ['approvals', ':id', 'target-state'],
    auth: 'bearer',
    roles: ['approver', 'operator'],
    access: 'read',
    port: 'approvals@1',
  },
  {
    id: 'approvals.decide',
    method: 'POST',
    segments: ['approvals', ':id', 'decide'],
    auth: 'bearer',
    roles: ['approver', 'operator'],
    access: 'write',
    port: 'approvals@1',
  },
  {
    id: 'operations.list',
    method: 'GET',
    segments: ['operations'],
    auth: 'bearer',
    roles: ['operator'],
    access: 'read',
    port: 'operations@1',
  },
  {
    id: 'operations.reconcile',
    method: 'POST',
    segments: ['operations', ':opKey', 'reconcile'],
    auth: 'bearer',
    roles: ['operator'],
    access: 'write',
    port: 'operations@1',
  },
  {
    id: 'audit.verify',
    method: 'GET',
    segments: ['audit', 'verify'],
    auth: 'bearer',
    roles: ['operator', 'approver'],
    access: 'read',
    port: 'audit@1',
  },
  {
    id: 'audit.anchor',
    method: 'GET',
    segments: ['audit', 'anchor'],
    auth: 'bearer',
    roles: ['operator', 'approver'],
    access: 'read',
    port: 'audit@1',
  },
  {
    id: 'audit.list',
    method: 'GET',
    segments: ['audit'],
    auth: 'bearer',
    roles: ['operator', 'approver'],
    access: 'read',
    port: 'audit@1',
  },
  {
    id: 'waiting.list',
    method: 'GET',
    segments: ['waiting'],
    auth: 'bearer',
    roles: ['operator', 'approver'],
    access: 'read',
  },
  {
    id: 'workspace.snapshot',
    method: 'GET',
    segments: ['workspace'],
    auth: 'bearer',
    roles: ['operator', 'approver'],
    access: 'read',
    port: 'workspace-ui@1',
  },
  {
    id: 'workspace.run',
    method: 'GET',
    segments: ['workspace', 'runs', ':id'],
    auth: 'bearer',
    roles: ['operator', 'approver'],
    access: 'read',
    port: 'workspace-ui@1',
  },
  {
    id: 'workspace.task_tree',
    method: 'GET',
    segments: ['workspace', 'tasks', ':id', 'tree'],
    auth: 'bearer',
    access: 'read',
    port: 'workspace-ui@1',
  },
  // events stream (tenant-scoped SSE with closed EVENT_STREAM_FIELDS projection)
  {
    id: 'events.stream',
    method: 'GET',
    segments: ['events', 'stream'],
    auth: 'bearer',
    roles: ['operator', 'approver'],
    access: 'read',
  },
  // artifacts@1
  {
    id: 'artifacts.list',
    method: 'GET',
    segments: ['artifacts'],
    auth: 'bearer',
    roles: ['operator', 'approver'],
    access: 'read',
    port: 'artifacts@1',
  },
  {
    id: 'artifacts.get',
    method: 'GET',
    segments: ['artifacts', ':id'],
    auth: 'bearer',
    roles: ['operator', 'approver'],
    access: 'read',
    port: 'artifacts@1',
  },
  {
    id: 'artifacts.content',
    method: 'GET',
    segments: ['artifacts', ':id', 'content'],
    auth: 'bearer',
    roles: ['operator', 'approver'],
    access: 'read',
    port: 'artifacts@1',
  },
  // goals@1
  {
    id: 'goals.list',
    method: 'GET',
    segments: ['goals'],
    auth: 'bearer',
    roles: ['operator', 'approver'],
    access: 'read',
    port: 'goals@1',
  },
  {
    id: 'goals.create',
    method: 'POST',
    segments: ['goals'],
    auth: 'bearer',
    roles: ['operator'],
    access: 'write',
    port: 'goals@1',
  },
  {
    id: 'goals.get',
    method: 'GET',
    segments: ['goals', ':id'],
    auth: 'bearer',
    roles: ['operator', 'approver'],
    access: 'read',
    port: 'goals@1',
  },
  // proposals@1
  {
    id: 'proposals.list',
    method: 'GET',
    segments: ['proposals'],
    auth: 'bearer',
    roles: ['operator', 'approver'],
    access: 'read',
    port: 'proposals@1',
  },
  {
    id: 'proposals.get',
    method: 'GET',
    segments: ['proposals', ':id'],
    auth: 'bearer',
    roles: ['operator', 'approver'],
    access: 'read',
    port: 'proposals@1',
  },
  {
    id: 'proposals.draft',
    method: 'POST',
    segments: ['proposals', 'draft'],
    auth: 'bearer',
    roles: ['operator'],
    access: 'write',
    port: 'proposals@1',
  },
  {
    id: 'proposals.reject',
    method: 'POST',
    segments: ['proposals', ':id', 'reject'],
    auth: 'bearer',
    roles: ['operator', 'approver'],
    access: 'write',
    port: 'proposals@1',
  },
  // releases@1 (`active` and `rollback` declared before `:id` so static segments win unambiguously)
  {
    id: 'releases.list',
    method: 'GET',
    segments: ['releases'],
    auth: 'bearer',
    roles: ['operator', 'approver'],
    access: 'read',
    port: 'releases@1',
  },
  {
    id: 'releases.active',
    method: 'GET',
    segments: ['releases', 'active'],
    auth: 'bearer',
    roles: ['operator', 'approver'],
    access: 'read',
    port: 'releases@1',
  },
  {
    id: 'releases.get',
    method: 'GET',
    segments: ['releases', ':id'],
    auth: 'bearer',
    roles: ['operator', 'approver'],
    access: 'read',
    port: 'releases@1',
  },
  {
    id: 'releases.create',
    method: 'POST',
    segments: ['releases'],
    auth: 'bearer',
    roles: ['operator'],
    access: 'write',
    port: 'releases@1',
  },
  {
    id: 'releases.rollback',
    method: 'POST',
    segments: ['releases', 'rollback'],
    auth: 'bearer',
    roles: ['operator'],
    access: 'write',
    port: 'releases@1',
  },
  {
    id: 'releases.evaluate',
    method: 'POST',
    segments: ['releases', ':id', 'evaluate'],
    auth: 'bearer',
    roles: ['operator'],
    access: 'write',
    port: 'releases@1',
  },
  {
    id: 'releases.promote',
    method: 'POST',
    segments: ['releases', ':id', 'promote'],
    auth: 'bearer',
    roles: ['operator', 'approver'],
    access: 'write',
    port: 'releases@1',
  },
  {
    id: 'releases.revoke',
    method: 'POST',
    segments: ['releases', ':id', 'revoke'],
    auth: 'bearer',
    roles: ['operator'],
    access: 'write',
    port: 'releases@1',
  },
  // evals@1 (operator-only: protects held-out eval suites and cases from client inspection)
  {
    id: 'evals.suites.list',
    method: 'GET',
    segments: ['evals', 'suites'],
    auth: 'bearer',
    roles: ['operator'],
    access: 'read',
    port: 'evals@1',
  },
  {
    id: 'evals.suites.configure',
    method: 'POST',
    segments: ['evals', 'suites', ':suite', 'configure'],
    auth: 'bearer',
    roles: ['operator'],
    access: 'write',
    port: 'evals@1',
  },
  {
    id: 'evals.cases.list',
    method: 'GET',
    segments: ['evals', 'suites', ':suite', 'cases'],
    auth: 'bearer',
    roles: ['operator'],
    access: 'read',
    port: 'evals@1',
  },
  {
    id: 'evals.capture',
    method: 'POST',
    segments: ['evals', 'capture'],
    auth: 'bearer',
    roles: ['operator'],
    access: 'write',
    port: 'evals@1',
  },
  {
    id: 'evals.suites.run',
    method: 'POST',
    segments: ['evals', 'suites', ':suite', 'run'],
    auth: 'bearer',
    roles: ['operator'],
    access: 'write',
    port: 'evals@1',
  },
  {
    id: 'evals.runs.get',
    method: 'GET',
    segments: ['evals', 'runs', ':id'],
    auth: 'bearer',
    roles: ['operator'],
    access: 'read',
    port: 'evals@1',
  },
  {
    id: 'evals.trial_cases.list',
    method: 'GET',
    segments: ['evals', 'suites', ':suite', 'trial-cases'],
    auth: 'bearer',
    roles: ['operator'],
    access: 'read',
    port: 'evals@1',
  },
  {
    id: 'evals.trial_cases.create',
    method: 'POST',
    segments: ['evals', 'suites', ':suite', 'trial-cases'],
    auth: 'bearer',
    roles: ['operator'],
    access: 'write',
    port: 'evals@1',
  },
  {
    id: 'evals.trial_runs.start',
    method: 'POST',
    segments: ['evals', 'suites', ':suite', 'trial-runs'],
    auth: 'bearer',
    roles: ['operator'],
    access: 'write',
    port: 'evals@1',
  },
  {
    id: 'evals.trial_runs.cancel',
    method: 'POST',
    segments: ['evals', 'runs', ':id', 'cancel'],
    auth: 'bearer',
    roles: ['operator'],
    access: 'write',
    port: 'evals@1',
  },
  // diagnostics@1
  {
    id: 'diagnostics.runs.list',
    method: 'GET',
    segments: ['diagnostics', 'runs'],
    auth: 'bearer',
    roles: ['operator', 'approver'],
    access: 'read',
    port: 'diagnostics@1',
  },
  {
    id: 'diagnostics.runs.get',
    method: 'GET',
    segments: ['diagnostics', 'runs', ':id'],
    auth: 'bearer',
    roles: ['operator', 'approver'],
    access: 'read',
    port: 'diagnostics@1',
  },
  {
    id: 'diagnostics.reports.get',
    method: 'GET',
    segments: ['diagnostics', 'reports'],
    auth: 'bearer',
    roles: ['operator', 'approver'],
    access: 'read',
    port: 'diagnostics@1',
  },
  {
    id: 'diagnostics.feedback.create',
    method: 'POST',
    segments: ['diagnostics', 'feedback'],
    auth: 'bearer',
    access: 'write',
    port: 'diagnostics@1',
  },
  {
    id: 'diagnostics.sessions.list',
    method: 'GET',
    segments: ['diagnostics', 'sessions'],
    auth: 'bearer',
    roles: ['operator', 'approver'],
    access: 'read',
    port: 'diagnostics@1',
  },
  {
    id: 'diagnostics.sessions.get',
    method: 'GET',
    segments: ['diagnostics', 'sessions', ':id'],
    auth: 'bearer',
    roles: ['operator', 'approver'],
    access: 'read',
    port: 'diagnostics@1',
  },
  {
    id: 'diagnostics.defect_definitions.list',
    method: 'GET',
    segments: ['diagnostics', 'defect-definitions'],
    auth: 'bearer',
    roles: ['operator', 'approver'],
    access: 'read',
    port: 'diagnostics@1',
  },
  {
    id: 'diagnostics.defect_definitions.register',
    method: 'POST',
    segments: ['diagnostics', 'defect-definitions'],
    auth: 'bearer',
    roles: ['operator'],
    access: 'write',
    port: 'diagnostics@1',
  },
  {
    id: 'diagnostics.defects.list',
    method: 'GET',
    segments: ['diagnostics', 'defects'],
    auth: 'bearer',
    roles: ['operator', 'approver'],
    access: 'read',
    port: 'diagnostics@1',
  },
  {
    id: 'diagnostics.defects.tag',
    method: 'POST',
    segments: ['diagnostics', 'defects'],
    auth: 'bearer',
    roles: ['operator', 'approver'],
    access: 'write',
    port: 'diagnostics@1',
  },
  // blackboard@1 (operator-only: inspect active worker path leases)
  {
    id: 'blackboard.leases.list',
    method: 'GET',
    segments: ['blackboard', 'leases'],
    auth: 'bearer',
    roles: ['operator'],
    access: 'read',
    port: 'blackboard@1',
  },
  // memory@1
  {
    id: 'memory.claims.list',
    method: 'GET',
    segments: ['memory', 'claims'],
    auth: 'bearer',
    roles: ['operator', 'approver'],
    access: 'read',
    port: 'memory@1',
  },
  {
    id: 'memory.claims.get',
    method: 'GET',
    segments: ['memory', 'claims', ':id'],
    auth: 'bearer',
    roles: ['operator', 'approver'],
    access: 'read',
    port: 'memory@1',
  },
  {
    id: 'memory.claims.verify',
    method: 'POST',
    segments: ['memory', 'claims', ':id', 'verify'],
    auth: 'bearer',
    roles: ['operator', 'approver'],
    access: 'write',
    port: 'memory@1',
  },
  {
    id: 'memory.claims.invalidate',
    method: 'POST',
    segments: ['memory', 'claims', ':id', 'invalidate'],
    auth: 'bearer',
    roles: ['operator', 'approver'],
    access: 'write',
    port: 'memory@1',
  },
  // budget@1
  {
    id: 'budget.kill_switch.get',
    method: 'GET',
    segments: ['budget', 'kill-switch'],
    auth: 'bearer',
    roles: ['operator', 'approver'],
    access: 'read',
    port: 'budget@1',
  },
  {
    id: 'budget.kill_switch.set',
    method: 'POST',
    segments: ['budget', 'kill-switch'],
    auth: 'bearer',
    roles: ['operator'],
    access: 'write',
    port: 'budget@1',
  },
  {
    id: 'budget.scope.get',
    method: 'GET',
    segments: ['budget', 'scopes', ':scopeId'],
    auth: 'bearer',
    roles: ['operator', 'approver'],
    access: 'read',
    port: 'budget@1',
  },
  // retention (per-tenant archival pruning across tasks, feedback, evals, and events)
  {
    id: 'retention.prune',
    method: 'POST',
    segments: ['retention', 'prune'],
    auth: 'bearer',
    roles: ['operator'],
    access: 'write',
  },
]);

/** Closed set of HTTP/domain error codes emitted by `@nsym/server`. */
export const SERVER_ERROR_CODES: ReadonlySet<string> = new Set([
  'APPROVAL_EXPIRED',
  'APPROVAL_NOT_FOUND',
  'APPROVAL_NOT_PENDING',
  'APPROVAL_STALE',
  'APPROVAL_TARGET_STATE_CHANGED',
  'ARTIFACT_NOT_FOUND',
  'ARTIFACT_TOO_LARGE',
  'AUDIT_CHAIN_INVALID',
  'BUDGET_SCOPE_NOT_FOUND',
  'CAPTURE_NOT_ALLOWED',
  'CAS_CONFLICT',
  'DEFECT_NOT_DEFINED',
  'EVAL_AGENT_DEF_MISMATCH',
  'EVAL_CAPTURE_NOT_ALLOWED',
  'EVAL_GATE_REQUIRED',
  'EVAL_RUN_NOT_FOUND',
  'EVAL_SUITE_HELD_OUT_IMMUTABLE',
  'EVAL_SUITE_IS_TRIAL',
  'EVAL_SUITE_LOCKED',
  'EVAL_SUITE_NOT_TRIAL',
  'EVAL_TRIAL_BUDGET_REQUIRED',
  'EVAL_TRIAL_EVIDENCE_UNAVAILABLE',
  'EVAL_TRIAL_NOT_CAPTURABLE',
  'FORBIDDEN',
  'GOAL_NOT_FOUND',
  'IDENTITY_PROVIDER_UNAVAILABLE',
  'INTAKE_REJECTED',
  'INTERNAL_ERROR',
  'INVALID_ANCHOR',
  'INVALID_APPROVAL_REQUEST',
  'INVALID_CAPTURE',
  'INVALID_CURSOR',
  'INVALID_DECISION',
  'INVALID_DEFECT',
  'INVALID_DEFECT_DEFINITION',
  'INVALID_EVAL_CAPTURE',
  'INVALID_EVAL_SUITE',
  'INVALID_EVAL_TRIAL',
  'INVALID_FEEDBACK',
  'INVALID_GOAL',
  'INVALID_JSON',
  'INVALID_KILL_SWITCH',
  'INVALID_PROPOSAL',
  'INVALID_RECONCILE_STATUS',
  'INVALID_RELEASE',
  'INVALID_REPORT_GROUPING',
  'INVALID_RETENTION',
  'INVALID_SESSION_ID',
  'INVALID_TASK',
  'INVALID_TASK_INPUT',
  'INVALID_URL',
  'INVALID_WEBHOOK_EVENT_ID',
  'INVALID_WORKER_ROLE',
  'MEMORY_CLAIM_NOT_FOUND',
  'MISSING_EVENT_ID',
  'NOT_FOUND',
  'OPERATION_ALREADY_TERMINAL',
  'OPERATION_NOT_FOUND',
  'PAYLOAD_TOO_LARGE',
  'PORT_UNAVAILABLE',
  'PROPOSAL_CAPTURE_NOT_ALLOWED',
  'PROPOSAL_CLAIM_LOST',
  'PROPOSAL_CLOSED',
  'PROPOSAL_DRAFT_CONTAINS_SECRET',
  'PROPOSAL_DRAFT_INVALID',
  'PROPOSAL_DRAFT_TOO_LONG',
  'PROPOSAL_DRAFT_TRUNCATED',
  'PROPOSAL_DRAFT_UNCHANGED',
  'PROPOSAL_EXECUTOR_UNSUPPORTED',
  'PROPOSAL_HELD_OUT_SUITE_REQUIRED',
  'PROPOSAL_INPUT_TOO_LARGE',
  'PROPOSAL_MODE_NOT_LIVE',
  'PROPOSAL_NO_ACTIVE_DEFINITION',
  'PROPOSAL_NO_CORRECTIONS',
  'PROPOSAL_NOT_FOUND',
  'PROPOSAL_RELEASE_REVOKED',
  'PROPOSAL_SUPERSEDED',
  'RATE_LIMITED',
  'RELEASE_GATE_BLOCKED',
  'RELEASE_NOT_FOUND',
  'RESTORE_MODE_BLOCKED',
  'ROLLBACK_TARGET_INELIGIBLE',
  'RUN_NOT_FOUND',
  'SELF_APPROVAL_FORBIDDEN',
  'SERVER_OVERLOADED',
  'SESSION_NOT_FOUND',
  'SESSION_OWNER_MISMATCH',
  'STREAM_LIMIT_REACHED',
  'TASK_ACTOR_MISMATCH',
  'TASK_NOT_FOUND',
  'UNAUTHORIZED',
  'UNKNOWN_WEBHOOK_SOURCE',
  'WEBHOOK_REPLAY',
  'WEBHOOK_REPLAY_RECORD_FULL',
  'WEBHOOK_SIGNATURE_INVALID',
  'WEBHOOK_TIMESTAMP_EXPIRED',
  'WEBHOOK_TIMESTAMP_INVALID',
  'WORKER_ROLE_NOT_CREATABLE',
]);

/**
 * Closed allowlist of scalar payload fields forwarded over `GET /events/stream` for each declared
 * event type. Event types absent from this table send their envelope alone; non-scalar values and
 * free-text fields (such as `reason`, `outcome`, or `errorMessage`) are never streamed.
 */
export const EVENT_STREAM_FIELDS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  'task.changed': Object.freeze(['taskId', 'status', 'runId', 'haltCode', 'goalId', 'scopeId', 'workerRole', 'evalRunId']),
  'signal.resolved': Object.freeze(['kind', 'ref', 'taskId', 'byClock']),
  'budget.exceeded': Object.freeze(['scopeId', 'usedTokens', 'usedCostUsd']),
  'kill_switch.changed': Object.freeze(['enabled']),
  'eval.completed': Object.freeze([
    'evalRunId',
    'suite',
    'cases',
    'passRate',
    'passAllRate',
    'regressed',
    'fixed',
    'trial',
  ]),
  'model.called': Object.freeze([
    'taskId',
    'runId',
    'modelId',
    'inputTokens',
    'outputTokens',
    'costUsd',
    'status',
    'step',
    'durationMs',
  ]),
  'blackboard.changed': Object.freeze(['resourceScope', 'holderRunId', 'action']),
});

export interface MatchedRoute {
  readonly policy: ServerRoutePolicy;
  readonly params: Readonly<Record<string, string>>;
}

/** Matches an incoming `(method, segments)` pair against `SERVER_ROUTES`, or returns `undefined`. */
export function matchRoutePolicy(method: string, segments: readonly string[]): MatchedRoute | undefined {
  for (const policy of SERVER_ROUTES) {
    if (policy.method !== method || policy.segments.length !== segments.length) continue;
    const params: Record<string, string> = {};
    let matched = true;
    for (let i = 0; i < policy.segments.length; i++) {
      const expected = policy.segments[i]!;
      const actual = segments[i]!;
      if (expected.startsWith(':')) {
        params[expected.slice(1)] = actual;
      } else if (expected !== actual) {
        matched = false;
        break;
      }
    }
    if (matched) return { policy, params };
  }
  return undefined;
}
