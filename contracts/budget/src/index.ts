import assert from 'node:assert/strict';
import type { EventContract, PortContract, RuntimeContext } from '@neusym/sdk';
import contractJson from '../contract.json' with { type: 'json' };

export const BUDGET_PORT = 'budget@1' as const;

export const BUDGET_CONTRACT: PortContract = {
  port: BUDGET_PORT,
  kind: 'kit',
  capabilities: contractJson.capabilities,
  /**
   * The tenant's kill switch is the host's to throw (an operator, through the CLI or the server).
   * `setScopeBudget` is not host only: evals sets the budget of the scope its trial runs in.
   */
  hostMembers: contractJson.hostMembers,
  description: contractJson.description,
};

export const EVENT_BUDGET_EXCEEDED = 'budget.exceeded' as const;
export const EVENT_BUDGET_THRESHOLD_REACHED = 'budget.threshold_reached' as const;
export const EVENT_KILL_SWITCH_CHANGED = 'kill_switch.changed' as const;

/** The events this contract owns. */
export const BUDGET_EVENTS: readonly EventContract[] = contractJson.events as readonly EventContract[];

export interface BudgetExceededPayload {
  readonly scopeId: string;
  readonly usedTokens: number;
  readonly usedCostUsd: number;
}

export type BudgetLimitKind = 'tokens' | 'cost' | 'steps' | 'actions';

export interface BudgetThresholdReachedPayload {
  readonly scopeId: string;
  readonly limitKind: BudgetLimitKind;
  readonly ratio: number;
  readonly used: number;
  readonly limit: number;
}

export interface KillSwitchChangedPayload {
  readonly enabled: boolean;
  readonly reason?: string;
}

/** What a piece of work can be charged to. */
export interface BudgetTarget {
  readonly goalId?: string;
  readonly scopeId?: string;
  readonly taskId?: string;
}

/** `id` when it names something (a non-blank string), else `undefined`. */
function namedId(id: unknown): string | undefined {
  return typeof id === 'string' && id.trim().length > 0 ? id : undefined;
}

/**
 * The budget scope a piece of work is charged to: its goal, else an explicit scope, else its task.
 * Callers pass whatever they know; every `budget@1` caller and provider uses this one rule, so a
 * step check and the usage it records always meet on the same ledger. A blank id counts as absent
 * (contract review #1): an empty `goalId` from a trigger must not stand in for the task's own scope,
 * because a provider reads "no scope" as "no limit".
 */
export function budgetScopeFor(target: BudgetTarget): string | undefined {
  return namedId(target.goalId) ?? namedId(target.scopeId) ?? namedId(target.taskId);
}

/**
 * Whether a scope has room for more work: no ledger (nothing charged or limited yet) or no limit
 * reached. The kill switch is not part of it (`isKillSwitchEnabled`).
 */
export function budgetHasRoom(ledger: BudgetLedger | undefined, nowMs: number): boolean {
  if (!ledger) return true;
  const l = ledger.limits;
  if (l.maxSteps !== undefined && ledger.usedSteps >= l.maxSteps) return false;
  if (l.maxActions !== undefined && ledger.usedActions >= l.maxActions) return false;
  if (l.maxTokens !== undefined && ledger.usedTokens >= l.maxTokens) return false;
  if (l.maxCostUsd !== undefined && ledger.usedCostUsd >= l.maxCostUsd) return false;
  return !(l.maxDurationMs !== undefined && ledger.firstActivityAtMs !== undefined && nowMs - ledger.firstActivityAtMs >= l.maxDurationMs);
}

/** Halt codes a `budget@1` provider's step guard refuses a step with. */
export const HALT_KILL_SWITCH_ACTIVE = 'KILL_SWITCH_ACTIVE' as const;
/**
 * Refusal code when a step's model call does not fit in what a scope has left only because other
 * runs' model calls in flight reserved it. Transient, not exhaustion: an executor requeues the run
 * (with backoff) instead of halting it, which is why it deliberately does not start with
 * `BUDGET_HALT_CODE_PREFIX`. A call that would not fit even with no other reservation is refused
 * with `BUDGET_TOKENS_EXCEEDED` or `BUDGET_COST_EXCEEDED` instead.
 */
