import type {
  EvaluateReversibilityInput,
  ReversibilityEvaluation,
  ReversibilityPolicyRecord,
  ReversibilityPort,
  UpsertReversibilityPolicyInput,
} from '@neusym/contract-reversibility';
import { compareText, type RuntimeContext } from '@neusym/sdk';
import { COLLECTION, MAX_CAS_ATTEMPTS } from './constants.js';
import { collectMutatedPathsAndDigests, evaluateWithPolicies, loadActivePolicies } from './evaluation.js';
import { isCasConflict } from './helpers.js';
import { policyAppliesTo, validatePolicyInput } from './rules.js';
import type { ReversibilityGateRuntime } from './types.js';

export function createReversibilityPort(rt: ReversibilityGateRuntime): ReversibilityPort {
  const { handles } = rt;
  const reversibilityPort: ReversibilityPort = {
    async upsertPolicy(ctx: RuntimeContext, rawInput: UpsertReversibilityPolicyInput): Promise<ReversibilityPolicyRecord> {
      const input = validatePolicyInput(rawInput);
      const store = handles.storeFor(ctx);
      for (let attempt = 1; ; attempt++) {
        const existing = await store.get<ReversibilityPolicyRecord>(COLLECTION, input.name);
        const now = ctx.nowIso();
        const record: ReversibilityPolicyRecord = {
          id: existing?.data.id ?? input.name,
          name: input.name,
          tenantId: ctx.tenantId,
          active: input.active ?? existing?.data.active ?? true,
          ...(input.defaultTierByEffect !== undefined ? { defaultTierByEffect: input.defaultTierByEffect } : {}),
          rules: input.rules,
          ...(input.labelTierMap !== undefined ? { labelTierMap: input.labelTierMap } : {}),
          ...(input.unknownLabelTier !== undefined ? { unknownLabelTier: input.unknownLabelTier } : {}),
          ...(input.requireTrustedEvidenceTiers !== undefined
            ? { requireTrustedEvidenceTiers: input.requireTrustedEvidenceTiers }
            : {}),
          ...(input.requiredTraceToolsForCleanup !== undefined
            ? { requiredTraceToolsForCleanup: input.requiredTraceToolsForCleanup }
            : {}),
          ...(input.evidenceScope !== undefined ? { evidenceScope: input.evidenceScope } : {}),
          ...(input.evidenceTools !== undefined ? { evidenceTools: input.evidenceTools } : {}),
          ...(input.appliesToTools !== undefined ? { appliesToTools: input.appliesToTools } : {}),
          createdAt: existing?.data.createdAt ?? now,
          updatedAt: now,
        };
        try {
          await store.commit({
            writes: [
              {
                kind: 'put',
                collection: COLLECTION,
                id: input.name,
                data: record as unknown as Record<string, unknown>,
                expectedVersion: existing?.version ?? 0,
              },
            ],
          });
          return record;
        } catch (err) {
          if (!isCasConflict(err) || attempt >= MAX_CAS_ATTEMPTS) throw err;
        }
      }
    },

    async getPolicy(ctx: RuntimeContext, name: string): Promise<ReversibilityPolicyRecord | undefined> {
      const doc = await handles.storeFor(ctx).get<ReversibilityPolicyRecord>(COLLECTION, name.trim());
      return doc?.data;
    },

    async listPolicies(
      ctx: RuntimeContext,
      filter?: { readonly activeOnly?: boolean }
    ): Promise<readonly ReversibilityPolicyRecord[]> {
      const store = handles.storeFor(ctx);
      const docs = filter?.activeOnly
        ? await store.query<ReversibilityPolicyRecord>(COLLECTION, { index: 'by_active', values: [true] })
        : await store.query<ReversibilityPolicyRecord>(COLLECTION, { index: 'by_tenant', values: [ctx.tenantId] });
      return docs.map((d) => d.data).sort((a, b) => compareText(a.name, b.name));
    },

    async setPolicyActive(ctx: RuntimeContext, name: string, active: boolean): Promise<ReversibilityPolicyRecord> {
      const store = handles.storeFor(ctx);
      for (let attempt = 1; ; attempt++) {
        const doc = await store.get<ReversibilityPolicyRecord>(COLLECTION, name.trim());
        if (!doc) throw new Error(`Reversibility policy "${name}" was not found.`);
        const next: ReversibilityPolicyRecord = {
          ...doc.data,
          active,
          updatedAt: ctx.nowIso(),
        };
        try {
          await store.commit({
            writes: [
              {
                kind: 'put',
                collection: COLLECTION,
                id: doc.id,
                data: next as unknown as Record<string, unknown>,
                expectedVersion: doc.version,
              },
            ],
          });
          return next;
        } catch (err) {
          if (!isCasConflict(err) || attempt >= MAX_CAS_ATTEMPTS) throw err;
        }
      }
    },

    async evaluateAction(ctx: RuntimeContext, input: EvaluateReversibilityInput): Promise<ReversibilityEvaluation> {
      const policies = (await loadActivePolicies(rt, ctx, handles.storeFor(ctx))).filter((p) =>
        policyAppliesTo(p, input.toolName)
      );
      const { paths, unreadable } = await collectMutatedPathsAndDigests(rt, ctx, input.args, input.mutatedPaths);
      return evaluateWithPolicies(policies, input, paths, unreadable);
    },
  };
  return reversibilityPort;
}
