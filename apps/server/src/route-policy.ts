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
    | 'approvals.list'
    | 'approvals.get'
    | 'approvals.decide'
    | 'operations.list'
    | 'operations.reconcile'
    | 'audit.list'
    | 'audit.verify'
    | 'audit.anchor'
    | 'waiting.list'
    | 'workspace.snapshot'
    | 'workspace.run';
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
    id: 'approvals.list',
    method: 'GET',
    segments: ['approvals'],
    auth: 'bearer',
    access: 'read',
    port: 'approvals@1',
  },
  {
    id: 'approvals.get',
    method: 'GET',
    segments: ['approvals', ':id'],
    auth: 'bearer',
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
  { id: 'audit.verify', method: 'GET', segments: ['audit', 'verify'], auth: 'bearer', access: 'read', port: 'audit@1' },
  { id: 'audit.anchor', method: 'GET', segments: ['audit', 'anchor'], auth: 'bearer', access: 'read', port: 'audit@1' },
  { id: 'audit.list', method: 'GET', segments: ['audit'], auth: 'bearer', access: 'read', port: 'audit@1' },
  { id: 'waiting.list', method: 'GET', segments: ['waiting'], auth: 'bearer', access: 'read' },
  {
    id: 'workspace.snapshot',
    method: 'GET',
    segments: ['workspace'],
    auth: 'bearer',
    access: 'read',
    port: 'workspace-ui@1',
  },
  {
    id: 'workspace.run',
    method: 'GET',
    segments: ['workspace', 'runs', ':id'],
    auth: 'bearer',
    access: 'read',
    port: 'workspace-ui@1',
  },
]);

/** Closed set of HTTP/domain error codes emitted by `@nsym/server`. */
export const SERVER_ERROR_CODES: ReadonlySet<string> = new Set([
  'APPROVAL_EXPIRED',
  'APPROVAL_NOT_FOUND',
  'APPROVAL_NOT_PENDING',
  'APPROVAL_STALE',
  'APPROVAL_TARGET_STATE_CHANGED',
  'AUDIT_CHAIN_INVALID',
  'CAS_CONFLICT',
  'FORBIDDEN',
  'GOAL_NOT_FOUND',
  'INTAKE_REJECTED',
  'INTERNAL_ERROR',
  'INVALID_ANCHOR',
  'INVALID_APPROVAL_REQUEST',
  'INVALID_CAPTURE',
  'INVALID_DECISION',
  'INVALID_JSON',
  'INVALID_RECONCILE_STATUS',
  'INVALID_SESSION_ID',
  'INVALID_TASK',
  'INVALID_URL',
  'INVALID_WEBHOOK_EVENT_ID',
  'MISSING_EVENT_ID',
  'NOT_FOUND',
  'OPERATION_ALREADY_TERMINAL',
  'OPERATION_NOT_FOUND',
  'PAYLOAD_TOO_LARGE',
  'PORT_UNAVAILABLE',
  'RESTORE_MODE_BLOCKED',
  'RUN_NOT_FOUND',
  'SELF_APPROVAL_FORBIDDEN',
  'SESSION_OWNER_MISMATCH',
  'TASK_ACTOR_MISMATCH',
  'TASK_NOT_FOUND',
  'UNAUTHORIZED',
  'UNKNOWN_WEBHOOK_SOURCE',
  'WEBHOOK_REPLAY',
  'WEBHOOK_SIGNATURE_INVALID',
  'WEBHOOK_TIMESTAMP_EXPIRED',
  'WEBHOOK_TIMESTAMP_INVALID',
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