export const HALT_TOKENS_RESERVED = 'TOKENS_RESERVED' as const;
/**
 * Prefix of every limit a step guard can find exhausted (`BUDGET_STEPS_EXCEEDED`,
 * `BUDGET_TOKENS_EXCEEDED`, ...), so code matching it reads "the budget is spent". Transient refusals
 * (`HALT_TOKENS_RESERVED`) never carry it.
 */
export const BUDGET_HALT_CODE_PREFIX = 'BUDGET_' as const;
export const HALT_BUDGET_DURATION_EXCEEDED = 'BUDGET_DURATION_EXCEEDED' as const;
export const HALT_BUDGET_VELOCITY_EXCEEDED = 'BUDGET_VELOCITY_EXCEEDED' as const;
export const HALT_BUDGET_STEPS_EXCEEDED = 'BUDGET_STEPS_EXCEEDED' as const;
export const HALT_BUDGET_ACTIONS_EXCEEDED = 'BUDGET_ACTIONS_EXCEEDED' as const;
export const HALT_BUDGET_TOKENS_EXCEEDED = 'BUDGET_TOKENS_EXCEEDED' as const;
export const HALT_BUDGET_COST_EXCEEDED = 'BUDGET_COST_EXCEEDED' as const;
/** A model call whose price the provider cannot tell, on a scope with a cost limit: refused, never run unmetered. */
export const HALT_BUDGET_COST_UNPRICED = 'BUDGET_COST_UNPRICED' as const;
/**
 * A `delegation.spawn` refused because the parent's scope has spent one of its limits: no sub-task
 * starts on an exhausted budget.
 */
export const CODE_BUDGET_EXCEEDED = 'BUDGET_EXCEEDED' as const;
/** A reservation naming a run claim the provider cannot check (no `tasks@1`): refused, never skipped. */
export const CODE_FENCE_UNVERIFIABLE = 'FENCE_UNVERIFIABLE' as const;

export interface BudgetLimits {
  maxSteps?: number;
  maxActions?: number;
  maxCostUsd?: number;
  maxTokens?: number;
  /** Wall-clock duration cap in milliseconds from the first live step, action, or usage on this scope. */
  maxDurationMs?: number;
  /** Rolling spend rate circuit-breaker ceiling in USD within `velocityWindowMs`. */
  maxSpendPerWindowUsd?: number;
  /** Rolling velocity window length in milliseconds (default 60_000 when `maxSpendPerWindowUsd` is set). */
  velocityWindowMs?: number;
}

export interface SpendVelocityBucket {
  readonly windowStartMs: number;
  readonly costUsd: number;
}

export interface AttemptReservation {
  readonly attemptId: string;
  readonly runId?: string;
  readonly claimEpoch?: number;
  readonly tokens: number;
  readonly costUsd?: number;
  readonly modelId?: string;
  /** `uncertain`: the attempt may have been billed and nobody has said. It keeps its hold. */
  readonly state: 'active' | 'uncertain';
  readonly reservedAtMs: number;
  /** An `active` reservation not settled or released by now becomes `uncertain`. */
  readonly expiresAtMs: number;
  readonly uncertainReason?: string;
}

export interface BudgetLedger {
  scopeId: string;
  limits: BudgetLimits;
  usedSteps: number;
  usedActions: number;
  usedTokens: number;
  usedCostUsd: number;
  /** Timestamp (`ctx.nowMs()`) of the first live step, action, or usage on this scope (used for `maxDurationMs`). */
  firstActivityAtMs?: number;
  /**
   * Tokens and cost set aside for model calls in flight, by run id (a run makes one model call at a
   * time). A provider's `harness.step` guard reserves them before the call, and `recordModelUsage`
   * (or `releaseTokenReservation`, for a call that failed) frees them, so runs sharing a scope never
   * ask for the same tokens or the same money at once.
   */
  reservations?: Readonly<Record<string, TokenReservation>>;
  /**
   * Tokens and cost set aside for individual model call attempts (for example by an external proxy
   * serving a CLI agent that makes concurrent calls), keyed by `attemptId`.
   */
  attemptReservations?: Readonly<Record<string, AttemptReservation>>;
  /** Rolling sub-window spend buckets used to enforce `maxSpendPerWindowUsd` velocity breaker. */
  spendWindowBuckets?: readonly SpendVelocityBucket[];
}

