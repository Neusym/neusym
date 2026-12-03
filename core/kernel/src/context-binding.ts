import {
  CAPTURE_LEVELS,
  captureAllows,
  captureOf,
  isCaptureLevel,
  isSpanDetail,
  isValidSessionId,
  narrowestCapture,
  SESSION_ID_PATTERN,
  SPAN_DETAILS,
  StoreError,
} from '@neusym/sdk';
import type {
  CaptureLevel,
  Clock,
  EventRunContext,
  ExecutionMode,
  IdGenerator,
  ObserveSettings,
  RuntimeContext,
  WorkspaceLevel,
} from '@neusym/sdk';
import { currentDeliveryDepth } from './delivery-depth.js';
import { eventRunContextOf } from './tenant-store.js';

/**
 * Key under which a kernel-issued context carries its binding. Module-private, and each binding
 * object is registered with the kernel that issued it, so a kit cannot mint one: copying a binding
 * onto another object only works for the tenant and actor it was issued for.
 */
const CONTEXT_BINDING: unique symbol = Symbol('neusym.kernel.context-binding');

/** What the kernel issued a context for. Events are stamped from here, never from the context's fields. */
export interface ContextBinding {
  readonly tenantId: string;
  readonly actorId?: string;
  /** The event whose delivery the context handles. */
  readonly causationId?: string;
  /** The depth events committed from the context get. */
  readonly eventDepth: number;
  /** The most the work may capture; a copy may lower its `capture`, never raise it above this. */
  readonly capture: CaptureLevel;
  /**
   * The mode the work was issued in. A copy of `live` work may move to `shadow` or `simulation` (as
   * `evals` does for a replay); non-`live` work never moves back to `live` or to another mode, so a
   * replay cannot reach the live tools its recording stands in for.
   */
  readonly mode: ExecutionMode;
}

const EXECUTION_MODES: ReadonlySet<string> = new Set<ExecutionMode>(['live', 'shadow', 'simulation']);

function isExecutionMode(value: unknown): value is ExecutionMode {
  return typeof value === 'string' && EXECUTION_MODES.has(value);
}

/** The binding a context carries (unchecked; `checkedContext` decides whether it counts). */
export function bindingOf(ctx: RuntimeContext): ContextBinding | undefined {
  return (ctx as BoundContext | undefined)?.[CONTEXT_BINDING];
}

/** Whether a context issued in `issued` mode may run in `requested`: the same mode, or out of `live`. */
function modeAllows(issued: ExecutionMode, requested: ExecutionMode): boolean {
  return requested === issued || issued === 'live';
}

/** Checks `workspace.json` `observe` and returns it with its defaults applied. */
export function resolveObserveSettings(observe: ObserveSettings | undefined): Required<ObserveSettings> {
  const capture = observe?.capture ?? 'content';
  if (!isCaptureLevel(capture)) {
    throw new Error(`observe.capture must be one of ${CAPTURE_LEVELS.join(', ')}, got ${JSON.stringify(capture)}.`);
  }
  const spans = observe?.spans ?? 'stages';
  if (!isSpanDetail(spans)) {
    throw new Error(`observe.spans must be one of ${SPAN_DETAILS.join(', ')}, got ${JSON.stringify(spans)}.`);
  }
  const sessions = observe?.sessions ?? true;
  if (typeof sessions !== 'boolean') {
    throw new Error(`observe.sessions must be true or false, got ${JSON.stringify(sessions)}.`);
  }
  const tenantCapture = observe?.tenantCapture ?? {};
  for (const [tenantId, level] of Object.entries(tenantCapture)) {
    if (!isCaptureLevel(level)) {
      throw new Error(
        `observe.tenantCapture["${tenantId}"] must be one of ${CAPTURE_LEVELS.join(', ')}, got ${JSON.stringify(level)}.`
      );
    }
  }
  return Object.freeze({ capture, spans, sessions, tenantCapture: Object.freeze({ ...tenantCapture }) });
}

type BoundContext = RuntimeContext & { readonly [CONTEXT_BINDING]?: ContextBinding };

