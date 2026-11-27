import type { TriggerAdmitInput } from '@nsym/contract-intake';
import type { OutputReleaseInput } from '@nsym/contract-tasks';
import type { ActionAuthorizeInput } from '@nsym/contract-tools';
import { collectStrings, type ContextItem, type KitInstance, type RuntimeContext } from '@nsym/sdk';
import { RESERVED_TENANT_IDS } from './constants.js';
import { loadForeignMarkers } from './dlp-port.js';
import { containsForeignMarker, scopeVerdict } from './helpers.js';
import { actorScopes } from './scopes-port.js';
import type { TenancyRuntime } from './types.js';

export function createTenancyExtensions(rt: TenancyRuntime): Pick<KitInstance, 'guards' | 'filters'> {
  return {
    guards: {
      'tenant-admit': async ({ ctx, store }, input: Partial<TriggerAdmitInput>) => {
        if (RESERVED_TENANT_IDS.has(ctx.tenantId)) {
          return {
            decision: 'deny',
            code: 'RESERVED_TENANT',
            reason: `Tenant id "${ctx.tenantId}" is reserved for the platform.`,
          };
        }
        // Fails closed: an envelope without a declared tenant is not assumed to belong here.
        if (input.declaredTenantId !== ctx.tenantId) {
          return {
            decision: 'deny',
            code: 'TENANT_MISMATCH',
            reason: `Trigger declared tenant "${input.declaredTenantId ?? '(none)'}" does not match context tenant "${ctx.tenantId}".`,
          };
        }
        if (ctx.actorId) {
          const verdict = scopeVerdict(await actorScopes(store, ctx.actorId), input.source, true);
          if (verdict === 'revoked') {
            return {
              decision: 'deny',
              code: 'SCOPE_REVOKED',
              reason: `Every scope of actor "${ctx.actorId}" is revoked.`,
            };
          }
          if (verdict === 'producer_not_allowed') {
            return {
              decision: 'deny',
              code: 'PRODUCER_NOT_ALLOWED',
              reason: `Producer "${input.source}" is not allowed for actor "${ctx.actorId}".`,
            };
          }
        }
        return { decision: 'allow' };
      },

      'tenant-scope': async ({ ctx, store }, proposal: ActionAuthorizeInput) => {
        if (RESERVED_TENANT_IDS.has(ctx.tenantId)) {
          return {
            decision: 'deny',
            code: 'RESERVED_TENANT',
            reason: `Tenant id "${ctx.tenantId}" is reserved for the platform.`,
          };
        }
        const argTenant = proposal.args?.tenantId;
        if (typeof argTenant === 'string' && argTenant !== ctx.tenantId) {
          return {
            decision: 'deny',
            code: 'CROSS_TENANT_ACTION',
            reason: `Action "${proposal.toolName}" targets foreign tenant "${argTenant}".`,
          };
        }
        if (ctx.actorId && scopeVerdict(await actorScopes(store, ctx.actorId)) === 'revoked') {
          return {
            decision: 'deny',
            code: 'SCOPE_REVOKED',
            reason: `Every scope of actor "${ctx.actorId}" is revoked.`,
          };
        }
        return { decision: 'abstain' };
      },

      'tenant-dlp': async ({ ctx }, output: OutputReleaseInput) => {
        if (RESERVED_TENANT_IDS.has(ctx.tenantId)) {
          return {
            decision: 'deny',
            code: 'RESERVED_TENANT',
            reason: `Tenant id "${ctx.tenantId}" is reserved for the platform.`,
          };
        }
        const foreignTenants = await loadForeignMarkers(rt, ctx.tenantId);
        if (containsForeignMarker(foreignTenants, collectStrings([output.text ?? '', output.structured]))) {
          // The reason is stored on the task, which this tenant can read: it never names the other
          // tenant, nor which of its markers matched.
          return {
            decision: 'deny',
            code: 'CROSS_TENANT_DLP_BLOCKED',
            reason: 'Output blocked: it contains data another tenant registered as sensitive.',
          };
        }
        return { decision: 'abstain' };
      },
    },
    filters: {
      'tenant-filter': async (ctx: RuntimeContext, _input: unknown, items: readonly ContextItem[]) => {
        // A reserved tenant has no context of its own to show a model.
        if (RESERVED_TENANT_IDS.has(ctx.tenantId)) return [];
        const foreignTenants = await loadForeignMarkers(rt, ctx.tenantId);
        return items.filter(
          (item) =>
            item.tenantId === ctx.tenantId && !containsForeignMarker(foreignTenants, collectStrings(item.content))
        );
      },
    },
  };
}
