import {
  compareText,
  EVENT_GUARD_REFUSED,
  isEffectAllowedAtLevel,
  KERNEL_EVENT_SOURCE,
  StoreError,
  type ActionProposal,
  type CollectHandler,
  type ContextItem,
  type EventInput,
  type EventRunContext,
  type ExtensionPointContract,
  type ExtensionPointKind,
  type FilterHandler,
  type GuardDecision,
  type GuardHandler,
  type GuardRefusedPayload,
  type GuardStageOutcome,
  type GuardTallyResult,
  type GuardVote,
  type InterceptHandler,
  type InterceptNext,
  type KitInstance,
  type KitManifest,
  type RunGuardsOptions,
  type RuntimeContext,
  type SpanAttributes,
  type StoreSlot,
  type WorkspaceLevel,
  type WriteOp,
} from '@neusym/sdk';
import { currentGuardPhase, runInGuardPhase } from './guard-phase.js';
import {
  CODE_GUARD_TIMEOUT_DENIED,
  CODE_KIT_STAGE_TIMEOUT,
  type KitResilienceController,
} from './resilience.js';
import {
  scopeKitCommit,
  createKitDataScope,
  createReadOnlyTenantStoreView,
  eventRunContextOf,
  type KitDataScope,
} from './tenant-store.js';
import type { SpanOptions, Tracer } from './tracer.js';

/** Each stage of a point runs in its own span only at span detail `stages`. */
const STAGE_SPAN: SpanOptions = { stage: true };

interface RegisteredStage<THandler> {
  kitId: string;
  stage: string;
  phase: string;
  phaseIndex: number;
  optional?: boolean;
  handler: THandler;
}

interface GuardEvaluation {
  stageOutcomes: GuardStageOutcome[];
  pendingWrites: WriteOp[];
  pendingEvents: EventInput[];
}

const ACTION_AUTHORIZE_POINT = 'action.authorize';
const GUARD_DECISIONS: ReadonlySet<GuardDecision> = new Set(['allow', 'abstain', 'deny', 'require_approval']);
/** Phase 2 is optimistic: a CAS conflict re-runs Phase 1 on fresh state this many times before failing closed. */
const MAX_GUARD_COMMIT_ATTEMPTS = 3;

function compareStages(
  a: { phaseIndex: number; kitId: string; stage: string },
  b: { phaseIndex: number; kitId: string; stage: string }
): number {
  return a.phaseIndex - b.phaseIndex || compareText(a.kitId, b.kitId) || compareText(a.stage, b.stage);
}

function isActionProposal(value: unknown): value is ActionProposal {
  if (value === null || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.toolName === 'string' &&
    v.toolName.length > 0 &&
    (v.effect === 'read' || v.effect === 'draft' || v.effect === 'execute' || v.effect === 'commit')
  );
}

function isGuardVote(value: unknown): value is GuardVote {
  return (
    value !== null &&
    typeof value === 'object' &&
    GUARD_DECISIONS.has((value as { decision?: GuardDecision }).decision as GuardDecision)
  );
}

function isStoreError(err: unknown): err is StoreError {
  return (
    err instanceof StoreError ||
    (err !== null &&
      typeof err === 'object' &&
      (err as { name?: unknown }).name === 'StoreError' &&
      typeof (err as { code?: unknown }).code === 'string')
  );
}

export class ExtensionExecutor {
  private readonly guards = new Map<string, RegisteredStage<GuardHandler<any>>[]>();
  private readonly intercepts = new Map<string, RegisteredStage<InterceptHandler<any, any>>[]>();
  private readonly collectors = new Map<string, RegisteredStage<CollectHandler<any>>[]>();
  private readonly filters = new Map<string, RegisteredStage<FilterHandler<any>>[]>();
  private readonly kitScopes = new Map<string, KitDataScope>();

