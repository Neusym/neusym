import {
  BUDGET_CONTRACT,
  BUDGET_EVENTS,
  BUDGET_PORT,
  budgetScopeFor,
  EVENT_BUDGET_EXCEEDED,
  EVENT_KILL_SWITCH_CHANGED,
  HALT_KILL_SWITCH_ACTIVE,
  type BudgetExceededPayload,
  type BudgetLedger,
  type BudgetLimits,
  type BudgetPort,
  type KillSwitchChangedPayload,
  type ModelUsageRecord,
} from '@nsym/contract-budget';
import {
  EVENT_MODEL_CALLED,
  EXECUTOR_EVENTS,
  EXECUTOR_POINTS,
  type HarnessStepInput,
  type ModelCalledPayload,
} from '@nsym/contract-executor';
import { PLATFORM_POINTS, type DelegationSpawnInput } from '@nsym/contract-points';
import { TOOLS_POINTS, type ActionAuthorizeInput } from '@nsym/contract-tools';
import { StoreError, type KitDefinition, type KitManifest, type RuntimeContext } from '@nsym/sdk';
import kitJson from '../kit.json' with { type: 'json' };

export const BUDGET_KIT: KitManifest = kitJson as KitManifest;

const KILL_SWITCH_DOC_ID = '__kill_switch__';
/** How long a counted model call is remembered, so a repeat (or its event) is not counted twice. */
const USAGE_DEDUPE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** Ledger updates are optimistic: a concurrent writer causes a re-read and retry, this many times. */
const MAX_LEDGER_WRITE_ATTEMPTS = 5;

interface KillSwitchDoc {
  scopeId: string;
  enabled: boolean;
  reason?: string;
}

