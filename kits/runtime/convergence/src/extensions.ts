import { ARTIFACTS_PORT, type ArtifactsPort } from '@neusym/contract-artifacts';
import {
  CONVERGENCE_FEEDBACK_CONTEXT_KIND,
  HALT_SAME_SAW_REPEATED,
  type ConvergenceLedger,
  type ConvergencePort,
} from '@neusym/contract-convergence';
import type { ContextBuildInput, HarnessStepInput } from '@neusym/contract-executor';
import type { ContextItem, KitInstance, RuntimeContext } from '@neusym/sdk';
import { COLLECTION, CONVERGENCE_KIT } from './constants.js';
import type { ConvergenceRuntime } from './types.js';

export function createConvergenceExtensions(rt: ConvergenceRuntime, convergencePort: ConvergencePort): Pick<KitInstance, 'guards' | 'collectors'> {
  const { handles } = rt;
  return {
    guards: {
      'stagnation-check': async ({ ctx, store }, input: HarnessStepInput) => {
        const scopeKeys = [input?.goalId, input?.scopeId, input?.taskId ?? ctx.taskId].filter(
          (s): s is string => typeof s === 'string' && s.trim().length > 0
        );
        const checked = new Set<string>();
        for (const key of scopeKeys) {
          if (checked.has(key)) continue;
          checked.add(key);
          const doc = await store.get<ConvergenceLedger>(COLLECTION, key);
          if (doc?.data.status === 'stalled') {
            return {
              decision: 'deny',
              code: HALT_SAME_SAW_REPEATED,
              reason:
                doc.data.stalledReason ??
                `Scope "${key}" stalled after repeated identical SAW fingerprints.`,
            };
          }
        }
        return { decision: 'abstain' };
      },
    },
    collectors: {
      'convergence-feedback': async (
        ctx: RuntimeContext,
        input: ContextBuildInput
      ): Promise<readonly ContextItem[]> => {
        const scopeId = input?.goalId ?? input?.taskId ?? ctx.taskId;
        if (!scopeId) return [];
        const ledger = await convergencePort.getLedger(ctx, scopeId);
        if (!ledger || ledger.attempts.length === 0) return [];
        const latest = ledger.attempts[ledger.attempts.length - 1]!;
        let visibleArtifactIds: string[] | undefined;
        const artifacts = handles.getPort<ArtifactsPort>(ARTIFACTS_PORT);
        if (artifacts && latest.taskId !== undefined) {
          const list = await artifacts.listArtifacts(ctx, { taskId: latest.taskId });
          const allowed = list.filter((a) => a.metadata?.retryVisible !== false).map((a) => a.id);
          if (allowed.length > 0) visibleArtifactIds = allowed;
        }
        return [
          {
            id: `convergence:feedback:${scopeId}:${latest.attempt}`,
            source: CONVERGENCE_KIT.id,
            tenantId: ctx.tenantId,
            kind: CONVERGENCE_FEEDBACK_CONTEXT_KIND,
            tainted: true,
            content: {
              scopeId,
              status: ledger.status,
              ...(ledger.expected !== undefined ? { expected: ledger.expected } : {}),
              saw: latest.saw,
              sawHash: latest.sawHash,
              stageReached: latest.stageReached,
              ...(ledger.fence !== undefined ? { fence: ledger.fence } : {}),
              ...(visibleArtifactIds !== undefined ? { visibleArtifactIds } : {}),
              deadEnds: ledger.attempts.map((a) => ({
                attempt: a.attempt,
                stageReached: a.stageReached,
                sawHash: a.sawHash,
                saw: a.saw.slice(0, 240),
                ...(a.haltCode !== undefined ? { haltCode: a.haltCode } : {}),
              })),
            },
          },
        ];
      },
    },
  };
}