  /**
   * @param level The workspace level from the kernel's own composition plan. The level ceiling is
   *   enforced from this value only; `ctx.level` is caller-supplied and never consulted.
   * @param runContextOf What guard Phase 2 events are stamped with for a context. The kernel passes
   *   its own resolver, which reads actor, cause and depth from its record of the context.
   */
  constructor(
    private readonly store: StoreSlot,
    private readonly authorities: ReadonlyMap<string, string>,
    private readonly level: WorkspaceLevel,
    private readonly points: ReadonlyMap<string, ExtensionPointContract>,
    /** Opens a span around every point run and every stage in it. */
    private readonly tracer: Tracer,
    private readonly runContextOf: (ctx: RuntimeContext) => EventRunContext = eventRunContextOf,
    /**
     * Checks the context an intercept stage hands to `next` against the one it was called with (the
     * kernel's binding: same tenant and actor, capture and mode never widened) and returns the copy
     * to pass on. Without it the context is passed on as given.
     */
    private readonly confineContext: (original: RuntimeContext, passed: RuntimeContext, kitId: string) => RuntimeContext = (
      _original,
      passed
    ) => passed,
    private readonly resilience?: KitResilienceController
  ) {}

  registerKit(manifest: KitManifest, instance: KitInstance): void {
    this.kitScopes.set(manifest.id, createKitDataScope(manifest));

    const declaredByKind: Record<ExtensionPointKind, Set<string>> = {
      guard: new Set(),
      intercept: new Set(),
      collect: new Set(),
      filter: new Set(),
    };

    const add = <THandler>(
      registry: Map<string, RegisteredStage<THandler>[]>,
      kind: ExtensionPointKind,
      point: string,
      stage: string,
      phase: string,
      optional: boolean | undefined,
      handler: THandler | undefined
    ): void => {
      if (typeof handler !== 'function') {
        throw new Error(
          `Kit "${manifest.id}" declared ${kind} stage "${stage}" on "${point}" but did not implement it.`
        );
      }
      const phases = this.points.get(point)?.phases[kind];
      const phaseIndex = phases ? phases.indexOf(phase) : -1;
      if (phaseIndex < 0) {
        throw new Error(
          `Kit "${manifest.id}" declared ${kind} stage "${stage}" with unknown phase "${phase}" on "${point}".`
        );
      }
      const list = registry.get(point) ?? [];
      list.push({
        kitId: manifest.id,
        stage,
        phase,
        phaseIndex,
        ...(optional === true ? { optional: true } : {}),
        handler,
      });
      list.sort(compareStages);
      registry.set(point, list);
    };

    for (const c of manifest.contributes) {
      declaredByKind[c.kind].add(c.stage);
      if (c.kind === 'guard') {
        add(this.guards, 'guard', c.point, c.stage, c.phase, c.optional, instance.guards?.[c.stage]);
      } else if (c.kind === 'intercept') {
        add(this.intercepts, 'intercept', c.point, c.stage, c.phase, c.optional, instance.intercepts?.[c.stage]);
      } else if (c.kind === 'collect') {
        add(this.collectors, 'collect', c.point, c.stage, c.phase, c.optional, instance.collectors?.[c.stage]);
      } else if (c.kind === 'filter') {
        add(this.filters, 'filter', c.point, c.stage, c.phase, c.optional, instance.filters?.[c.stage]);
      }
    }

    // Rule 2: Reject undeclared handlers returned by KitInstance
    const checkNoExtra = (kind: ExtensionPointKind, map: Record<string, unknown> | undefined): void => {
      for (const stageName of Object.keys(map ?? {})) {
        if (!declaredByKind[kind].has(stageName)) {
          throw new Error(
            `Kit "${manifest.id}" returned undeclared ${kind} stage "${stageName}" not listed in manifest.contributes.`
          );
        }
      }
    };
    checkNoExtra('guard', instance.guards);
    checkNoExtra('intercept', instance.intercepts);
    checkNoExtra('collect', instance.collectors);
    checkNoExtra('filter', instance.filters);
  }