export interface ReserveAttemptInput {
  readonly scopeId: string;
  readonly attemptId: string;
  /**
   * With `claimEpoch`: the reservation is refused unless this claim still holds the run
   * (`FENCE_STALE`), or when the provider cannot read the run's claim (`FENCE_UNVERIFIABLE`).
   * Alone, it only names the run the reservation is for.
   */
  readonly runId?: string;
  /** Requires `runId`. */
  readonly claimEpoch?: number;
  readonly maxTokens: number;
  readonly maxCostUsd?: number;
  readonly modelId?: string;
  readonly ttlMs?: number;
}

export const CODE_BUDGET_SCOPE_NOT_FOUND = 'BUDGET_SCOPE_NOT_FOUND' as const;

export type ReserveAttemptCode =
  | 'KILL_SWITCH_ACTIVE'
  | 'FENCE_STALE'
  /** A run claim was given but the provider cannot check it (no `tasks@1`): refused, never skipped. */
  | 'FENCE_UNVERIFIABLE'
  /** Scope has no ledger (and no `defaultLimits`): refused rather than running unmetered. */
  | 'BUDGET_SCOPE_NOT_FOUND'
  | 'TOKENS_RESERVED'
  | 'BUDGET_TOKENS_EXCEEDED'
  | 'BUDGET_COST_EXCEEDED'
  | 'BUDGET_COST_UNPRICED'
  | 'BUDGET_DURATION_EXCEEDED'
  | 'BUDGET_VELOCITY_EXCEEDED';

export type ReserveAttemptResult =
  | { readonly ok: true; readonly ledger?: BudgetLedger }
  | { readonly ok: false; readonly code: ReserveAttemptCode; readonly reason: string };

/** What one run has set aside on a scope for the model call it is about to make. */
export interface TokenReservation {
  /** Every token the call may use: its estimated input plus its output cap. */
  readonly tokens: number;
  /**
   * The part of `tokens` that is the call's estimated input; the rest caps its output. Absent (a
   * reservation made before inputs were reserved) means 0.
   */
  readonly inputTokens?: number;
  /** The most the call may cost, in USD. Absent when the model's prices were not known. */
  readonly costUsd?: number;
  /** The executor step that reserved them. */
  readonly step: number;
  /** When they were reserved (`ctx.nowMs()`); a provider lets a reservation that is never freed lapse. */
  readonly reservedAtMs: number;
}

/** Tokens (input and output) reserved on a scope by every run except `exceptRunId`, plus every attempt reservation. */
export function reservedTokens(ledger: BudgetLedger, exceptRunId?: string): number {
  let total = 0;
  for (const [runId, r] of Object.entries(ledger.reservations ?? {})) {
    if (runId !== exceptRunId) total += r.tokens;
  }
  for (const a of Object.values(ledger.attemptReservations ?? {})) {
    total += a.tokens;
  }
  return total;
}

/**
 * The most output tokens a run's model call at `step` may ask for: the output part of what the run
 * reserved for that step, else, on a scope with a token limit, what the scope has neither used nor
 * reserved for other calls (`undefined` without one). Never below 1, since a model request needs a
 * positive limit.
 */
export function modelCallAllowance(ledger: BudgetLedger, runId: string | undefined, step: number): number | undefined {
  // The run's reservation for this step caps the call first: it also carries a per-call ceiling on
  // a scope without maxTokens (review #63), and a cost cap (§7 #13). Its input part is for what the
  // call reads, so it is not the model's to write.
  const own =
    runId !== undefined && ledger.reservations !== undefined && Object.hasOwn(ledger.reservations, runId)
      ? ledger.reservations[runId]
      : undefined;
  if (own !== undefined && own.step === step) return atLeastOneToken(own.tokens - (own.inputTokens ?? 0));
  const max = ledger.limits.maxTokens;
  if (max === undefined) return undefined;
  return atLeastOneToken(max - ledger.usedTokens - reservedTokens(ledger, runId));
}

/** A whole, positive token count: 1 for anything below 1 or not a finite number (a corrupt ledger caps hardest). */
function atLeastOneToken(n: number): number {
  return Number.isFinite(n) ? Math.max(1, Math.floor(n)) : 1;
}

