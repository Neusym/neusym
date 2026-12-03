/**
 * How a route authenticates: none (`public`: health probes), a signed webhook, a Bearer principal, or
 * the scrape token of its own that `GET /metrics` takes (`metrics_token`).
 */
export type RouteAuthMode = 'public' | 'webhook_hmac' | 'bearer' | 'metrics_token';
export type RouteAccess = 'read' | 'write';
/**
 * `operator`, `approver` and `client` act in the principal's own tenant. `platform_admin` is not a
 * tenant role: it is for the routes that act on the whole process (draining its workers, reloading
 * its workspace), which no tenant's operator may reach when one server serves several tenants.
 */
export type RouteRole = 'platform_admin' | 'operator' | 'approver' | 'client';

export interface ServerRoutePolicy {
  readonly id:
    | 'health'
    | 'livez'
    | 'readyz'
    | 'metrics'
    | 'admin.reload'
    | 'webhooks.receive'
    | 'tasks.list'
    | 'tasks.create'
    | 'tasks.get'
    | 'tasks.run'
    | 'tasks.cancel'
    | 'workers.run_pending'
    | 'workers.drain'
    | 'workers.queues'
    | 'approvals.list'
    | 'approvals.get'
    | 'approvals.target_state'
    | 'approvals.decide'
    | 'operations.list'
    | 'operations.sweep_unknown'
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
    | 'proposals.route_defects'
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
    | 'releases.canary.start'
    | 'releases.canary.get'
    | 'releases.canary.abort'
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
    | 'blackboard.contracts.list'
    | 'blackboard.notes.list'
    | 'memory.claims.list'
    | 'memory.claims.get'
    | 'memory.claims.verify'
    | 'memory.claims.invalidate'
    | 'budget.kill_switch.get'
    | 'budget.kill_switch.set'
    | 'budget.scope.get'
    | 'budget.scope.set'
    | 'budget.attempts.reserve'
    | 'budget.attempts.settle'
    | 'budget.attempts.uncertain'
    | 'budget.attempts.release'
    | 'grants.list'
    | 'grants.issue'
    | 'grants.revoke'
    | 'grants.standing_seals.issue'
    | 'grants.standing_seals.revoke'
    | 'scopes.list'
    | 'scopes.grant'
    | 'scopes.revoke'
    | 'plans.list'
    | 'plans.create'
    | 'plans.get'
    | 'plans.revise'
    | 'plans.status'
    | 'delegations.list'
    | 'delegations.batches.spawn'
    | 'delegations.disputes.list'
    | 'delegations.disputes.resolve'
    | 'agent_defs.list'
    | 'agent_defs.register'
    | 'skills.list'
    | 'skills.register'
    | 'rules.list'
    | 'rules.register'
    | 'model_routes.list'
    | 'model_routes.register'
    | 'working_states.get'
    | 'working_states.update'
    | 'convergence.get'
    | 'convergence.reset'
    | 'reviews.list'
    | 'reviews.request'
    | 'reviews.get'
    | 'reviews.resolve'
    | 'reversibility.policies.list'
    | 'reversibility.policies.upsert'
    | 'constraints.list'
    | 'constraints.register'
    | 'constraints.activate'
    | 'sagas.list'
    | 'sagas.resume_stalled'
    | 'sagas.get'
    | 'sagas.compensate'
    | 'a2a.agent_card'
    | 'a2a.rpc'
    | 'events.ingest'
    | 'event_routes.list'
    | 'event_routes.register'
    | 'event_routes.remove'
    | 'event_routes.decisions.list'
    | 'retention.prune';
  readonly method: 'GET' | 'POST';
  /** Path template segments; `:param` matches any single non-empty segment. */
  readonly segments: readonly string[];
  readonly auth: RouteAuthMode;
  /** Empty / omitted means any authenticated principal for `bearer` routes. */
  readonly roles?: readonly RouteRole[];
  /**
   * Optional fine-grained permissions granting access when a principal carries scoped
   * `permissions` (when omitted, derived deterministically via `deriveRoutePermission`).
   */
  readonly requiredPermissions?: readonly string[];
  readonly access: RouteAccess;
  readonly port?: string;
}

/**
 * Canonical fine-grained permission for a server route (e.g. `approvals.decide` -> `approvals:decide`,
 * `tasks.list` -> `tasks:read`, `releases.promote` -> `releases:promote`). Only a read route folds
 * into `<domain>:read`: a write route whose id ends in a read word (`plans.status`, which sets a
 * plan's status) gets a permission of its own (`plans:status`), so a read-only token cannot use it.
 */