  /**
   * Two-phase guard voting:
   * - Structural gate for `action.authorize`: the input must be a well-formed proposal and its effect
   *   must fit under the kernel's own workspace level (Z5-Z8). Anything else is denied before any guard runs.
   * - Phase 1: read-only evaluation of every guard in deterministic `(phaseIndex, kitId, stage)` order.
   *   Each guard receives a read-only store view confined to its own kit's collections (Rule 12).
   *   Store writes are refused for the whole async chain of a guard, whichever handle it uses.
   * - Tally: any `deny` -> deny; else any `require_approval` -> require_approval; else authority must `allow` if configured.
   * - Phase 2: one atomic commit of all proposed `commitWrites` and `commitEvents`, ONLY on `allow`.
   *   Each stage may only write its own kit's collections and declared event types.
   *   A CAS conflict re-runs Phase 1 on fresh state; a store refusal fails closed as `deny`.
   */
  async runGuards<TInput>(
    point: string,
    ctx: RuntimeContext,
    input: TInput,
    options?: RunGuardsOptions
  ): Promise<GuardTallyResult> {
    const dryRun = options?.dryRun === true;
    const shouldRecordRefusal = (decision: GuardDecision): boolean => {
      if (decision === 'allow') return false;
      if (!dryRun) return true;
      return decision === 'deny' && options?.recordDeny === true;
    };
    return this.tracer.run(ctx, `guard ${point}`, undefined, { point, ...(dryRun ? { dryRun: true } : {}) }, async (span) => {
      const result = await this.tallyGuards(point, span.ctx, input, dryRun);
      const recorded = shouldRecordRefusal(result.decision)
        ? await this.recordRefusal(point, span.ctx, input, result)
        : undefined;
      span.setAttributes({
        decision: result.decision,
        stages: result.stageOutcomes.length,
        committed: result.committed,
        ...(result.code !== undefined ? { code: result.code } : {}),
        ...(result.decidedBy !== undefined ? { decidedBy: result.decidedBy } : {}),
        ...(recorded !== undefined ? { refusalRecorded: recorded } : {}),
      });
      return result;
    });
  }

  /**
   * Puts a `deny` or `require_approval` on the event log as `guard.refused`, stamped with the guard
   * span's run context, so refusals at every point are recorded the same way whichever kit ran it.
   * Skipped inside another guard's Phase 1, which is read-only (the outer point's result is
   * recorded instead). A failed record never changes the decision; it returns `false`.
   */
  private async recordRefusal<TInput>(
    point: string,
    ctx: RuntimeContext,
    input: TInput,
    result: GuardTallyResult
  ): Promise<boolean> {
    if (currentGuardPhase()) return false;
    const payload: GuardRefusedPayload = {
      point,
      decision: result.decision === 'require_approval' ? 'require_approval' : 'deny',
      code: result.code ?? 'GUARD_DENIED',
      decidedBy: result.decidedBy ?? KERNEL_DECIDER,
      ...(result.authorityKit !== undefined ? { authorityKit: result.authorityKit } : {}),
      ...(point === ACTION_AUTHORIZE_POINT && isActionProposal(input)
        ? { toolName: input.toolName, effect: input.effect }
        : {}),
    };
    try {
      await this.store.commit({
        tenantId: ctx.tenantId,
        events: [
          {
            type: EVENT_GUARD_REFUSED,
            source: KERNEL_EVENT_SOURCE,
            traceId: ctx.traceId,
            payload,
            ...this.runContextOf(ctx),
          },
        ],
      });
      return true;
    } catch {
      // Recovery mode, the event depth limit, or a store failure: the refusal still stands.
      return false;
    }
  }