export interface CreateContextInput {
  tenantId: string;
  traceId?: string;
  runId?: string;
  taskId?: string;
  actorId?: string;
  mode?: ExecutionMode;
  /**
   * For work an event started and the host resumes later (a queued task): the causing event's id,
   * and the depth that work's events get (the cause's depth + 1). Both default to none and 0.
   */
  causationId?: string;
  eventDepth?: number;
  /** The session the work belongs to (see `SESSION_ID_PATTERN`); dropped when sessions are off. */
  sessionId?: string;
  /**
   * What the work may capture. The context gets the lowest of this, the workspace's and the
   * tenant's ceiling, so a request can only lower what the workspace allows.
   */
  capture?: CaptureLevel;
}

/**
 * The kernel's record of the contexts it issued: it issues them, checks the copies kits hand back,
 * and says what the events committed from them carry. One per kernel; never handed to kits or hosts.
 */
export class ContextIssuer {
  private readonly issuedBindings = new WeakSet<ContextBinding>();
  /**
   * The clock, ids and sleep every context the kernel issues carries, and every checked copy gets
   * back: the kernel's own, so no copy hands another kit a clock or ids of the caller's choosing.
   */
  readonly contextNowMs = (): number => this.options.clock.nowMs();
  readonly contextNowIso = (): string => this.options.clock.nowIso();
  readonly contextNextId = (prefix?: string): string => this.options.ids.next(prefix);
  readonly contextSleep = (ms: number): Promise<void> => this.sleep(ms);

  constructor(
    /** The kernel's boot options: their clock and ids are read on every use. */
    private readonly options: { readonly clock: Clock; readonly ids: IdGenerator },
    private readonly level: WorkspaceLevel,
    /** The workspace's observation settings, defaults applied. */
    private readonly observe: Readonly<Required<ObserveSettings>>
  ) {}

  /**
   * The run context events committed from `ctx` carry: run, task, span, mode and session from the
   * context; actor, cause and depth from the kernel's own record of it; capture as the lower of the
   * context's and the record's. The session is left out when sessions are off or nothing may be captured.
   */
  eventRunContextFor(ctx: RuntimeContext): EventRunContext {
    const binding = (ctx as BoundContext | undefined)?.[CONTEXT_BINDING];
    const issued = binding && this.issuedBindings.has(binding) ? binding : undefined;
    const capture = narrowestCapture(ctx.capture, issued?.capture);
    return eventRunContextOf(ctx, {
      // Non-live work is stamped with the mode it was issued in, whatever a copy claims.
      mode: issued && issued.mode !== 'live' ? issued.mode : (ctx.mode ?? 'live'),
      ...(issued?.actorId !== undefined ? { actorId: issued.actorId } : {}),
      ...(issued?.causationId !== undefined ? { causationId: issued.causationId } : {}),
      // review #6: never shallower than the delivery being handled, whichever context commits.
      depth: Math.max(issued?.eventDepth ?? 0, currentDeliveryDepth()),
      capture,
      ...(this.keepsSession(ctx.sessionId, capture) ? {} : { sessionId: null }),
    });
  }

  /** Whether work may carry `sessionId`: sessions are on, the id is well formed and the work captures something. */
  private keepsSession(sessionId: string | undefined, capture: CaptureLevel): boolean {
    return this.observe.sessions && capture !== 'none' && isValidSessionId(sessionId);
  }

  /** The most work for `tenantId` may capture: the lowest of the workspace's, the tenant's and `requested`. */
  private captureCeiling(tenantId: string, requested?: CaptureLevel): CaptureLevel {
    return narrowestCapture(this.observe.capture, this.observe.tenantCapture[tenantId], requested);
  }

