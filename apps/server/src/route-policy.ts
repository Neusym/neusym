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
    | 'signals.resolve'
    | 'workers.run_pending'
    | 'workers.drain'
    | 'workers.queues'
    | 'approvals.list'
    | 'approvals.get'
    | 'approvals.target_state'
    | 'approvals.decide'
    | 'choices.list'
    | 'choices.get'
    | 'choices.answer'
    | 'operations.list'
    | 'operations.sweep_unknown'
    | 'operations.reconcile'
    | 'audit.list'
    | 'audit.verify'
    | 'audit.anchor'
    | 'waiting.list'
    | 'notices.list'
    | 'notices.ack'
    | 'admission.list'
    | 'admission.release'
    | 'admission.cancel'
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
    | 'diagnostics.runs.trace.get'
    | 'diagnostics.reports.get'
    | 'diagnostics.feedback.create'
    | 'diagnostics.sessions.list'
    | 'diagnostics.sessions.get'
    | 'diagnostics.sessions.trace.get'
    | 'diagnostics.defect_definitions.list'
    | 'diagnostics.defect_definitions.register'
    | 'diagnostics.defects.list'
    | 'diagnostics.defects.tag'
    | 'refinements.list'
    | 'refinements.request'
    | 'refinements.components.list'
    | 'refinements.notes.list'
    | 'refinements.sessions.purge'
    | 'refinements.get'
    | 'refinements.rollback'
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
    // Wakes tasks parked on an `external.*` signal (a check that finished outside the workspace).
    // The signal carries no data: the woken step reads the real state itself.
    id: 'signals.resolve',
    method: 'POST',
    segments: ['signals', 'resolve'],
    auth: 'bearer',
    roles: ['operator'],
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
  // choices@1
  {
    id: 'choices.list',
    method: 'GET',
    segments: ['choices'],
    auth: 'bearer',
    roles: ['approver', 'operator'],
    access: 'read',
    port: 'choices@1',
  },
  {
    id: 'choices.get',
    method: 'GET',
    segments: ['choices', ':id'],
    auth: 'bearer',
    roles: ['approver', 'operator'],
    access: 'read',
    port: 'choices@1',
  },
  {
    id: 'choices.answer',
    method: 'POST',
    segments: ['choices', ':id', 'answer'],
    auth: 'bearer',
    roles: ['approver', 'operator'],
    access: 'write',
    port: 'choices@1',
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
  // notifier@1, through a driver whose inbox outlives the process (`durable`); any other answers 501.
  {
    id: 'notices.list',
    method: 'GET',
    segments: ['notices'],
    auth: 'bearer',
    roles: ['operator'],
    access: 'read',
    port: 'notifier@1',
  },
  {
    id: 'notices.ack',
    method: 'POST',
    segments: ['notices', ':id', 'ack'],
    auth: 'bearer',
    roles: ['operator'],
    access: 'write',
    port: 'notifier@1',
  },
  // admission@1: the queue of work; release and cancel are the principal's own acts.
  {
    id: 'admission.list',
    method: 'GET',
    segments: ['admission'],
    auth: 'bearer',
    roles: ['operator'],
    access: 'read',
    port: 'admission@1',
  },
  {
    id: 'admission.release',
    method: 'POST',
    segments: ['admission', ':id', 'release'],
    auth: 'bearer',
    roles: ['operator'],
    access: 'write',
    port: 'admission@1',
  },
  {
    id: 'admission.cancel',
    method: 'POST',
    segments: ['admission', ':id', 'cancel'],
    auth: 'bearer',
    roles: ['operator'],
    access: 'write',
    port: 'admission@1',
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
    id: 'diagnostics.runs.trace.get',
    method: 'GET',
    segments: ['diagnostics', 'runs', ':id', 'trace'],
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
    id: 'diagnostics.sessions.trace.get',
    method: 'GET',
    segments: ['diagnostics', 'sessions', ':id', 'trace'],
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
  // harness-refinement@1
  {
    id: 'refinements.list',
    method: 'GET',
    segments: ['refinements'],
    auth: 'bearer',
    roles: ['operator', 'approver'],
    access: 'read',
    port: 'harness-refinement@1',
  },
  {
    id: 'refinements.request',
    method: 'POST',
    segments: ['refinements'],
    auth: 'bearer',
    roles: ['operator'],
    access: 'write',
    port: 'harness-refinement@1',
  },
  {
    id: 'refinements.components.list',
    method: 'GET',
    segments: ['refinements', 'components'],
    auth: 'bearer',
    roles: ['operator', 'approver'],
    access: 'read',
    port: 'harness-refinement@1',
  },
  {
    id: 'refinements.notes.list',
    method: 'GET',
    segments: ['refinements', 'notes'],
    auth: 'bearer',
    roles: ['operator', 'approver'],
    access: 'read',
    port: 'harness-refinement@1',
  },
  {
    id: 'refinements.sessions.purge',
    method: 'POST',
    segments: ['refinements', 'sessions', ':id', 'purge'],
    auth: 'bearer',
    roles: ['operator'],
    access: 'write',
    port: 'harness-refinement@1',
  },
  {
    id: 'refinements.get',
    method: 'GET',
    segments: ['refinements', ':id'],
    auth: 'bearer',
    roles: ['operator', 'approver'],
    access: 'read',
    port: 'harness-refinement@1',
  },
  {
    id: 'refinements.rollback',
    method: 'POST',
    segments: ['refinements', ':id', 'rollback'],
    auth: 'bearer',
    roles: ['operator'],
    access: 'write',
    port: 'harness-refinement@1',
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