  private async tallyGuards<TInput>(
    point: string,
    ctx: RuntimeContext,
    input: TInput,
    dryRun = false
  ): Promise<GuardTallyResult> {
    const authorityKit = this.authorities.get(point);

    if (point === ACTION_AUTHORIZE_POINT) {
      if (!isActionProposal(input)) {
        return {
          decision: 'deny',
          code: 'MALFORMED_ACTION_PROPOSAL',
          reason:
            'Action proposal must carry a non-empty "toolName" and an "effect" of read, draft, execute or commit.',
          authorityKit,
          decidedBy: KERNEL_DECIDER,
          stageOutcomes: [],
          committed: false,
        };
      }
      if (!isEffectAllowedAtLevel(this.level, input.effect)) {
        return {
          decision: 'deny',
          code: 'LEVEL_CEILING_DENIED',
          reason: `Action "${input.toolName}" with effect "${input.effect}" is forbidden at workspace level "${this.level}".`,
          authorityKit,
          decidedBy: KERNEL_DECIDER,
          stageOutcomes: [],
          committed: false,
        };
      }
    }

    for (let attempt = 1; ; attempt++) {
      const { stageOutcomes, pendingWrites, pendingEvents } = await this.evaluateGuards(point, ctx, input);

      const firstDeny = stageOutcomes.find((o) => o.vote.decision === 'deny');
      if (firstDeny) {
        return {
          decision: 'deny',
          code: firstDeny.vote.code ?? 'GUARD_DENIED',
          reason: firstDeny.vote.reason ?? `Denied by ${firstDeny.kitId}:${firstDeny.stage}`,
          authorityKit,
          decidedBy: `${firstDeny.kitId}:${firstDeny.stage}`,
          stageOutcomes,
          committed: false,
        };
      }

      const firstApproval = stageOutcomes.find((o) => o.vote.decision === 'require_approval');
      if (firstApproval) {
        return {
          decision: 'require_approval',
          code: firstApproval.vote.code ?? 'APPROVAL_REQUIRED',
          reason:
            firstApproval.vote.reason ?? `Approval required by ${firstApproval.kitId}:${firstApproval.stage}`,
          authorityKit,
          decidedBy: `${firstApproval.kitId}:${firstApproval.stage}`,
          stageOutcomes,
          committed: false,
        };
      }

      if (authorityKit) {
        const authAllow = stageOutcomes.some(
          (o) => o.kitId === authorityKit && o.vote.decision === 'allow'
        );
        if (!authAllow) {
          return {
            decision: 'deny',
            code: 'AUTHORITY_DID_NOT_ALLOW',
            reason: `Designated authority "${authorityKit}" for "${point}" did not return an explicit "allow" vote.`,
            authorityKit,
            decidedBy: authorityKit,
            stageOutcomes,
            committed: false,
          };
        }
      }

      if (dryRun || (pendingWrites.length === 0 && pendingEvents.length === 0)) {
        return { decision: 'allow', authorityKit, stageOutcomes, committed: false };
      }

      // A guard that runs another guard point is still inside Phase 1: nothing may be committed there.
      const outerGuard = currentGuardPhase();
      if (outerGuard) {
        return {
          decision: 'deny',
          code: 'PHASE1_WRITE_FORBIDDEN',
          reason: `Guards on "${point}" proposed writes while guard "${outerGuard.kitId}:${outerGuard.stage}" on "${outerGuard.point}" is being evaluated.`,
          authorityKit,
          decidedBy: KERNEL_DECIDER,
          stageOutcomes,
          committed: false,
        };
      }

      // Phase 2: atomic commit ONLY when the outcome is allow
      try {
        const res = await this.store.commit({
          tenantId: ctx.tenantId,
          writes: pendingWrites,
          events: pendingEvents,
        });
        return {
          decision: 'allow',
          authorityKit,
          stageOutcomes,
          committed: true,
          commitSeq: res.commitSeq,
        };
      } catch (err) {
        if (!isStoreError(err)) throw err;
        if (err.code === 'CAS_CONFLICT' && attempt < MAX_GUARD_COMMIT_ATTEMPTS) continue;
        return {
          decision: 'deny',
          code: err.code === 'CAS_CONFLICT' ? 'GUARD_COMMIT_CONFLICT' : err.code,
          reason: `Guard Phase 2 commit for "${point}" was refused by the store: ${err.message}`,
          authorityKit,
          decidedBy: KERNEL_DECIDER,
          stageOutcomes,
          committed: false,
        };
      }
    }
  }