  /** `Kernel.createContext`: checks the host's input and issues the context. */
  createContext(input: CreateContextInput): RuntimeContext {
    if (!input.tenantId || input.tenantId.trim().length === 0) {
      throw new StoreError('TENANT_REQUIRED', 'A non-empty tenantId is required to create a context.');
    }
    if (input.eventDepth !== undefined && (!Number.isInteger(input.eventDepth) || input.eventDepth < 0)) {
      throw new Error(`createContext eventDepth must be a non-negative integer, got ${input.eventDepth}.`);
    }
    if (input.sessionId !== undefined && !isValidSessionId(input.sessionId)) {
      throw new Error(
        `createContext sessionId must match ${SESSION_ID_PATTERN} (1-128 letters, digits, ".", "_", ":" or "-"), got ${JSON.stringify(input.sessionId)}.`
      );
    }
    if (input.capture !== undefined && !isCaptureLevel(input.capture)) {
      throw new Error(`createContext capture must be one of ${CAPTURE_LEVELS.join(', ')}, got ${JSON.stringify(input.capture)}.`);
    }
    if (input.mode !== undefined && !isExecutionMode(input.mode)) {
      throw new Error(`createContext mode must be one of ${[...EXECUTION_MODES].join(', ')}, got ${JSON.stringify(input.mode)}.`);
    }
    const traceId = input.traceId ?? this.options.ids.next('tr');
    return this.issueContext({
      tenantId: input.tenantId,
      traceId,
      runId: input.runId,
      taskId: input.taskId,
      actorId: input.actorId,
      ...(input.causationId !== undefined ? { causationId: input.causationId } : {}),
      ...(input.eventDepth !== undefined ? { eventDepth: input.eventDepth } : {}),
      mode: input.mode ?? 'live',
      ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
      ...(input.capture !== undefined ? { capture: input.capture } : {}),
      level: this.level,
      nowMs: this.contextNowMs,
      nowIso: this.contextNowIso,
      nextId: this.contextNextId,
      sleep: this.contextSleep,
    });
  }

  /**
   * Binds `base` to its tenant and actor. Its capture becomes the lowest of what it asks for and the
   * workspace's and tenant's ceilings, and its session is kept only when `keepsSession` allows it.
   */
  issueContext(base: RuntimeContext): RuntimeContext {
    const { sessionId, capture: requested, ...rest } = base;
    const capture = this.captureCeiling(base.tenantId, requested);
    const mode: ExecutionMode = base.mode ?? 'live';
    const binding: ContextBinding = Object.freeze({
      tenantId: base.tenantId,
      ...(base.actorId !== undefined ? { actorId: base.actorId } : {}),
      ...(base.causationId !== undefined ? { causationId: base.causationId } : {}),
      eventDepth: base.eventDepth ?? 0,
      capture,
      mode,
    });
    this.issuedBindings.add(binding);
    const ctx: BoundContext = {
      ...rest,
      mode,
      capture,
      ...(this.keepsSession(sessionId, capture) ? { sessionId } : {}),
      [CONTEXT_BINDING]: binding,
    };
    return ctx;
  }

