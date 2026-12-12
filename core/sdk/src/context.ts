import type { CaptureLevel } from './capture.js';
import type { ContextItem, GuardTallyResult, InterceptNext } from './extensions.js';
import type { WorkspaceLevel } from './manifests.js';
import type { SystemStoreView, TenantStoreView } from './store.js';
import type { Clock, IdGenerator } from './time.js';
import type { ActiveSpan, SpanAttributes } from './trace.js';

export type ExecutionMode = 'live' | 'shadow' | 'simulation';
export type ActionEffectKind = 'read' | 'draft' | 'execute' | 'commit';

export interface RuntimeContext {
  readonly tenantId: string;
  readonly traceId: string;
  readonly runId?: string;
  readonly taskId?: string;
  readonly actorId?: string;
  /**
   * The event whose delivery this context handles (absent outside an event delivery), and the depth
   * events committed from this context get: 0 outside any delivery, the delivered event's depth + 1
   * inside one. Set by the kernel and informational only: events are stamped from the kernel's own
   * record of the context, so changing these on a copy changes nothing.
   */
  readonly causationId?: string;
  readonly eventDepth?: number;
  readonly mode: ExecutionMode;
  /**
   * The session this work belongs to: a correlation id linking the requests, runs, replies and
   * feedback of one conversation or job, like `runId` links one run. Kits may set it on a copy (as
   * `tasks@1` does to continue a task's session). The kernel drops it when the workspace turns
   * sessions off or the work captures `none`.
   */
  readonly sessionId?: string;
  /**
   * What the kits that observe and learn may keep of this work (absent means `content`); see
   * `CaptureLevel`. The kernel issues it at or below the workspace's and the tenant's ceilings. A copy
   * may lower it, never raise it: a context whose capture is above the one it was issued with is
   * refused (`CONTEXT_CAPTURE_WIDENED`), so a kit cannot turn on what the workspace or caller turned off.
   */
  readonly capture?: CaptureLevel;
  /**
   * The span this context runs in, and its parent. Assigned by the kernel (`withSpan` and the
   * extension-point runners); informational only, never trusted for access.
   */
  readonly spanId?: string;
  readonly parentSpanId?: string;
  /**
   * The workspace level. Every context the kernel checks (handed to another kit's port, the
   * extension-point runners, an intercept's `next`, or a driver member that takes it) gets `level`,
   * `nowMs`, `nowIso`, `nextId`, `sleep`, `causationId` and `eventDepth` back from the kernel's own
   * plan, clock and record of the context, so a kit that changes them on a copy changes nothing.
   * Kits read it as the workspace's level ceiling (policy-engine matches rule conditions on it); the
   * kernel enforces that ceiling from its own composition plan.
   */
  readonly level: WorkspaceLevel;
  nowMs(): number;
  nowIso(): string;
  nextId(prefix?: string): string;
  /**
   * Waits `ms` milliseconds on the kernel's clock (a retry backoff, say). Kernel-issued contexts
   * have it; a test clock advances instead of waiting (review #54).
   */
  sleep?(ms: number): Promise<void>;
}

export interface ActionProposal {
  toolName: string;
  effect: ActionEffectKind;
  args: Record<string, unknown>;
  opKey?: string;
  /**
   * True only when the registered tool declares that its connector forwards `env.opKey` to a
   * remotely idempotent endpoint, making automatic retry after an ambiguous failure safe.
   */
  idempotentByOpKey?: boolean;
  goalId?: string;
  goalRevision?: number;
  scopeId?: string;
  tainted?: boolean;
  /** Model tool call identifier, when invoked from an executor turn. */
  callId?: string;
  /**
   * SHA-256 of the current state of what the call would change, read by the tool gateway just before
   * authorization when the tool can read it (`readTargetState`). An approval bound to another state
   * does not answer the call.
   */
  targetStateHash?: string;
  meta?: Record<string, unknown>;
}

export interface RunGuardsOptions {
  /**
   * Evaluates structural checks and Phase 1 read-only guards without running Phase 2 commits.
   * Used when a caller must confirm an action is not denied before performing side-channel reads
   * (such as leasing credentials to read live target state).
   */
  readonly dryRun?: boolean;
  /**
   * When `dryRun` is `true` and the tally is `deny`, still emit the `guard.refused` event (so the
   * caller can return the denial directly without running Phase 1 a second time).
   */
  readonly recordDeny?: boolean;
}