  /** Phase 1: evaluates every guard without mutating store state and collects their deferred writes. */
  private async evaluateGuards<TInput>(
    point: string,
    ctx: RuntimeContext,
    input: TInput
  ): Promise<GuardEvaluation> {
    const stages = this.guards.get(point) ?? [];
    const stageOutcomes: GuardStageOutcome[] = [];
    const pendingWrites: WriteOp[] = [];
    const pendingEvents: EventInput[] = [];

    for (const s of stages) {
      await this.tracer.run(
        ctx,
        `${s.kitId}:${s.stage}`,
        s.kitId,
        { kind: 'guard', point, phase: s.phase },
        async (span) => {
          try {
            const scope = this.kitScopes.get(s.kitId);
            if (!scope) {
              throw new Error(`Guard "${s.kitId}:${s.stage}" belongs to an unregistered kit.`);
            }
            // Per-kit scoped read-only store view: a guard reads ONLY its own kit's collections.
            const readOnlyStore = createReadOnlyTenantStoreView(this.store, ctx.tenantId, scope);
            const runGuardFn = () =>
              runInGuardPhase(
                { point, kitId: s.kitId, stage: s.stage },
                async () => s.handler({ ctx: span.ctx, store: readOnlyStore }, input)
              );
            const vote: unknown = this.resilience
              ? await this.resilience.runWithTimeout(s.kitId, `${s.kitId}:${s.stage}`, runGuardFn)
              : await runGuardFn();
            if (!isGuardVote(vote)) {
              throw new Error(
                `Guard "${s.kitId}:${s.stage}" returned no valid decision (expected allow, abstain, deny or require_approval).`
              );
            }
            // Phase 2 commits these checked copies, never the vote's own objects, which the guard
            // could still change after this check (while later guards run).
            const scoped = scopeKitCommit(scope, vote.commitWrites, vote.commitEvents, this.runContextOf(span.ctx));
            stageOutcomes.push({ kitId: s.kitId, stage: s.stage, phase: s.phase, vote });
            if (scoped.writes.length) pendingWrites.push(...scoped.writes);
            if (scoped.events.length) pendingEvents.push(...scoped.events);
            span.setAttributes({
              decision: vote.decision,
              ...(vote.code !== undefined ? { code: vote.code } : {}),
            });
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            const errCode =
              (err as { code?: unknown } | null)?.code === CODE_KIT_STAGE_TIMEOUT
                ? CODE_GUARD_TIMEOUT_DENIED
                : 'GUARD_ERROR';
            stageOutcomes.push({
              kitId: s.kitId,
              stage: s.stage,
              phase: s.phase,
              vote: { decision: 'deny', code: errCode, reason: msg },
            });
            span.setAttributes({ decision: 'deny', code: errCode });
            span.setError(errCode);
          }
        },
        STAGE_SPAN
      );
    }

    return { stageOutcomes, pendingWrites, pendingEvents };
  }

  async runIntercepts<TInput, TOutput>(
    point: string,
    ctx: RuntimeContext,
    input: TInput,
    target: InterceptNext<TInput, TOutput>
  ): Promise<TOutput> {
    const stages = this.intercepts.get(point) ?? [];
    return this.tracer.run(ctx, `intercept ${point}`, undefined, { point, stages: stages.length }, (span) => {
      let dispatch: InterceptNext<TInput, TOutput> = target;
      for (let i = stages.length - 1; i >= 0; i--) {
        const stage = stages[i]!;
        const next = dispatch;
        dispatch = (c, inp) =>
          this.tracer.run(
            c,
            `${stage.kitId}:${stage.stage}`,
            stage.kitId,
            { kind: 'intercept', point, phase: stage.phase },
            // The context a stage passes on is checked: a stage cannot run the rest of the chain (and
            // the target, such as a tool call) for another tenant or actor, or with wider capture or mode.
            (stageSpan) =>
              stage.handler(stageSpan.ctx, inp, (passed, passedInput) =>
                next(this.confineContext(stageSpan.ctx, passed, stage.kitId), passedInput)
              ),
            STAGE_SPAN
          );
      }
      return dispatch(span.ctx, input);
    });
  }

