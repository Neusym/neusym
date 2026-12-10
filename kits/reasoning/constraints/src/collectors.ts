import { CONSTRAINTS_CONTEXT_KIND, matchesConstraintScope, type ConstraintEntry } from '@neusym/contract-constraints';
import type { ContextBuildInput } from '@neusym/contract-executor';
import type { ContextItem, KitInstance, RuntimeContext } from '@neusym/sdk';
import { deriveTaskScope, effectiveSetsFor } from './store.js';
import type { ConstraintsRuntime } from './types.js';

export function createConstraintsCollectors(rt: ConstraintsRuntime): NonNullable<KitInstance['collectors']> {
  return {
    'active-constraints': async (ctx: RuntimeContext, input: ContextBuildInput): Promise<readonly ContextItem[]> => {
      const taskId = input?.taskId ?? ctx.taskId;
      const scope = await deriveTaskScope(rt, ctx, taskId);
      const sets = await effectiveSetsFor(rt, ctx, taskId);
      const matched: ConstraintEntry[] = [];
      const artifactRefs: { kind: 'constraint_set'; id: string; version: number }[] = [];
      for (const set of sets) {
        let setMatched = false;
        for (const entry of set.entries) {
          if (matchesConstraintScope(entry.scopeMatch, scope)) {
            matched.push(entry);
            setMatched = true;
          }
        }
        if (setMatched) {
          artifactRefs.push({ kind: 'constraint_set', id: set.id, version: set.version });
        }
      }
      if (matched.length === 0) return [];
      return [
        {
          id: 'constraints:active',
          source: 'system',
          tenantId: ctx.tenantId,
          kind: CONSTRAINTS_CONTEXT_KIND,
          tainted: false,
          content: {
            constraints: matched.map((c) => ({
              id: c.id,
              kind: c.kind,
              rule: c.rule,
            })),
          },
          meta: {
            artifactRefs,
          },
        },
      ];
    },
  };
}