export interface RuntimeHandles {
  /**
   * Returns a store view bound to the tenant of `ctx`. `ctx` must be a context the kernel issued
   * (`kernel.createContext`, an event delivery, or a copy of either such as `{ ...ctx, runId }`);
   * a hand-made context, or a copy whose `tenantId` was changed, is refused, so a kit can only reach
   * tenants it was handed a context for. Cross-tenant access goes through `systemStore`, which the
   * workspace must grant.
   *
   * Both reads and writes are strictly limited to the collections this kit declares in `collections`,
   * and events to the types it declares in `events.publishes` (the kernel stamps `source` with the
   * kit id). Writes are refused anywhere inside a guard evaluation (guard Phase 1 is read-only;
   * return `commitWrites`).
   */
  storeFor(ctx: RuntimeContext): TenantStoreView;
  /**
   * Present ONLY if the kit requested `systemStore` and the workspace explicitly granted it.
   * Still strictly scoped to this kit's own collections and declared events across tenants.
   */
  readonly systemStore?: SystemStoreView;
  readonly clock: Clock;
  readonly ids: IdGenerator;
  /**
   * Port lookup, limited to the ports this kit lists in `requires`, `optional`
   * or `provides`. Asking for any other port throws. The kernel slots (`store@1`, `bus@1`)
   * are never handed out here; use `storeFor` and declarative `events`.
   */
  getPort<T = unknown>(port: string): T | undefined;
  requirePort<T = unknown>(port: string): T;
  /**
   * The id of the kit whose call to one of this kit's ports is being handled, or `undefined`. The
   * kernel sets it in the port object each consumer kit gets (one per port and consumer), never from
   * anything the caller passes, so a kit cannot answer with another kit's id. Use it to attribute what
   * a call registers (a tool's owner, a job kind's kit) or to refuse a kit that names what it does not
   * own.
   *
   * - `undefined` outside a call to one of this kit's ports (in `create`, `start`, `stop`, an event
   *   listener or an extension stage), and when the host called the port itself: `kernel.getPort`
   *   hands the host the port object, not a kit's facade.
   * - It answers for this kit's ports only. While kit A handles a call from kit B, a callback of kit
   *   C that A runs reads `undefined` from C's handles, not `"B"`. A port A calls in turn reads `"A"`,
   *   and once that call returns, A reads `"B"` again.
   * - Read it when the call starts and keep the answer. It follows the call's async chain, so work
   *   the call spawns and does not wait for (a timer, a promise left running, a background loop) still
   *   reads that caller after the call returned.
   * - A kit that hands the port object it got to another kit lends its identity with it: calls
   *   through that object read as the kit the kernel made it for, as with any capability passed on.
   * - A kit run in a worker isolate reads the same answers: the host reads the id from the kernel
   *   when the call reaches it and sends it with the call, so nothing the isolate sends names a caller.
   */
  callerKitId(): string | undefined;
  /** Runs 2-phase guard voting for an extension point declared in this kit's `runs`. */
  runGuards<TInput>(point: string, ctx: RuntimeContext, input: TInput, options?: RunGuardsOptions): Promise<GuardTallyResult>;
  /** Runs intercept middleware chain for an extension point declared in this kit's `runs`. */
  runIntercepts<TInput, TOutput>(
    point: string,
    ctx: RuntimeContext,
    input: TInput,
    target: InterceptNext<TInput, TOutput>
  ): Promise<TOutput>;
  /** Runs collect -> filter pipeline for an extension point declared in this kit's `runs`. */
  runContextPipeline<TInput>(
    point: string,
    ctx: RuntimeContext,
    input: TInput,
    initialItems?: readonly ContextItem[]
  ): Promise<readonly ContextItem[]>;
  /**
   * Runs only the filter stages of a point declared in this kit's `runs` over `items`; no collector
   * runs. Use it for items that already exist (such as one tool result), so collector output is
   * neither recomputed nor mixed in with them.
   */
  runContextFilters<TInput>(
    point: string,
    ctx: RuntimeContext,
    input: TInput,
    items: readonly ContextItem[]
  ): Promise<readonly ContextItem[]>;
  /**
   * Runs `fn` inside a new child span of `ctx`, recorded with this kit's id, its duration, and
   * status `error` when `fn` throws or calls `setError`. Pass `span.ctx` on to the work inside, so
   * its model calls, tool calls, guards and events nest under this span. Attributes hold ids, codes,
   * counts and flags only, never payload content.
   */
  withSpan<T>(
    ctx: RuntimeContext,
    name: string,
    fn: (span: ActiveSpan) => Promise<T>,
    attributes?: SpanAttributes
  ): Promise<T>;
  /**
   * What this workspace runs: its level and every loaded kit and bound driver, by version. Read-only,
   * so a kit can pin it (for example in a run manifest) and runs can be grouped by deployment.
   */
  readonly deployment: DeploymentInfo;
  /**
   * Present ONLY if the kit requested `contextIssuer` and the workspace granted it. Issues a context
   * for any tenant and actor, as the host's `kernel.createContext` does: for work that arrives
   * without a caller's context (a queued task), restoring the actor, cause and event depth the work
   * was started with so the event chain and its depth limit continue across the queue.
   */
  readonly issueContext?: (input: IssueContextInput) => RuntimeContext;
  /**
   * Event chain anchors, for work that advances in bounded steps over many events (a plan's steps).
   * Every commit sits one hop deeper than the event it handles, and the kernel refuses a commit past
   * its depth limit (`EVENT_DEPTH_EXCEEDED`), so a chain of a hundred steps would stop at the limit.
   * An anchor records a context's place in its chain, once; each `resume` continues from one hop
   * below it, whatever the depth of the event being handled, and uses one unit of the anchor's
   * budget, which the kernel counts in the store (across processes). The work stays bounded: by the
   * budget, and by the depth limit for chains a resume starts in turn.
   *
   * Absent in a kit run in a worker isolate: such a kit's events keep the ordinary depth.
   */
  readonly eventChains?: EventChainsHandle;
}

