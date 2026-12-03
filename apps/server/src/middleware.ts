import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { IDENTITY_PORT, type IdentityDriver } from '@neusym/contract-identity';
import type { Kernel } from '@neusym/kernel';
import { onboardTenant, type WorkerSweepState } from '@neusym/operator';
import { type CaptureLevel, type Clock, isCaptureLevel, isValidSessionId, type RuntimeContext } from '@neusym/sdk';
import { headerValue, HttpError, sha256Buf } from './http.js';
import type { OperatorServerOptions, ServerPrincipal, ServerRole } from './options.js';
import { createMemoryRateLimiter, type RateLimitDecision, type ServerRateLimiter } from './rate-limit.js';
import { deriveRoutePermission, matchRoutePolicy, principalHasPermission } from './route-policy.js';

const DEFAULT_RATE_LIMIT_WINDOW_MS = 60_000;
const DEFAULT_RATE_LIMIT_MAX_REQUESTS = 600;
const DEFAULT_RATE_LIMIT_MAX_BUCKETS = 10_000;

/** What the request middleware uses of the server. */
export interface MiddlewareDeps {
  readonly options: OperatorServerOptions;
  /** Stands for the kernel the request runs on. */
  readonly kernel: Kernel;
  readonly clock: Clock;
  /** The kernel the current request leased (or, outside one, the one new work starts on). */
  requestKernel(): Kernel;
  /** The worker loop's sweep, which a tenant joins once it authenticates. */
  readonly sweepState: WorkerSweepState;
  /** Where the server notes a request's id, trace and tenant, for its logs and later contexts. */
  readonly requestIdOf: WeakMap<IncomingMessage, string>;
  readonly traceIdOf: WeakMap<IncomingMessage, string>;
  readonly tenantOf: WeakMap<IncomingMessage, string>;
}

/**
 * What every authenticated request goes through before its route's handler, and what handlers use of
 * the request: rate limits (fail open when the limiter cannot answer), Bearer authentication (static
 * tokens, then `identity@1`), role and permission checks, the tenant's onboarding, session-id binding
 * (ARCHITECTURE §7 #17) and the request's runtime contexts.
 */
export function createMiddleware(deps: MiddlewareDeps) {
  const { options, kernel, clock, requestKernel, sweepState, requestIdOf, traceIdOf, tenantOf } = deps;
  const rateLimiter: ServerRateLimiter | undefined =
    options.rateLimit === false
      ? undefined
      : (options.rateLimiter ??
        createMemoryRateLimiter({
          windowMs: Math.max(1, options.rateLimit?.windowMs ?? DEFAULT_RATE_LIMIT_WINDOW_MS),
          maxRequests: Math.max(1, options.rateLimit?.maxRequests ?? DEFAULT_RATE_LIMIT_MAX_REQUESTS),
          maxBuckets: Math.max(1, options.rateLimit?.maxBuckets ?? DEFAULT_RATE_LIMIT_MAX_BUCKETS),
        }));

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

  // Authenticated session ownership (§7 #17): tenantId -> sessionId -> actorId. review #21: bounded
  // per tenant and evicted least-recently-used within it, so one tenant's traffic never evicts
  // another tenant's bindings. This is a cache: a session that did work is owned by the actor the
  // event log names (`loggedSessionOwner`), so a restart or an eviction hands no session over.
  const MAX_TRACKED_SESSIONS_PER_TENANT = Math.max(1, options.maxTrackedSessionsPerTenant ?? 10_000);
  // A binding is `confirmed` once a request bound to it succeeded; only an unconfirmed binding is
  // ever released.
  const sessionOwners = new Map<string, Map<string, { readonly actorId: string; confirmed: boolean }>>();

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
   * Brings a tenant up to date on the kernel this request runs on before its first request there: its
   * kits' data migrations, then the workspace's domain seeds (`onboardTenant`: once per kernel and
   * tenant, so later requests wait for nothing). Boot migrates and seeds only the seed tenants; an OIDC
   * tenant, or a webhook's, is met afterwards, and a reload's new kernel meets every tenant again.
   * Takes the leased kernel itself, never `kernel`, which stands for whichever is current.
   */
  const onboard = async (tenantId: string, res: ServerResponse): Promise<void> => {
    const current = requestKernel();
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

  return {
    checkRateLimit,
    authenticate,
    requireRole,
    requireTenantPrincipal,
    requirePermissions,
    isPrivilegedPrincipal,
    bindSessionId,
    makeContext,
    onboard,
  };
}