  async runContextPipeline<TInput>(
    point: string,
    ctx: RuntimeContext,
    input: TInput,
    initialItems: readonly ContextItem[] = []
  ): Promise<readonly ContextItem[]> {
    const collectors = this.collectors.get(point) ?? [];
    const filters = this.filters.get(point) ?? [];

    return this.tracer.run(ctx, `context ${point}`, undefined, { point, itemsIn: initialItems.length }, async (span) => {
      const items: ContextItem[] = [...initialItems];
      for (const c of collectors) {
        if (c.optional === true && this.resilience && !this.resilience.canExecuteBypassable(c.kitId)) {
          await this.tracer.run(
            span.ctx,
            `${c.kitId}:${c.stage}`,
            c.kitId,
            { kind: 'collect', point, phase: c.phase, circuitShortCircuited: true },
            async () => undefined,
            STAGE_SPAN
          );
          continue;
        }
        const collected = await this.tracer.run(
          span.ctx,
          `${c.kitId}:${c.stage}`,
          c.kitId,
          { kind: 'collect', point, phase: c.phase },
          async (stageSpan) => {
            if (c.optional === true && this.resilience) {
              try {
                const out = await this.resilience.runWithTimeout(c.kitId, `${c.kitId}:${c.stage}`, () =>
                  c.handler(stageSpan.ctx, input)
                );
                this.resilience.recordSuccess(c.kitId);
                stageSpan.setAttributes({ items: out.length });
                return out;
              } catch {
                const opened = this.resilience.recordFailure(c.kitId);
                stageSpan.setAttributes({ degraded: true, ...(opened ? { circuitOpened: true } : {}) });
                return [] as readonly ContextItem[];
              }
            }
            const out = this.resilience
              ? await this.resilience.runWithTimeout(c.kitId, `${c.kitId}:${c.stage}`, () =>
                  c.handler(stageSpan.ctx, input)
                )
              : await c.handler(stageSpan.ctx, input);
            stageSpan.setAttributes({ items: out.length });
            return out;
          },
          STAGE_SPAN
        );
        items.push(...collected);
      }
      const out = await this.applyFilters(point, filters, span.ctx, input, items);
      span.setAttributes(contextOutcomeAttributes(items, out, initialItems.length));
      return out;
    });
  }

  /** Runs only the filter stages of `point` over `items` (no collector runs). */
  async runContextFilters<TInput>(
    point: string,
    ctx: RuntimeContext,
    input: TInput,
    items: readonly ContextItem[]
  ): Promise<readonly ContextItem[]> {
    return this.tracer.run(
      ctx,
      `context ${point}`,
      undefined,
      { point, itemsIn: items.length, filtersOnly: true },
      async (span) => {
        const out = await this.applyFilters(point, this.filters.get(point) ?? [], span.ctx, input, [...items]);
        span.setAttributes(contextOutcomeAttributes(items, out, items.length));
        return out;
      }
    );
  }

  private async applyFilters<TInput>(
    point: string,
    filters: readonly RegisteredStage<FilterHandler<any>>[],
    ctx: RuntimeContext,
    input: TInput,
    items: readonly ContextItem[]
  ): Promise<readonly ContextItem[]> {
    let current: readonly ContextItem[] = items;
    for (const f of filters) {
      const before = current;
      current = await this.tracer.run(
        ctx,
        `${f.kitId}:${f.stage}`,
        f.kitId,
        { kind: 'filter', point, phase: f.phase, in: before.length },
        async (span) => {
          const after = this.resilience
            ? await this.resilience.runWithTimeout(f.kitId, `${f.kitId}:${f.stage}`, () =>
                f.handler(span.ctx, input, before)
              )
            : await f.handler(span.ctx, input, before);
          span.setAttributes(filterOutcomeAttributes(before, after));
          return after;
        },
        STAGE_SPAN
      );
    }
    return current;
  }
}

/** Decider named on outcomes the kernel itself settles (malformed proposal, level ceiling, refused commit). */
const KERNEL_DECIDER = 'kernel';
/** At most this many dropped item sources are listed on a filter span. */
const MAX_LISTED_DROPS = 10;

function itemKey(item: ContextItem): string {
  return `${item.kind}:${item.source}:${item.id}`;
}

/** What a filter did, as counts and the kind:source of dropped items (never their content). */
function filterOutcomeAttributes(
  before: readonly ContextItem[],
  after: readonly ContextItem[]
): SpanAttributes {
  const kept = new Set(after.map(itemKey));
  const dropped = before.filter((item) => !kept.has(itemKey(item)));
  const taintedBefore = new Set(before.filter((i) => i.tainted).map(itemKey));
  const newlyTainted = after.filter((i) => i.tainted && !taintedBefore.has(itemKey(i))).length;
  return {
    out: after.length,
    dropped: dropped.length,
    newlyTainted,
    ...(dropped.length > 0
      ? { droppedSources: dropped.slice(0, MAX_LISTED_DROPS).map((i) => `${i.kind}:${i.source}`) }
      : {}),
  };
}

function contextOutcomeAttributes(
  items: readonly ContextItem[],
  out: readonly ContextItem[],
  initialCount: number
): SpanAttributes {
  return {
    collected: items.length - initialCount,
    itemsOut: out.length,
    dropped: Math.max(0, items.length - out.length),
    tainted: out.filter((i) => i.tainted).length,
  };
}