export const budgetKit: KitDefinition = {
  manifest: BUDGET_KIT,
  contracts: {
    ports: [BUDGET_CONTRACT],
    points: [...EXECUTOR_POINTS, ...TOOLS_POINTS, ...PLATFORM_POINTS],
    events: [...BUDGET_EVENTS, ...EXECUTOR_EVENTS],
  },
  create(handles, config) {
    const killSwitchDefault = config.killSwitchDefault as boolean;

    /**
     * Adds one model call to a scope's ledger exactly once per `dedupeKey`. The dedupe key commits
     * with the ledger write, so a call recorded synchronously and later seen again as an event (or
     * redelivered) is skipped. Retries on a concurrent ledger write instead of failing.
     */
    const chargeUsage = async (
      ctx: RuntimeContext,
      scopeId: string,
      usage: Partial<ModelUsageRecord>,
      dedupeKey: string
    ): Promise<BudgetLedger | undefined> => {
      const store = handles.storeFor(ctx);
      for (let attempt = 1; ; attempt++) {
        const doc = await store.get<BudgetLedger>('budget_ledgers', scopeId);
        if (!doc) return undefined;
        const next: BudgetLedger = {
          ...doc.data,
          usedTokens: doc.data.usedTokens + (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0),
          usedCostUsd: doc.data.usedCostUsd + (usage.costUsd ?? 0),
        };
        const exceeded =
          (next.limits.maxTokens !== undefined && next.usedTokens >= next.limits.maxTokens) ||
          (next.limits.maxCostUsd !== undefined && next.usedCostUsd >= next.limits.maxCostUsd);
        const exceededPayload: BudgetExceededPayload = {
          scopeId,
          usedTokens: next.usedTokens,
          usedCostUsd: next.usedCostUsd,
        };
        try {
          const res = await store.commit({
            dedupeKey: { key: dedupeKey, ttlMs: USAGE_DEDUPE_TTL_MS },
            writes: [
              {
                kind: 'put',
                collection: 'budget_ledgers',
                id: scopeId,
                data: next as unknown as Record<string, unknown>,
                expectedVersion: doc.version,
              },
            ],
            events: exceeded
              ? [
                  {
                    type: EVENT_BUDGET_EXCEEDED,
                    source: BUDGET_KIT.id,
                    traceId: ctx.traceId,
                    payload: exceededPayload,
                  },
                ]
              : [],
          });
          return res.deduplicated ? doc.data : next;
        } catch (err) {
          const conflict = err instanceof StoreError && err.code === 'CAS_CONFLICT';
          if (!conflict || attempt >= MAX_LEDGER_WRITE_ATTEMPTS) throw err;
        }
      }
    };

    const usageDedupeKey = (usageKey: string): string => `budget:usage:${usageKey}`;

    const budgetPort: BudgetPort = {
      async setScopeBudget(ctx, scopeId, limits: BudgetLimits) {
        if (scopeId === KILL_SWITCH_DOC_ID) {
          throw new Error(`Budget scope id "${KILL_SWITCH_DOC_ID}" is reserved.`);
        }
        const store = handles.storeFor(ctx);
        const existing = await store.get<BudgetLedger>('budget_ledgers', scopeId);
        const ledger: BudgetLedger = existing
          ? { ...existing.data, limits: { ...limits } }
          : {
              scopeId,
              limits: { ...limits },
              usedSteps: 0,
              usedActions: 0,
              usedTokens: 0,
              usedCostUsd: 0,
            };
        await store.commit({
          writes: [
            {
              kind: 'put',
              collection: 'budget_ledgers',
              id: scopeId,
              data: ledger as unknown as Record<string, unknown>,
              expectedVersion: existing?.version ?? 0,
            },
          ],
        });
        return ledger;
      },

      async getScopeBudget(ctx, scopeId) {
        const doc = await handles.storeFor(ctx).get<BudgetLedger>('budget_ledgers', scopeId);
        return doc?.data;
      },

      async setKillSwitch(ctx, enabled, reason) {
        const store = handles.storeFor(ctx);
        const existing = await store.get<KillSwitchDoc>('budget_ledgers', KILL_SWITCH_DOC_ID);
        const next: KillSwitchDoc = { scopeId: KILL_SWITCH_DOC_ID, enabled, reason };
        const payload: KillSwitchChangedPayload = { enabled, reason };
        await store.commit({
          writes: [
            {
              kind: 'put',
              collection: 'budget_ledgers',
              id: KILL_SWITCH_DOC_ID,
              data: next as unknown as Record<string, unknown>,
              expectedVersion: existing?.version ?? 0,
            },
          ],
          events: [
            {
              type: EVENT_KILL_SWITCH_CHANGED,
              source: BUDGET_KIT.id,
              traceId: ctx.traceId,
              payload,
            },
          ],
        });
      },

      async isKillSwitchEnabled(ctx) {
        const doc = await handles.storeFor(ctx).get<KillSwitchDoc>('budget_ledgers', KILL_SWITCH_DOC_ID);
        return doc ? doc.data.enabled : killSwitchDefault;
      },

      async recordModelUsage(ctx, scopeId, usage, usageKey) {
        if (scopeId === KILL_SWITCH_DOC_ID) return undefined;
        return chargeUsage(ctx, scopeId, usage, usageDedupeKey(usageKey));
      },
    };

    return {
      ports: { [BUDGET_PORT]: budgetPort },
      guards: {
        'step-budget': async ({ ctx, store }, input: HarnessStepInput) => {
          const ksDoc = await store.get<KillSwitchDoc>('budget_ledgers', KILL_SWITCH_DOC_ID);
          const killed = ksDoc ? ksDoc.data.enabled : killSwitchDefault;
          if (killed) {
            return {
              decision: 'deny',
              code: HALT_KILL_SWITCH_ACTIVE,
              reason: 'Kill switch is active: new model calls and steps are halted.',
            };
          }

          const scopeId = budgetScopeFor({ goalId: input?.goalId, scopeId: input?.scopeId, taskId: input?.taskId ?? ctx.taskId });
          if (!scopeId) return { decision: 'abstain' };

          const ledgerDoc = await store.get<BudgetLedger>('budget_ledgers', scopeId);
          if (!ledgerDoc) return { decision: 'abstain' };
          const l = ledgerDoc.data;

          if (l.limits.maxSteps !== undefined && l.usedSteps >= l.limits.maxSteps) {
            return {
              decision: 'deny',
              code: 'BUDGET_STEPS_EXCEEDED',
              reason: `Scope "${scopeId}" reached maxSteps (${l.limits.maxSteps}).`,
            };
          }
          if (l.limits.maxTokens !== undefined && l.usedTokens >= l.limits.maxTokens) {
            return {
              decision: 'deny',
              code: 'BUDGET_TOKENS_EXCEEDED',
              reason: `Scope "${scopeId}" reached maxTokens (${l.limits.maxTokens}).`,
            };
          }
          if (l.limits.maxCostUsd !== undefined && l.usedCostUsd >= l.limits.maxCostUsd) {
            return {
              decision: 'deny',
              code: 'BUDGET_COST_EXCEEDED',
              reason: `Scope "${scopeId}" reached maxCostUsd (${l.limits.maxCostUsd}).`,
            };
          }

          const updated: BudgetLedger = { ...l, usedSteps: l.usedSteps + 1 };
          return {
            decision: 'abstain',
            commitWrites: [
              {
                kind: 'put',
                collection: 'budget_ledgers',
                id: scopeId,
                data: updated as unknown as Record<string, unknown>,
                expectedVersion: ledgerDoc.version,
              },
            ],
          };
        },

        'action-budget': async ({ ctx, store }, proposal: ActionAuthorizeInput) => {
          const ksDoc = await store.get<KillSwitchDoc>('budget_ledgers', KILL_SWITCH_DOC_ID);
          const killed = ksDoc ? ksDoc.data.enabled : killSwitchDefault;
          // Kill switch stops new write actions while read-only lookups can still continue
          if (killed && proposal.effect !== 'read') {
            return {
              decision: 'deny',
              code: HALT_KILL_SWITCH_ACTIVE,
              reason: `Kill switch is active: "${proposal.toolName}" (${proposal.effect}) denied.`,
            };
          }

          const scopeId = budgetScopeFor({ goalId: proposal.goalId, taskId: ctx.taskId });
          if (!scopeId) return { decision: 'abstain' };

          const ledgerDoc = await store.get<BudgetLedger>('budget_ledgers', scopeId);
          if (!ledgerDoc) return { decision: 'abstain' };
          const l = ledgerDoc.data;

          if (l.limits.maxActions !== undefined && l.usedActions >= l.limits.maxActions) {
            return {
              decision: 'deny',
              code: 'BUDGET_ACTIONS_EXCEEDED',
              reason: `Scope "${scopeId}" reached maxActions (${l.limits.maxActions}).`,
            };
          }

          const updated: BudgetLedger = { ...l, usedActions: l.usedActions + 1 };
          return {
            decision: 'abstain',
            commitWrites: [
              {
                kind: 'put',
                collection: 'budget_ledgers',
                id: scopeId,
                data: updated as unknown as Record<string, unknown>,
                expectedVersion: ledgerDoc.version,
              },
            ],
          };
        },

        'delegation-budget': async ({ ctx, store }, input: DelegationSpawnInput) => {
          const scopeId = budgetScopeFor({ goalId: input?.goalId, scopeId: input?.scopeId, taskId: input?.taskId ?? ctx.taskId });
          if (!scopeId) return { decision: 'allow' };
          const ledgerDoc = await store.get<BudgetLedger>('budget_ledgers', scopeId);
          if (!ledgerDoc) return { decision: 'allow' };
          const l = ledgerDoc.data;
          if (
            (l.limits.maxSteps !== undefined && l.usedSteps >= l.limits.maxSteps) ||
            (l.limits.maxCostUsd !== undefined && l.usedCostUsd >= l.limits.maxCostUsd)
          ) {
            return {
              decision: 'deny',
              code: 'BUDGET_EXCEEDED',
              reason: `Parent scope "${scopeId}" budget exhausted; sub-task admission blocked.`,
            };
          }
          return { decision: 'allow' };
        },
      },
      events: {
        [EVENT_MODEL_CALLED]: async (ev, ctx) => {
          const p = (ev.payload ?? {}) as Partial<ModelCalledPayload>;
          const scopeId = budgetScopeFor(p);
          if (!scopeId || scopeId === KILL_SWITCH_DOC_ID) return;
          // Delivery is at-least-once. An event that carries a usage key shares the dedupe key of the
          // synchronous `recordModelUsage` call for the same model call; older events fall back to
          // their event id.
          const dedupeKey = p.usageKey ? usageDedupeKey(p.usageKey) : `budget:${EVENT_MODEL_CALLED}:${ev.id}`;
          await chargeUsage(ctx, scopeId, p, dedupeKey);
        },
      },
    };
  },
};

export function createBudgetKit(): KitDefinition {
  return budgetKit;
}

export default budgetKit;