export interface ModelUsageRecord {
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
}

/**
 * The usage a ledger counts for one model call (contract review #2): each token count as a whole
 * non-negative number and the cost as a finite non-negative one, with anything else (negative, NaN,
 * infinite, not a number, absent) counted as 0. Usage only ever adds to a ledger, so a misbehaving
 * driver can under-report a call but never hand a scope its budget back.
 */
export function countableModelUsage(usage: Partial<ModelUsageRecord> | undefined): ModelUsageRecord {
  const amount = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);
  return {
    inputTokens: Math.ceil(amount(usage?.inputTokens)),
    outputTokens: Math.ceil(amount(usage?.outputTokens)),
    costUsd: amount(usage?.costUsd),
  };
}

export interface BudgetPort {
  setScopeBudget(ctx: RuntimeContext, scopeId: string, limits: BudgetLimits): Promise<BudgetLedger>;
  getScopeBudget(ctx: RuntimeContext, scopeId: string): Promise<BudgetLedger | undefined>;
  /**
   * Turns the tenant's kill switch on or off. Host only (`hostMembers`): a kit could otherwise halt
   * every run of the tenant, or let them go on after an operator stopped them.
   */
  setKillSwitch(ctx: RuntimeContext, enabled: boolean, reason?: string): Promise<void>;
  isKillSwitchEnabled(ctx: RuntimeContext): Promise<boolean>;
  /**
   * Adds one model call's tokens and cost to a scope's ledger right away, so the next step's
   * budget check already sees them, and frees the tokens `ctx.runId` reserved for the call.
   * `usageKey` identifies the call: recording the same key again (including through the
   * `model.called` event that carries it) counts nothing, though the reservation is still freed.
   * Counts `countableModelUsage(usage)`: a negative or non-finite figure adds nothing and never
   * lowers what the scope has used. Returns the ledger after the call, or `undefined` when the
   * scope has no budget.
   */
  recordModelUsage(
    ctx: RuntimeContext,
    scopeId: string,
    usage: ModelUsageRecord,
    usageKey: string
  ): Promise<BudgetLedger | undefined>;
  /** Frees the tokens `ctx.runId` reserved on a scope, for a model call that failed and used none. */
  releaseTokenReservation(ctx: RuntimeContext, scopeId: string): Promise<void>;
  /** Reserves tokens and cost for one model call attempt (idempotent per `attemptId`). */
  reserveAttempt?(ctx: RuntimeContext, input: ReserveAttemptInput): Promise<ReserveAttemptResult>;
  /** Charges actual usage for one attempt once (`attempt:<attemptId>`) and frees its reservation atomically. */
  settleAttempt?(
    ctx: RuntimeContext,
    scopeId: string,
    attemptId: string,
    usage: ModelUsageRecord
  ): Promise<BudgetLedger | undefined>;
  /** Marks an active attempt reservation as `uncertain` (retaining its hold until reconciled). */
  markAttemptUncertain?(ctx: RuntimeContext, scopeId: string, attemptId: string, reason: string): Promise<void>;
  /** Releases an attempt reservation when the attempt never incurred usage. */
  releaseAttempt?(ctx: RuntimeContext, scopeId: string, attemptId: string): Promise<void>;
}

export interface BudgetContractFixture {
  budget: BudgetPort;
  ctx: RuntimeContext;
  otherTenantCtx: RuntimeContext;
  cleanup?: () => Promise<void> | void;
}

export type BudgetContractFixtureBuilder = () => Promise<BudgetContractFixture> | BudgetContractFixture;

export interface BudgetContractCase {
  name: string;
  run(): Promise<void>;
}