  /**
   * A checked copy of a context a kit handed in, which is what the kernel passes on. The copy reads
   * every field once (a getter or proxy cannot show the checks one tenant and the work another), and
   * is refused unless this kernel issued its binding (`expected`, when given) and it keeps the
   * binding's tenant and actor (guards decide on `ctx.actorId`), and neither raises its capture above
   * the one it was issued with nor leaves the mode it was issued in (a copy may only narrow them).
   * What only the kernel may say is put back from its own plan, clock and record, whatever the copy
   * set: the level (policy rules match on `ctx.level`), the clock, ids and sleep (providers trust them
   * for expiry and record ids), and the cause and depth (the scheduler carries `ctx.eventDepth` into
   * the timers it fires). Run, task, trace, session and span stay the copy's: kits set those.
   */
  checkedContext(ctx: RuntimeContext, kitId: string, expected?: ContextBinding): RuntimeContext {
    if (ctx === null || typeof ctx !== 'object') {
      throw new StoreError('CONTEXT_NOT_ISSUED', `Kit "${kitId}" passed no context.`, { kitId });
    }
    const rawSnapshot: BoundContext = { ...ctx };
    const binding = rawSnapshot[CONTEXT_BINDING];
    if (!binding || !this.issuedBindings.has(binding) || (expected !== undefined && binding !== expected)) {
      throw new StoreError(
        'CONTEXT_NOT_ISSUED',
        `Kit "${kitId}" used a context this kernel did not issue. Pass on the context you were handed (or a copy of it).`,
        { kitId }
      );
    }
    if (rawSnapshot.tenantId !== binding.tenantId) {
      throw new StoreError(
        'CONTEXT_TENANT_MISMATCH',
        `Kit "${kitId}" used a context for tenant "${rawSnapshot.tenantId}" that was issued for tenant "${binding.tenantId}".`,
        { kitId, tenantId: rawSnapshot.tenantId, issuedFor: binding.tenantId }
      );
    }
    if (rawSnapshot.actorId !== binding.actorId) {
      throw new StoreError(
        'CONTEXT_ACTOR_MISMATCH',
        `Kit "${kitId}" used a context for actor "${rawSnapshot.actorId ?? '(none)'}" that was issued for actor "${binding.actorId ?? '(none)'}".`,
        { kitId, actorId: rawSnapshot.actorId, issuedFor: binding.actorId }
      );
    }
    if (rawSnapshot.capture !== undefined && !isCaptureLevel(rawSnapshot.capture)) {
      throw new StoreError(
        'CONTEXT_CAPTURE_INVALID',
        `Kit "${kitId}" used a context whose capture ${JSON.stringify(rawSnapshot.capture)} is not one of ${CAPTURE_LEVELS.join(', ')}.`,
        { kitId, capture: rawSnapshot.capture }
      );
    }
    const effectiveCapture = captureOf(rawSnapshot);
    if (!captureAllows(binding.capture, effectiveCapture)) {
      throw new StoreError(
        'CONTEXT_CAPTURE_WIDENED',
        `Kit "${kitId}" used a context that captures "${effectiveCapture}", above the "${binding.capture}" it was issued with. A copy may lower its capture, never raise it.`,
        { kitId, capture: effectiveCapture, issuedWith: binding.capture }
      );
    }
    const mode = rawSnapshot.mode ?? 'live';
    if (!isExecutionMode(mode) || !modeAllows(binding.mode, mode)) {
      throw new StoreError(
        'CONTEXT_MODE_WIDENED',
        `Kit "${kitId}" used a context in mode "${mode}" that was issued in mode "${binding.mode}". A copy of live work may move to shadow or simulation, never back to live or to another mode.`,
        { kitId, mode, issuedWith: binding.mode }
      );
    }
    // Latch any capture or mode narrowing onto a new binding so downstream stages cannot widen it back.
    let activeBinding = binding;
    if (effectiveCapture !== binding.capture || mode !== binding.mode) {
      activeBinding = Object.freeze({
        ...binding,
        capture: effectiveCapture,
        mode,
      });
      this.issuedBindings.add(activeBinding);
    }
    const { sessionId, causationId: _causationId, eventDepth: _eventDepth, ...restSnapshot } = rawSnapshot;
    const snapshot: BoundContext = {
      ...restSnapshot,
      level: this.level,
      nowMs: this.contextNowMs,
      nowIso: this.contextNowIso,
      nextId: this.contextNextId,
      sleep: this.contextSleep,
      ...(activeBinding.causationId !== undefined ? { causationId: activeBinding.causationId } : {}),
      // review #6: never shallower than the delivery being handled, as the events it commits.
      eventDepth: Math.max(activeBinding.eventDepth, currentDeliveryDepth()),
      mode,
      capture: effectiveCapture,
      ...(this.keepsSession(sessionId, effectiveCapture) ? { sessionId } : {}),
      [CONTEXT_BINDING]: activeBinding,
    };
    return snapshot;
  }

  /** Waits `ms` on the kernel's clock: its own `sleep`, or a real timer. */
  private sleep(ms: number): Promise<void> {
    const wait = Number.isFinite(ms) && ms > 0 ? ms : 0;
    const clock = this.options.clock;
    if (clock.sleep) return clock.sleep(wait);
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, wait);
      (timer as { unref?: () => void }).unref?.();
    });
  }

  /**
   * A kernel-issued context handed to another kit's port, checked and with any narrowing of its mode
   * or capture latched onto its binding (review #4). An object without a binding that names a tenant
   * and a trace (the identity every `RuntimeContext` carries) is a context the kernel never issued,
   * and is refused here rather than handed to the provider. Anything else (a `@hostSetup` or
   * `@platformScope` method's first argument: a tool definition, a model request, run options that
   * may name a tenant but never a trace) passes through untouched.
   */
  latchedContext(arg: unknown, port: string): unknown {
    if (arg === null || typeof arg !== 'object') return arg;
    if (!(CONTEXT_BINDING in arg)) {
      const claimed = arg as { readonly tenantId?: unknown; readonly traceId?: unknown };
      if (typeof claimed.tenantId === 'string' && typeof claimed.traceId === 'string') {
        throw new StoreError(
          'CONTEXT_NOT_ISSUED',
          `A caller of ${port} used a context this kernel did not issue. Pass on the context you were handed (or a copy of it).`,
          { port }
        );
      }
      return arg;
    }
    return this.checkedContext(arg as unknown as RuntimeContext, `caller of ${port}`);
  }
}
