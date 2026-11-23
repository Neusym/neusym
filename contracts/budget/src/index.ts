import assert from 'node:assert/strict';
import type { EventContract, PortContract, RuntimeContext } from '@nsym/sdk';
import contractJson from '../contract.json' with { type: 'json' };

export const BUDGET_PORT = 'budget@1' as const;

export const BUDGET_CONTRACT: PortContract = {
  port: BUDGET_PORT,
  kind: 'kit',
  capabilities: contractJson.capabilities,
  description: contractJson.description,
};

export const EVENT_BUDGET_EXCEEDED = 'budget.exceeded' as const;
export const EVENT_KILL_SWITCH_CHANGED = 'kill_switch.changed' as const;

/** The events this contract owns. */
export const BUDGET_EVENTS: readonly EventContract[] = contractJson.events as readonly EventContract[];

export interface BudgetExceededPayload {
  readonly scopeId: string;
  readonly usedTokens: number;
  readonly usedCostUsd: number;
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

/**
 * The budget scope a piece of work is charged to: its goal, else an explicit scope, else its task.
 * Callers pass whatever they know; every `budget@1` caller and provider uses this one rule, so a
 * step check and the usage it records always meet on the same ledger.
 */
export function budgetScopeFor(target: BudgetTarget): string | undefined {
  return target.goalId ?? target.scopeId ?? target.taskId;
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

export interface BudgetLimits {
  maxSteps?: number;
  maxActions?: number;
  maxCostUsd?: number;
  maxTokens?: number;
}

export interface BudgetLedger {
  scopeId: string;
  limits: BudgetLimits;
  usedSteps: number;
  usedActions: number;
  usedTokens: number;
  usedCostUsd: number;
  /**
   * Tokens and cost set aside for model calls in flight, by run id (a run makes one model call at a
   * time). A provider's `harness.step` guard reserves them before the call, and `recordModelUsage`
   * (or `releaseTokenReservation`, for a call that failed) frees them, so runs sharing a scope never
   * ask for the same tokens or the same money at once.
   */
  reservations?: Readonly<Record<string, TokenReservation>>;
}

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

/** Tokens (input and output) reserved on a scope by every run except `exceptRunId`. */
export function reservedTokens(ledger: BudgetLedger, exceptRunId?: string): number {
  let total = 0;
  for (const [runId, r] of Object.entries(ledger.reservations ?? {})) {
    if (runId !== exceptRunId) total += r.tokens;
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
  const own = runId !== undefined ? ledger.reservations?.[runId] : undefined;
  if (own !== undefined && own.step === step) return Math.max(1, own.tokens - (own.inputTokens ?? 0));
  const max = ledger.limits.maxTokens;
  if (max === undefined) return undefined;
  return Math.max(1, max - ledger.usedTokens - reservedTokens(ledger, runId));
}

export interface ModelUsageRecord {
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
}

export interface BudgetPort {
  setScopeBudget(ctx: RuntimeContext, scopeId: string, limits: BudgetLimits): Promise<BudgetLedger>;
  getScopeBudget(ctx: RuntimeContext, scopeId: string): Promise<BudgetLedger | undefined>;
  setKillSwitch(ctx: RuntimeContext, enabled: boolean, reason?: string): Promise<void>;
  isKillSwitchEnabled(ctx: RuntimeContext): Promise<boolean>;
  /**
   * Adds one model call's tokens and cost to a scope's ledger right away, so the next step's
   * budget check already sees them, and frees the tokens `ctx.runId` reserved for the call.
   * `usageKey` identifies the call: recording the same key again (including through the
   * `model.called` event that carries it) counts nothing, though the reservation is still freed.
   * Returns the ledger after the call, or `undefined` when the scope has no budget.
   */
  recordModelUsage(
    ctx: RuntimeContext,
    scopeId: string,
    usage: ModelUsageRecord,
    usageKey: string
  ): Promise<BudgetLedger | undefined>;
  /** Frees the tokens `ctx.runId` reserved on a scope, for a model call that failed and used none. */
  releaseTokenReservation(ctx: RuntimeContext, scopeId: string): Promise<void>;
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

          const updated = await budget.setScopeBudget(ctx, 'scope-1', { maxSteps: 10, maxCostUsd: 2.5 });
          assert.equal(updated.limits.maxSteps, 10);
          assert.equal(updated.limits.maxCostUsd, 2.5);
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
          assert.equal(await budget.recordModelUsage(ctx, 'no-budget', usage, 'call-0'), undefined);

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
      name: 'charges work to its goal, else its explicit scope, else its task',
      run: async () => {
        assert.equal(budgetScopeFor({ goalId: 'g', scopeId: 's', taskId: 't' }), 'g');
        assert.equal(budgetScopeFor({ scopeId: 's', taskId: 't' }), 's');
        assert.equal(budgetScopeFor({ taskId: 't' }), 't');
        assert.equal(budgetScopeFor({}), undefined);
      },
    },
  ];
}