export function buildBudgetContractCases(
  createFixture: BudgetContractFixtureBuilder
): readonly BudgetContractCase[] {
  const withFixture = async (body: (f: BudgetContractFixture) => Promise<void>): Promise<void> => {
    const fixture = await createFixture();
    try {
      await body(fixture);
    } finally {
      await fixture.cleanup?.();
    }
  };

  return [
    {
      name: 'persists and updates scope budgets per tenant without resetting usage',
      run: () =>
        withFixture(async ({ budget, ctx, otherTenantCtx }) => {
          assert.equal(await budget.getScopeBudget(ctx, 'scope-1'), undefined);
          const created = await budget.setScopeBudget(ctx, 'scope-1', { maxSteps: 5, maxActions: 3 });
          assert.equal(created.scopeId, 'scope-1');
          assert.equal(created.usedSteps, 0);
          assert.equal(created.limits.maxSteps, 5);

          const fetched = await budget.getScopeBudget(ctx, 'scope-1');
          assert.deepEqual(fetched?.limits, { maxSteps: 5, maxActions: 3 });
          assert.equal(await budget.getScopeBudget(otherTenantCtx, 'scope-1'), undefined);

          // contract review #2: usage counted before a limit change survives it.
          await budget.setScopeBudget(ctx, 'scope-1', { maxSteps: 5, maxTokens: 1000 });
          await budget.recordModelUsage(ctx, 'scope-1', { inputTokens: 30, outputTokens: 12, costUsd: 0.1 }, 'keep-1');
          const updated = await budget.setScopeBudget(ctx, 'scope-1', { maxSteps: 10, maxCostUsd: 2.5 });
          assert.equal(updated.limits.maxSteps, 10);
          assert.equal(updated.limits.maxCostUsd, 2.5);
          assert.equal(updated.usedTokens, 42);
          assert.equal(updated.usedCostUsd, 0.1);
          assert.equal((await budget.getScopeBudget(ctx, 'scope-1'))?.usedTokens, 42);
        }),
    },
    {
      name: 'toggles kill switch per tenant independently',
      run: () =>
        withFixture(async ({ budget, ctx, otherTenantCtx }) => {
          assert.equal(await budget.isKillSwitchEnabled(ctx), false);
          await budget.setKillSwitch(ctx, true, 'emergency');
          assert.equal(await budget.isKillSwitchEnabled(ctx), true);
          assert.equal(await budget.isKillSwitchEnabled(otherTenantCtx), false);

          await budget.setKillSwitch(ctx, false, 'resumed');
          assert.equal(await budget.isKillSwitchEnabled(ctx), false);
        }),
    },
    {
      name: 'records model usage immediately and counts each usage key once',
      run: () =>
        withFixture(async ({ budget, ctx, otherTenantCtx }) => {
          const usage = { inputTokens: 100, outputTokens: 40, costUsd: 0.25 };
          const unbudgeted = await budget.recordModelUsage(ctx, 'no-budget', usage, 'call-0');
          if (unbudgeted !== undefined) {
            assert.deepEqual(unbudgeted.limits, {});
            assert.equal(unbudgeted.usedTokens, 140);
            assert.equal(unbudgeted.usedCostUsd, 0.25);
          }

          await budget.setScopeBudget(ctx, 'scope-u', { maxTokens: 1000, maxCostUsd: 1 });
          const first = await budget.recordModelUsage(ctx, 'scope-u', usage, 'call-1');
          assert.equal(first?.usedTokens, 140);
          assert.equal(first?.usedCostUsd, 0.25);

          const repeated = await budget.recordModelUsage(ctx, 'scope-u', usage, 'call-1');
          assert.equal(repeated?.usedTokens, 140);

          await budget.recordModelUsage(ctx, 'scope-u', usage, 'call-2');
          assert.equal((await budget.getScopeBudget(ctx, 'scope-u'))?.usedTokens, 280);
          assert.equal(await budget.getScopeBudget(otherTenantCtx, 'scope-u'), undefined);
        }),
    },
    {
      name: 'contract review #2: never gives a scope its budget back for negative or non-finite usage',
      run: () =>
        withFixture(async ({ budget, ctx }) => {
          await budget.setScopeBudget(ctx, 'scope-n', { maxTokens: 100, maxCostUsd: 1 });
          await budget.recordModelUsage(ctx, 'scope-n', { inputTokens: 80, outputTokens: 20, costUsd: 1 }, 'spent');
          for (const [key, usage] of [
            ['negative', { inputTokens: -200, outputTokens: -10, costUsd: -5 }],
            ['nan', { inputTokens: Number.NaN, outputTokens: Number.NaN, costUsd: Number.NaN }],
            ['infinite', { inputTokens: Number.NEGATIVE_INFINITY, outputTokens: 0, costUsd: Number.NEGATIVE_INFINITY }],
          ] as const) {
            await budget.recordModelUsage(ctx, 'scope-n', usage, key);
            const ledger = await budget.getScopeBudget(ctx, 'scope-n');
            assert.equal(ledger?.usedTokens, 100, `${key} usage must not change usedTokens`);
            assert.equal(ledger?.usedCostUsd, 1, `${key} usage must not change usedCostUsd`);
          }
        }),
    },
    {
      name: 'charges work to its goal, else its explicit scope, else its task',
      run: async () => {
        assert.equal(budgetScopeFor({ goalId: 'g', scopeId: 's', taskId: 't' }), 'g');
        assert.equal(budgetScopeFor({ scopeId: 's', taskId: 't' }), 's');
        assert.equal(budgetScopeFor({ taskId: 't' }), 't');
        assert.equal(budgetScopeFor({}), undefined);
        // contract review #1: a blank id is no id, so it never hides the scope behind it.
        assert.equal(budgetScopeFor({ goalId: '', scopeId: 's', taskId: 't' }), 's');
        assert.equal(budgetScopeFor({ goalId: '  ', scopeId: '', taskId: 't' }), 't');
        assert.equal(budgetScopeFor({ goalId: '', scopeId: '', taskId: '' }), undefined);
      },
    },
    {
      name: 'contract review #2: a model call is always allowed at least one whole token',
      run: async () => {
        const ledger = (over: Partial<BudgetLedger>): BudgetLedger => ({
          scopeId: 's',
          limits: { maxTokens: 100 },
          usedSteps: 0,
          usedActions: 0,
          usedTokens: 0,
          usedCostUsd: 0,
          ...over,
        });
        assert.equal(modelCallAllowance(ledger({ usedTokens: Number.NaN }), 'r', 0), 1);
        assert.equal(modelCallAllowance(ledger({ usedTokens: 500 }), 'r', 0), 1);
        assert.equal(modelCallAllowance(ledger({ usedTokens: 10.5 }), 'r', 0), 89);
        const reserved = ledger({ reservations: { r: { tokens: Number.NaN, step: 3, reservedAtMs: 0 } } });
        assert.equal(modelCallAllowance(reserved, 'r', 3), 1);
        assert.equal(modelCallAllowance(ledger({}), 'toString', 0), 100);
      },
    },
    {
      name: 'contract review #2: counts only finite non-negative usage',
      run: async () => {
        assert.deepEqual(countableModelUsage({ inputTokens: 10.2, outputTokens: 3, costUsd: 0.5 }), {
          inputTokens: 11,
          outputTokens: 3,
          costUsd: 0.5,
        });
        assert.deepEqual(countableModelUsage({ inputTokens: -1, outputTokens: Number.NaN, costUsd: Number.POSITIVE_INFINITY }), {
          inputTokens: 0,
          outputTokens: 0,
          costUsd: 0,
        });
        assert.deepEqual(countableModelUsage(undefined), { inputTokens: 0, outputTokens: 0, costUsd: 0 });
        assert.deepEqual(
          countableModelUsage({ inputTokens: '5' as unknown as number, outputTokens: 2, costUsd: null as unknown as number }),
          { inputTokens: 0, outputTokens: 2, costUsd: 0 }
        );
      },
    },
    {
      name: 'attempt reservations reserve, settle once, mark uncertain, and release per scope when provided',
      run: () =>
        withFixture(async ({ budget, ctx }) => {
          if (!budget.reserveAttempt || !budget.settleAttempt || !budget.markAttemptUncertain || !budget.releaseAttempt) {
            return;
          }
          // Missing ledger fails closed so an external proxy never meters nothing on an unknown scope.
          const missingScope = await budget.reserveAttempt(ctx, {
            scopeId: 'scope-missing',
            attemptId: 'a-missing',
            maxTokens: 100,
            maxCostUsd: 0.1,
          });
          assert.equal(missingScope.ok, false);
          if (!missingScope.ok) assert.equal(missingScope.code, CODE_BUDGET_SCOPE_NOT_FOUND);

          await budget.setScopeBudget(ctx, 'scope-att', { maxTokens: 1000, maxCostUsd: 1.0 });

          // Unpriced attempt on a cost-capped scope is refused
          const unpriced = await budget.reserveAttempt(ctx, { scopeId: 'scope-att', attemptId: 'a0', maxTokens: 100 });
          assert.equal(unpriced.ok, false);
          if (!unpriced.ok) assert.equal(unpriced.code, 'BUDGET_COST_UNPRICED');

          // Reserve 600 tokens / $0.60
          const r1 = await budget.reserveAttempt(ctx, {
            scopeId: 'scope-att',
            attemptId: 'a1',
            maxTokens: 600,
            maxCostUsd: 0.6,
          });
          assert.equal(r1.ok, true);
          // Idempotent repeat of same attemptId succeeds
          const r1Dup = await budget.reserveAttempt(ctx, {
            scopeId: 'scope-att',
            attemptId: 'a1',
            maxTokens: 600,
            maxCostUsd: 0.6,
          });
          assert.equal(r1Dup.ok, true);

          // Second attempt competing for remaining $0.60 gets TOKENS_RESERVED (fits if a1 finishes)
          const r2 = await budget.reserveAttempt(ctx, {
            scopeId: 'scope-att',
            attemptId: 'a2',
            maxTokens: 600,
            maxCostUsd: 0.6,
          });
          assert.equal(r2.ok, false);
          if (!r2.ok) assert.equal(r2.code, 'TOKENS_RESERVED');

          // Marking a1 uncertain retains its hold; an attempt that fits tokens but exceeds cost gets BUDGET_COST_EXCEEDED
          await budget.markAttemptUncertain(ctx, 'scope-att', 'a1', 'PROXY_CRASHED');
          const r2AfterUncertain = await budget.reserveAttempt(ctx, {
            scopeId: 'scope-att',
            attemptId: 'a2',
            maxTokens: 200,
            maxCostUsd: 0.6,
          });
          assert.equal(r2AfterUncertain.ok, false);
          if (!r2AfterUncertain.ok) assert.equal(r2AfterUncertain.code, 'BUDGET_COST_EXCEEDED');

          // Settle a1 twice -> charged once, reservation removed
          const settled1 = await budget.settleAttempt(ctx, 'scope-att', 'a1', {
            inputTokens: 200,
            outputTokens: 50,
            costUsd: 0.25,
          });
          assert.equal(settled1?.usedTokens, 250);
          assert.equal(settled1?.usedCostUsd, 0.25);
          assert.equal(settled1?.attemptReservations?.a1, undefined);

          const settled2 = await budget.settleAttempt(ctx, 'scope-att', 'a1', {
            inputTokens: 200,
            outputTokens: 50,
            costUsd: 0.25,
          });
          assert.equal(settled2?.usedTokens, 250);

          // Now a2 fits, and releaseAttempt frees it cleanly
          const r2Ok = await budget.reserveAttempt(ctx, {
            scopeId: 'scope-att',
            attemptId: 'a2',
            maxTokens: 500,
            maxCostUsd: 0.5,
          });
          assert.equal(r2Ok.ok, true);
          await budget.releaseAttempt(ctx, 'scope-att', 'a2');
          assert.equal((await budget.getScopeBudget(ctx, 'scope-att'))?.attemptReservations?.a2, undefined);
        }),
    },
    {
      name: 'persists maxDurationMs and preserves firstActivityAtMs across limit updates',
      run: () =>
        withFixture(async ({ budget, ctx }) => {
          const created = await budget.setScopeBudget(ctx, 'scope-dur', { maxDurationMs: 60_000 });
          assert.equal(created.limits.maxDurationMs, 60_000);
          const charged = await budget.recordModelUsage(
            ctx,
            'scope-dur',
            { inputTokens: 10, outputTokens: 5, costUsd: 0.01 },
            'dur-1'
          );
          assert.equal(typeof charged?.firstActivityAtMs, 'number');
          const updated = await budget.setScopeBudget(ctx, 'scope-dur', { maxDurationMs: 120_000, maxSteps: 5 });
          assert.equal(updated.limits.maxDurationMs, 120_000);
          assert.equal(updated.firstActivityAtMs, charged?.firstActivityAtMs);
        }),
    },
  ];
}