export function deriveRoutePermission(policy: Pick<ServerRoutePolicy, 'id' | 'access'>): string {
  const [domain, ...rest] = policy.id.split('.');
  if (!domain) return '*';
  const last = rest[rest.length - 1];
  if (
    policy.access === 'read' &&
    (last === 'list' || last === 'get' || last === 'content' || last === 'active' || last === 'status')
  ) {
    return `${domain}:read`;
  }
  if (rest.length === 0) {
    return `${domain}:${policy.access}`;
  }
  return `${domain}:${rest.join('_')}`;
}

export function principalHasPermission(
  grantedPermissions: readonly string[],
  requiredPermission: string
): boolean {
  const [reqDomain] = requiredPermission.split(':');
  for (const raw of grantedPermissions) {
    const p = raw.trim();
    if (p === '*' || p === requiredPermission) return true;
    if (reqDomain && p === `${reqDomain}:*`) return true;
  }
  return false;
}

export const SERVER_ROUTES: readonly ServerRoutePolicy[] = Object.freeze([
  { id: 'health', method: 'GET', segments: ['health'], auth: 'public', access: 'read' },
  { id: 'livez', method: 'GET', segments: ['livez'], auth: 'public', access: 'read' },
  { id: 'readyz', method: 'GET', segments: ['readyz'], auth: 'public', access: 'read' },
  { id: 'metrics', method: 'GET', segments: ['metrics'], auth: 'metrics_token', access: 'read' },
  {
    id: 'webhooks.receive',
    method: 'POST',
    segments: ['webhooks', ':source'],
    auth: 'webhook_hmac',
    access: 'write',
    port: 'intake@1',
  },
  { id: 'tasks.list', method: 'GET', segments: ['tasks'], auth: 'bearer', access: 'read', port: 'tasks@1' },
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
    id: 'tasks.cancel',
    method: 'POST',
    segments: ['tasks', ':id', 'cancel'],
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
  // Stops this process leasing jobs for every tenant, so it is a platform admin's, not an operator's.
  {
    id: 'workers.drain',
    method: 'POST',
    segments: ['workers', 'drain'],
    auth: 'bearer',
    roles: ['platform_admin'],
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
    id: 'operations.sweep_unknown',
    method: 'POST',
    segments: ['operations', 'sweep-unknown'],
    auth: 'bearer',
    roles: ['operator'],
    access: 'write',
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
  {
    id: 'events.ingest',
    method: 'POST',
    segments: ['events', 'ingest'],
    auth: 'bearer',
    roles: ['operator'],
    access: 'write',
    port: 'intake@1',
  },
  // event-router@1 (`decisions` declared before any dynamic segment)
  {
    id: 'event_routes.decisions.list',
    method: 'GET',
    segments: ['event-routes', 'decisions'],
    auth: 'bearer',
    roles: ['operator', 'approver'],
    access: 'read',
    port: 'event-router@1',
  },
  {
    id: 'event_routes.list',
    method: 'GET',
    segments: ['event-routes'],
    auth: 'bearer',
    roles: ['operator', 'approver'],
    access: 'read',
    port: 'event-router@1',
  },
  {
    id: 'event_routes.register',
    method: 'POST',
    segments: ['event-routes'],
    auth: 'bearer',
    roles: ['operator'],
    access: 'write',
    port: 'event-router@1',
  },
  {
    id: 'event_routes.remove',
    method: 'POST',
    segments: ['event-routes', ':id', 'remove'],
    auth: 'bearer',
    roles: ['operator'],
    access: 'write',
    port: 'event-router@1',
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
  // Declared before `:id` so the static segment wins.
  {
    id: 'proposals.route_defects',
    method: 'GET',
    segments: ['proposals', 'route-defects'],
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
  // Canaries: started on a release by id; read and stopped by release name.
  {
    id: 'releases.canary.start',
    method: 'POST',
    segments: ['releases', ':id', 'canary'],
    auth: 'bearer',
    roles: ['operator'],
    access: 'write',
    port: 'releases@1',
  },
  {
    id: 'releases.canary.get',
    method: 'GET',
    segments: ['releases', ':name', 'canary'],
    auth: 'bearer',
    roles: ['operator', 'approver'],
    access: 'read',
    port: 'releases@1',
  },
  {
    id: 'releases.canary.abort',
    method: 'POST',
    segments: ['releases', ':name', 'canary', 'abort'],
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
  // blackboard@1 (operator/approver: inspect active worker path leases, frozen contracts & discovery notes)
  {
    id: 'blackboard.leases.list',
    method: 'GET',
    segments: ['blackboard', 'leases'],
    auth: 'bearer',
    roles: ['operator'],
    access: 'read',
    port: 'blackboard@1',
  },
  {
    id: 'blackboard.contracts.list',
    method: 'GET',
    segments: ['blackboard', 'contracts'],
    auth: 'bearer',
    roles: ['operator', 'approver'],
    access: 'read',
    port: 'blackboard@1',
  },
  {
    id: 'blackboard.notes.list',
    method: 'GET',
    segments: ['blackboard', 'notes'],
    auth: 'bearer',
    roles: ['operator', 'approver'],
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
  {
    id: 'budget.scope.set',
    method: 'POST',
    segments: ['budget', 'scopes', ':scopeId'],
    auth: 'bearer',
    roles: ['operator'],
    access: 'write',
    port: 'budget@1',
  },
  {
    id: 'budget.attempts.reserve',
    method: 'POST',
    segments: ['budget', 'attempts', 'reserve'],
    auth: 'bearer',
    roles: ['operator'],
    access: 'write',
    port: 'budget@1',
  },
  {
    id: 'budget.attempts.settle',
    method: 'POST',
    segments: ['budget', 'attempts', ':attemptId', 'settle'],
    auth: 'bearer',
    roles: ['operator'],
    access: 'write',
    port: 'budget@1',
  },
  {
    id: 'budget.attempts.uncertain',
    method: 'POST',
    segments: ['budget', 'attempts', ':attemptId', 'uncertain'],
    auth: 'bearer',
    roles: ['operator'],
    access: 'write',
    port: 'budget@1',
  },
  {
    id: 'budget.attempts.release',
    method: 'POST',
    segments: ['budget', 'attempts', ':attemptId', 'release'],
    auth: 'bearer',
    roles: ['operator'],
    access: 'write',
    port: 'budget@1',
  },
  // grants@1
  {
    id: 'grants.list',
    method: 'GET',
    segments: ['grants'],
    auth: 'bearer',
    roles: ['operator', 'approver'],
    access: 'read',
    port: 'grants@1',
  },
  {
    id: 'grants.issue',
    method: 'POST',
    segments: ['grants'],
    auth: 'bearer',
    roles: ['operator'],
    access: 'write',
    port: 'grants@1',
  },
  {
    id: 'grants.standing_seals.issue',
    method: 'POST',
    segments: ['grants', 'standing-seals'],
    auth: 'bearer',
    roles: ['operator'],
    access: 'write',
    port: 'grants@1',
  },
  {
    id: 'grants.standing_seals.revoke',
    method: 'POST',
    segments: ['grants', 'standing-seals', ':id', 'revoke'],
    auth: 'bearer',
    roles: ['operator'],
    access: 'write',
    port: 'grants@1',
  },
  {
    id: 'grants.revoke',
    method: 'POST',
    segments: ['grants', ':id', 'revoke'],
    auth: 'bearer',
    roles: ['operator'],
    access: 'write',
    port: 'grants@1',
  },
  // scopes@1
  {
    id: 'scopes.list',
    method: 'GET',
    segments: ['scopes'],
    auth: 'bearer',
    roles: ['operator'],
    access: 'read',
    port: 'scopes@1',
  },
  {
    id: 'scopes.grant',
    method: 'POST',
    segments: ['scopes'],
    auth: 'bearer',
    roles: ['operator'],
    access: 'write',
    port: 'scopes@1',
  },
  {
    id: 'scopes.revoke',
    method: 'POST',
    segments: ['scopes', ':id', 'revoke'],
    auth: 'bearer',
    roles: ['operator'],
    access: 'write',
    port: 'scopes@1',
  },
  // planner@1
  {
    id: 'plans.list',
    method: 'GET',
    segments: ['plans'],
    auth: 'bearer',
    roles: ['operator', 'approver'],
    access: 'read',
    port: 'planner@1',
  },
  {
    id: 'plans.create',
    method: 'POST',
    segments: ['plans'],
    auth: 'bearer',
    roles: ['operator'],
    access: 'write',
    port: 'planner@1',
  },
  {
    id: 'plans.get',
    method: 'GET',
    segments: ['plans', ':id'],
    auth: 'bearer',
    roles: ['operator', 'approver'],
    access: 'read',
    port: 'planner@1',
  },
  {
    id: 'plans.revise',
    method: 'POST',
    segments: ['plans', ':id', 'revise'],
    auth: 'bearer',
    roles: ['operator'],
    access: 'write',
    port: 'planner@1',
  },
  {
    id: 'plans.status',
    method: 'POST',
    segments: ['plans', ':id', 'status'],
    auth: 'bearer',
    roles: ['operator'],
    access: 'write',
    port: 'planner@1',
  },
  // delegation@1
  {
    id: 'delegations.list',
    method: 'GET',
    segments: ['delegations'],
    auth: 'bearer',
    roles: ['operator'],
    access: 'read',
    port: 'delegation@1',
  },
  {
    id: 'delegations.batches.spawn',
    method: 'POST',
    segments: ['delegations', 'batches'],
    auth: 'bearer',
    roles: ['operator'],
    access: 'write',
    port: 'delegation@1',
  },
  {
    id: 'delegations.disputes.list',
    method: 'GET',
    segments: ['delegations', 'disputes'],
    auth: 'bearer',
    roles: ['operator'],
    access: 'read',
    port: 'delegation@1',
  },
  {
    id: 'delegations.disputes.resolve',
    method: 'POST',
    segments: ['delegations', 'disputes', ':id', 'resolve'],
    auth: 'bearer',
    roles: ['operator', 'approver'],
    access: 'write',
    port: 'delegation@1',
  },
  // versioned targets (executor@1, skills@1, rules@1, model-router@1)
  {
    id: 'agent_defs.list',
    method: 'GET',
    segments: ['agent-defs'],
    auth: 'bearer',
    roles: ['operator', 'approver'],
    access: 'read',
    port: 'executor@1',
  },
  {
    id: 'agent_defs.register',
    method: 'POST',
    segments: ['agent-defs'],
    auth: 'bearer',
    roles: ['operator'],
    access: 'write',
    port: 'executor@1',
  },
  {
    id: 'skills.list',
    method: 'GET',
    segments: ['skills'],
    auth: 'bearer',
    roles: ['operator', 'approver'],
    access: 'read',
    port: 'skills@1',
  },
  {
    id: 'skills.register',
    method: 'POST',
    segments: ['skills'],
    auth: 'bearer',
    roles: ['operator'],
    access: 'write',
    port: 'skills@1',
  },
  {
    id: 'rules.list',
    method: 'GET',
    segments: ['rules'],
    auth: 'bearer',
    roles: ['operator', 'approver'],
    access: 'read',
    port: 'rules@1',
  },
  {
    id: 'rules.register',
    method: 'POST',
    segments: ['rules'],
    auth: 'bearer',
    roles: ['operator'],
    access: 'write',
    port: 'rules@1',
  },
  {
    id: 'model_routes.list',
    method: 'GET',
    segments: ['model-routes'],
    auth: 'bearer',
    roles: ['operator', 'approver'],
    access: 'read',
    port: 'model-router@1',
  },
  {
    id: 'model_routes.register',
    method: 'POST',
    segments: ['model-routes'],
    auth: 'bearer',
    roles: ['operator'],
    access: 'write',
    port: 'model-router@1',
  },
  // working-state@1
  {
    id: 'working_states.get',
    method: 'GET',
    segments: ['working-states', ':scopeId'],
    auth: 'bearer',
    roles: ['operator', 'approver'],
    access: 'read',
    port: 'working-state@1',
  },
  {
    id: 'working_states.update',
    method: 'POST',
    segments: ['working-states', ':scopeId'],
    auth: 'bearer',
    roles: ['operator'],
    access: 'write',
    port: 'working-state@1',
  },
  // convergence@1
  {
    id: 'convergence.get',
    method: 'GET',
    segments: ['convergence', ':scopeId'],
    auth: 'bearer',
    roles: ['operator', 'approver'],
    access: 'read',
    port: 'convergence@1',
  },
  {
    id: 'convergence.reset',
    method: 'POST',
    segments: ['convergence', ':scopeId', 'reset'],
    auth: 'bearer',
    roles: ['operator'],
    access: 'write',
    port: 'convergence@1',
  },
  // review@1
  {
    id: 'reviews.list',
    method: 'GET',
    segments: ['reviews'],
    auth: 'bearer',
    roles: ['operator', 'approver'],
    access: 'read',
    port: 'review@1',
  },
  {
    id: 'reviews.request',
    method: 'POST',
    segments: ['reviews'],
    auth: 'bearer',
    roles: ['operator'],
    access: 'write',
    port: 'review@1',
  },
  {
    id: 'reviews.get',
    method: 'GET',
    segments: ['reviews', ':id'],
    auth: 'bearer',
    roles: ['operator', 'approver'],
    access: 'read',
    port: 'review@1',
  },
  {
    id: 'reviews.resolve',
    method: 'POST',
    segments: ['reviews', ':id', 'resolve'],
    auth: 'bearer',
    roles: ['operator', 'approver'],
    access: 'write',
    port: 'review@1',
  },
  // reversibility@1
  {
    id: 'reversibility.policies.list',
    method: 'GET',
    segments: ['reversibility', 'policies'],
    auth: 'bearer',
    roles: ['operator', 'approver'],
    access: 'read',
    port: 'reversibility@1',
  },
  {
    id: 'reversibility.policies.upsert',
    method: 'POST',
    segments: ['reversibility', 'policies'],
    auth: 'bearer',
    roles: ['operator'],
    access: 'write',
    port: 'reversibility@1',
  },
  // constraints@1
  {
    id: 'constraints.list',
    method: 'GET',
    segments: ['constraints'],
    auth: 'bearer',
    roles: ['operator', 'approver'],
    access: 'read',
    port: 'constraints@1',
  },
  {
    id: 'constraints.register',
    method: 'POST',
    segments: ['constraints'],
    auth: 'bearer',
    roles: ['operator'],
    access: 'write',
    port: 'constraints@1',
  },
  {
    id: 'constraints.activate',
    method: 'POST',
    segments: ['constraints', 'activate'],
    auth: 'bearer',
    roles: ['operator'],
    access: 'write',
    port: 'constraints@1',
  },
  // saga@1 (durable compensating transactions)
  {
    id: 'sagas.list',
    method: 'GET',
    segments: ['sagas'],
    auth: 'bearer',
    roles: ['operator', 'approver'],
    access: 'read',
    port: 'saga@1',
  },
  {
    id: 'sagas.resume_stalled',
    method: 'POST',
    segments: ['sagas', 'resume-stalled'],
    auth: 'bearer',
    roles: ['operator'],
    access: 'write',
    port: 'saga@1',
  },
  {
    id: 'sagas.get',
    method: 'GET',
    segments: ['sagas', ':id'],
    auth: 'bearer',
    roles: ['operator', 'approver'],
    access: 'read',
    port: 'saga@1',
  },
  {
    id: 'sagas.compensate',
    method: 'POST',
    segments: ['sagas', ':id', 'compensate'],
    auth: 'bearer',
    roles: ['operator'],
    access: 'write',
    port: 'saga@1',
  },
  // a2a@1 (A2A v1.0 Agent Card discovery and JSON-RPC 2.0 endpoint)
  {
    id: 'a2a.agent_card',
    method: 'GET',
    segments: ['.well-known', 'agent-card.json'],
    auth: 'bearer',
    roles: ['operator', 'approver'],
    access: 'read',
    port: 'a2a@1',
  },
  {
    id: 'a2a.rpc',
    method: 'POST',
    segments: ['a2a', 'v1', 'rpc'],
    auth: 'bearer',
    roles: ['operator'],
    access: 'write',
    port: 'a2a@1',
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
  // admin control plane (zero-downtime workspace reload via KernelSupervisor); the reload swaps the
  // workspace every tenant runs on, so it is a platform admin's.
  {
    id: 'admin.reload',
    method: 'POST',
    segments: ['admin', 'reload'],
    auth: 'bearer',
    roles: ['platform_admin'],
    access: 'write',
    requiredPermissions: ['admin:reload'],
  },
]);

/** Closed set of HTTP/domain error codes emitted by `@neusym/server`. */
export const SERVER_ERROR_CODES: ReadonlySet<string> = new Set([
  'A2A_BUDGET_BLOCKED',
  'A2A_CARD_HASH_MISMATCH',
  'A2A_EXCHANGE_NOT_FOUND',
  'A2A_INBOUND_DISABLED',
  'A2A_INVALID_REQUEST',
  'A2A_PEER_UNKNOWN',
  'A2A_TASK_NOT_FOUND',
  'APPROVAL_EXPIRED',
  'APPROVAL_NOT_FOUND',
  'APPROVAL_NOT_PENDING',
  'APPROVAL_STALE',
  'APPROVAL_TARGET_STATE_CHANGED',
  'ARBITER_MISMATCH',
  'ARBITER_REQUIRED',
  'ARTIFACT_NOT_FOUND',
  'ARTIFACT_TOO_LARGE',
  'ATTEMPT_NOT_FOUND',
  'AUDIT_CHAIN_INVALID',
  'BUDGET_COST_EXCEEDED',
  'BUDGET_COST_UNPRICED',
  'BUDGET_DURATION_EXCEEDED',
  'BUDGET_RESERVATION_REFUSED',
  'BUDGET_SCOPE_NOT_FOUND',
  'BUDGET_TOKENS_EXCEEDED',
  'BUDGET_VELOCITY_EXCEEDED',
  'CAPTURE_NOT_ALLOWED',
  'CANARY_APPROVAL_REQUIRED',
  'CANARY_NOT_ACTIVE',
  'CAS_CONFLICT',
  'CONVERGENCE_NOT_FOUND',
  'DEFECT_NOT_DEFINED',
  'DELEGATION_DENIED',
  'DISPUTE_ALREADY_RESOLVED',
  'DISPUTE_NOT_FOUND',
  'EVENT_ROUTE_NOT_FOUND',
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
  'FENCE_STALE',
  'FENCE_UNVERIFIABLE',
  'FORBIDDEN',
  'GOAL_CANCELLED',
  'GOAL_NOT_FOUND',
  'GRANT_NOT_FOUND',
  'IDENTITY_PROVIDER_UNAVAILABLE',
  'INSUFFICIENT_PERMISSIONS',
  'INTAKE_REJECTED',
  'INTERNAL_ERROR',
  'INVALID_AGENT_DEF',
  'INVALID_ANCHOR',
  'INVALID_APPROVAL_REQUEST',
  'INVALID_BUDGET',
  'INVALID_CAPTURE',
  'INVALID_CONSTRAINT_SET',
  'INVALID_CURSOR',
  'INVALID_DECISION',
  'INVALID_DEFECT',
  'INVALID_DEFECT_DEFINITION',
  'INVALID_DELEGATION',
  'INVALID_DELEGATION_BATCH',
  'INVALID_DISPUTE',
  'INVALID_DISPUTE_CHOICE',
  'INVALID_EVAL_CAPTURE',
  'INVALID_EVAL_SUITE',
  'INVALID_EVAL_TRIAL',
  'INVALID_EVENT',
  'INVALID_EVENT_ROUTE',
  'INVALID_FEEDBACK',
  'INVALID_GOAL',
  'INVALID_GRANT',
  'INVALID_JSON',
  'INVALID_KILL_SWITCH',
  'INVALID_MODEL_ROUTE',
  'INVALID_PLAN',
  'INVALID_PLAN_CYCLE',
  'INVALID_PLAN_DEPENDENCY',
  'INVALID_PROCEDURE_INPUT',
  'INVALID_PROPOSAL',
  'INVALID_RECONCILE_STATUS',
  'INVALID_RELEASE',
  'INVALID_REPORT_GROUPING',
  'INVALID_RETENTION',
  'INVALID_REVERSIBILITY_POLICY',
  'INVALID_REVIEW',
  'INVALID_RULE_TABLE',
  'INVALID_SCOPE',
  'INVALID_SESSION_ID',
  'INVALID_SKILL',
  'INVALID_STANDING_SEAL',
  'INVALID_STEP_CONDITION',
  'INVALID_STEP_REFERENCE',
  'INVALID_STEP_RETRY',
  'INVALID_TASK',
  'INVALID_TASK_INPUT',
  'INVALID_URL',
  'INVALID_WEBHOOK_EVENT_ID',
  'INVALID_WORKER_ROLE',
  'INVALID_WORKING_STATE',
  'KERNEL_STOPPED',
  'KILL_SWITCH_ACTIVE',
  'MAX_SUBTASKS_EXCEEDED',
  'MEMORY_CLAIM_NOT_FOUND',
  'MISSING_EVENT_ID',
  'NOT_FOUND',
  'OPERATION_ALREADY_TERMINAL',
  'OPERATION_NOT_FOUND',
  'PARENT_TASK_NOT_FOUND',
  'PAYLOAD_TOO_LARGE',
  'PLAN_ALREADY_EXISTS',
  'PLAN_BUDGET_LIMIT_EXCEEDED',
  'PLAN_CLOSED',
  'PLAN_MANDATORY_STEP_DROPPED',
  'PLAN_NOT_FOUND',
  'PLAN_PROCEDURE_INPUT_FORBIDDEN',
  'PLAN_SPLIT_RULE_VIOLATION',
  'PLAN_STALE_GOAL_REVISION',
  'PLAN_TRIAL_DENIED',
  'PORT_UNAVAILABLE',
  'PROPOSAL_CAPTURE_NOT_ALLOWED',
  'PROPOSAL_CLAIM_LOST',
  'PROPOSAL_CLOSED',
  'PROPOSAL_DRAFT_CONTAINS_SECRET',
  'PROPOSAL_DRAFT_INVALID',
  'RELOAD_FAILED',
  'RELOAD_NOT_CONFIGURED',
  'PROPOSAL_DRAFT_TOO_LONG',
  'PROPOSAL_DRAFT_TRUNCATED',
  'PROPOSAL_DRAFT_UNCHANGED',
  'PROPOSAL_EXECUTOR_UNSUPPORTED',
  'PROPOSAL_HELD_OUT_SUITE_REQUIRED',
  'PROPOSAL_INPUT_TOO_LARGE',
  'PROPOSAL_MODE_NOT_LIVE',
  'PROPOSAL_NOT_FOUND',
  'PROPOSAL_NO_ACTIVE_DEFINITION',
  'PROPOSAL_NO_CORRECTIONS',
  'PROPOSAL_RELEASE_REVOKED',
  'PROPOSAL_SUPERSEDED',
  'PROPOSAL_TARGET_UNSUPPORTED',
  'RATE_LIMITED',
  'RELEASE_GATE_BLOCKED',
  'RELEASE_GATE_REQUIRED',
  'RELEASE_NOT_FOUND',
  'RESTORE_MODE_BLOCKED',
  'REVIEW_ALREADY_SETTLED',
  'REVIEW_NOT_FOUND',
  'ROLLBACK_TARGET_INELIGIBLE',
  'RUN_NOT_FOUND',
  'SAGA_ALREADY_COMPLETED',
  'SAGA_BUDGET_BLOCKED',
  'SAGA_INVALID',
  'SAGA_NOT_ACTIVE',
  'SAGA_NOT_FOUND',
  'SAGA_STEP_LIMIT',
  'SCOPE_ID_IN_USE',
  'SCOPE_REVOKED',
  'SELF_APPROVAL_FORBIDDEN',
  'SERVER_OVERLOADED',
  'SESSION_NOT_FOUND',
  'SESSION_OWNER_MISMATCH',
  'STANDING_SEAL_COMMIT_FORBIDDEN',
  'STANDING_SEAL_NOT_FOUND',
  'STANDING_SEAL_REQUIRED',
  'STEP_REFERENCE_UNRESOLVED',
  'STREAM_LIMIT_REACHED',
  'TASK_ACTOR_MISMATCH',
  'TASK_ALREADY_TERMINAL',
  'TARGET_STATE_ARGS_REDACTED',
  'TARGET_STATE_READ_DENIED',
  'TARGET_STATE_UNREADABLE',
  'TASK_NOT_FOUND',
  'TOKENS_RESERVED',
  'TRIAL_TARGET_NOT_FOUND',
  'UNAUTHORIZED',
  'UNKNOWN_WEBHOOK_SOURCE',
  'WEBHOOK_REPLAY',
  'WEBHOOK_REPLAY_RECORD_FULL',
  'WEBHOOK_SIGNATURE_INVALID',
  'WEBHOOK_TIMESTAMP_EXPIRED',
  'WEBHOOK_TIMESTAMP_INVALID',
  'WORKER_ROLE_NOT_CREATABLE',
  'WORKING_STATE_INVALID',
  'WORKING_STATE_NOT_FOUND',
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
  'budget.threshold_reached': Object.freeze(['scopeId', 'limitKind', 'ratio', 'used', 'limit']),
  'kill_switch.changed': Object.freeze(['enabled']),
  'guard.refused': Object.freeze(['point', 'decision', 'code', 'decidedBy', 'authorityKit', 'toolName', 'effect']),
  'bus.dead_lettered': Object.freeze(['consumerId', 'eventSeq', 'eventType', 'attempts']),
  'resilience.breaker_opened': Object.freeze(['toolName', 'consecutiveFailures', 'openUntilMs', 'lastErrorCode']),
  'resilience.breaker_closed': Object.freeze(['toolName']),
  'intake.accepted': Object.freeze(['intakeId', 'taskId', 'source', 'eventId']),
  'intake.rejected': Object.freeze(['source', 'eventId', 'intentKey', 'code']),
  'external.event.received': Object.freeze(['intakeId', 'source', 'eventId', 'eventType', 'intentKey', 'subjectId', 'trustedContext']),
  'route.decided': Object.freeze(['decisionId', 'sourceEventId', 'sourceEventType', 'strategy', 'routeId', 'urgency', 'confidence', 'reasonCode', 'targetTaskId', 'routerTaskId']),
  'route.ignored': Object.freeze(['decisionId', 'sourceEventId', 'sourceEventType', 'strategy', 'confidence', 'reasonCode', 'routerTaskId']),
  'route.escalated': Object.freeze(['decisionId', 'sourceEventId', 'sourceEventType', 'strategy', 'routeId', 'urgency', 'confidence', 'reasonCode', 'routerTaskId']),
  'approval.requested': Object.freeze(['approvalId', 'toolName', 'paramsHash', 'bindingHash', 'policyVersion', 'opKey', 'goalId', 'goalRevision', 'taskId', 'runId']),
  'approval.decided': Object.freeze(['approvalId', 'toolName', 'decision', 'decidedBy', 'grantId', 'goalId', 'taskId', 'runId']),
  'approval.expired': Object.freeze(['approvalId', 'toolName', 'goalId', 'taskId', 'runId']),
  'approval.stale': Object.freeze(['approvalId', 'toolName', 'goalId', 'taskId', 'runId']),
  'artifact.created': Object.freeze(['artifactId', 'key', 'version', 'kind', 'sha256', 'sizeBytes', 'taskId', 'runId', 'goalId', 'trusted']),
  'defect.tagged': Object.freeze(['recordId', 'defectId', 'runId', 'taskId', 'severity', 'ownerLayer', 'source']),
  'feedback.recorded': Object.freeze(['feedbackId', 'runId', 'taskId', 'rating', 'hasCorrection', 'source']),
  'plan.step_failed': Object.freeze(['planId', 'goalId', 'stepId', 'taskId', 'failureCode']),
  'plan.completed': Object.freeze(['planId', 'goalId', 'stepsCount']),
  'plan.budget_exhausted': Object.freeze(['planId', 'goalId', 'goalKind', 'subtasksCreated', 'maxSubtasksPerGoal']),
  'delegation.dispute_opened': Object.freeze(['disputeId', 'taskId', 'arbiterId', 'positionCount', 'expiresAtMs']),
  'delegation.barrier_timed_out': Object.freeze(['kind', 'ref', 'taskId', 'decision']),
  'mcp.schema_drift': Object.freeze(['server', 'remoteName', 'expectedSha256', 'actualSha256', 'reason']),
  'policy.changed': Object.freeze(['ruleId', 'action', 'resourceType', 'relation', 'actorId', 'effect']),
  'rules.changed': Object.freeze(['tableId', 'name', 'domain', 'version', 'action']),
  'schedule.tick': Object.freeze(['scheduleId', 'scheduleKey', 'tickCount', 'dueAtMs', 'purpose']),
  'goal.revised': Object.freeze(['goalId', 'revision', 'previousRevision']),
  'grant.issued': Object.freeze(['grantId', 'policyVersion', 'version', 'goalId', 'goalRevision']),
  'grant.revoked': Object.freeze(['grantId', 'policyVersion', 'version', 'goalId']),
  'standing_seal.changed': Object.freeze(['sealId', 'action', 'workKind', 'policyVersion']),
  'scope.revoked': Object.freeze(['scopeId', 'actorId']),
  'source.changed': Object.freeze(['sourceId', 'externalId', 'action']),
  'derived.invalidated': Object.freeze(['sourceId', 'claimId', 'reason']),
  'memory.changed': Object.freeze(['claimId', 'kind', 'status', 'action']),
  'model.route_fallback': Object.freeze(['routeId', 'fromModelId', 'toModelId', 'errorCode', 'policyHash']),
  'convergence.stalled': Object.freeze(['scopeId', 'taskId', 'runId', 'sawFingerprint', 'repeats']),
  'review.completed': Object.freeze(['reviewId', 'subjectKind', 'subjectId', 'status', 'bindingHash']),
  'review.disagreed': Object.freeze(['reviewId', 'subjectKind', 'subjectId', 'bindingHash']),
  'constraints.changed': Object.freeze(['name', 'versionId', 'version', 'action']),
  'reversibility.evaluated': Object.freeze(['toolName', 'effect', 'highestTier']),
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
  'agent.tool_called': Object.freeze([
    'taskId',
    'runId',
    'adapter',
    'toolName',
    'status',
    'exitCode',
    'durationMs',
    'step',
  ]),
  'action.completed': Object.freeze([
    'toolName',
    'effect',
    'status',
    'code',
    'decidedBy',
    'taskId',
    'runId',
    'durationMs',
    'declassified',
  ]),
  'operation.changed': Object.freeze([
    'opKey',
    'status',
    'previousStatus',
    'toolName',
    'taskId',
    'runId',
  ]),
  'release.changed': Object.freeze([
    'releaseId',
    'name',
    'version',
    'agentDefId',
    'state',
    'previousReleaseId',
  ]),
  'proposal.changed': Object.freeze([
    'proposalId',
    'agentDefName',
    'targetKind',
    'targetName',
    'candidateTargetId',
    'state',
    'trigger',
    'tainted',
    'corrections',
    'releaseId',
    'passed',
    'code',
  ]),
  'blackboard.changed': Object.freeze(['resourceScope', 'holderRunId', 'action']),
  'blackboard.contract_changed': Object.freeze(['resourceScope', 'contractKey', 'version', 'sha256', 'action']),
  'saga.changed': Object.freeze(['sagaId', 'sagaKey', 'status', 'previousStatus', 'rootTaskId']),
  'saga.compensation_failed': Object.freeze(['sagaId', 'sagaKey', 'stepKey', 'compensateToolName', 'errorCode']),
  'a2a.task_dispatched': Object.freeze(['exchangeId', 'direction', 'peerId', 'externalTaskId', 'localTaskId', 'state']),
  'a2a.task_settled': Object.freeze(['exchangeId', 'direction', 'peerId', 'externalTaskId', 'localTaskId', 'state']),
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