/** The most resumes one event chain anchor allows. */
export const MAX_EVENT_CHAIN_ANCHOR_BUDGET = 1000;
/** `eventChains.resume` of an anchor whose budget is used up. */
export const CODE_EVENT_CHAIN_BUDGET_SPENT = 'EVENT_CHAIN_BUDGET_SPENT' as const;
/** `eventChains.resume` of an id that is not one of this kit's anchors in this tenant. */
export const CODE_EVENT_CHAIN_ANCHOR_NOT_FOUND = 'EVENT_CHAIN_ANCHOR_NOT_FOUND' as const;
/** `eventChains.anchor` with a budget that is not an integer from 1 to `MAX_EVENT_CHAIN_ANCHOR_BUDGET`. */
export const CODE_EVENT_CHAIN_ANCHOR_INVALID = 'EVENT_CHAIN_ANCHOR_INVALID' as const;

/** `handles.eventChains`. */
export interface EventChainsHandle {
  /**
   * Records the place of `ctx` in its event chain (the depth its events get) and returns the
   * anchor's id. Up to `budget` later resumes may continue from it.
   */
  anchor(ctx: RuntimeContext, input: { readonly budget: number }): Promise<string>;
  /**
   * Runs `fn` with a copy of `ctx` (same tenant, actor, run, task, trace and cause) whose events sit
   * one hop below the anchor, and uses one unit of its budget. Only inside `fn`: a context kept from
   * it and used afterwards is as deep as the work using it. Refused with `EVENT_CHAIN_BUDGET_SPENT`
   * once the budget is used up, and `EVENT_CHAIN_ANCHOR_NOT_FOUND` for an id this kit did not anchor
   * in this tenant.
   */
  resume<T>(ctx: RuntimeContext, anchorId: string, fn: (ctx: RuntimeContext) => Promise<T>): Promise<T>;
}

/** What `handles.issueContext` issues a context for. */
export interface IssueContextInput {
  readonly tenantId: string;
  readonly actorId?: string;
  /** Defaults to a new trace. */
  readonly traceId?: string;
  /** The event that started the work, and the depth its events get (default none and 0). */
  readonly causationId?: string;
  readonly eventDepth?: number;
  /** Defaults to `live`. */
  readonly mode?: ExecutionMode;
  /** The session the work belongs to (for example the session of the task it runs). */
  readonly sessionId?: string;
  /** The capture the work was started with; the workspace's and tenant's ceilings still apply. */
  readonly capture?: CaptureLevel;
}

/** A workspace's level and the kits and drivers it loaded, by version (sorted, frozen). */
export interface DeploymentInfo {
  readonly level: WorkspaceLevel;
  readonly kits: readonly { readonly id: string; readonly version: string }[];
  /**
   * One per bound driver port, for example `{ port: 'store@1', id: 'store-sqlite', version: '0.1.0',
   * capabilities: ['dialect:sqlite', 'durable', 'fencing'] }`, so a kit can check what its port's
   * provider guarantees (a journal that must survive a restart needs a `durable` store).
   */
  readonly drivers: readonly {
    readonly port: string;
    readonly id: string;
    readonly version: string;
    readonly capabilities?: readonly string[];
  }[];
}
