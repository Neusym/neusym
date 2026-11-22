import { EXECUTOR_POINTS } from '@nsym/contract-executor';
import {
  SECRETS_CONTRACT,
  SECRETS_PORT,
  type CredentialRef,
  type LeasedCredential,
  type SecretsPort,
} from '@nsym/contract-secrets';
import { TASKS_POINTS, type OutputReleaseInput } from '@nsym/contract-tasks';
import { VAULT_CONTRACT, VAULT_PORT, type VaultEngine } from '@nsym/contract-vault';
import { collectStrings, type ContextItem, type KitDefinition, type KitManifest } from '@nsym/sdk';
import kitJson from '../kit.json' with { type: 'json' };

export const SECRETS_KIT: KitManifest = kitJson as KitManifest;

export const secretsKit: KitDefinition = {
  manifest: SECRETS_KIT,
  contracts: {
    ports: [SECRETS_CONTRACT, VAULT_CONTRACT],
    points: [...EXECUTOR_POINTS, ...TASKS_POINTS],
  },
  create(handles, config) {
    const vault = handles.requirePort<VaultEngine>(VAULT_PORT);
    const defaultTtl = config.defaultLeaseTtlSeconds as number;
    const activeSecrets = new Set<string>();

    const redactText = (text: string): string => {
      let out = vault.redact(text);
      for (const s of activeSecrets) {
        if (s.length > 0 && out.includes(s)) {
          out = out.split(s).join('[REDACTED]');
        }
      }
      return out;
    };

    const redactValue = <T>(value: T): T => {
      if (typeof value === 'string') {
        return redactText(value) as T;
      }
      if (Array.isArray(value)) {
        return value.map((item) => redactValue(item)) as T;
      }
      if (value !== null && typeof value === 'object') {
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(value)) {
          out[k] = redactValue(v);
        }
        return out as T;
      }
      return value;
    };

    const containsSecret = (text: string): boolean => {
      for (const s of activeSecrets) {
        if (s.length > 0 && text.includes(s)) return true;
      }
      return vault.redact(text) !== text;
    };

    /** Checks every string a value carries (see `collectStrings`), so escaping cannot hide a secret. */
    const valueContainsSecret = (value: unknown): boolean => collectStrings(value).some(containsSecret);

    const secretsPort: SecretsPort = {
      async registerRef(ctx, ref) {
        await handles.storeFor(ctx).commit({
          writes: [
            {
              kind: 'put',
              collection: 'credential_refs',
              id: ref.id,
              data: ref as unknown as Record<string, unknown>,
            },
          ],
        });
      },

      async leaseForTarget(ctx, target): Promise<LeasedCredential> {
        const docs = await handles
          .storeFor(ctx)
          .query<CredentialRef>('credential_refs', { index: 'by_target', values: [target] });
        const ref = docs[0]?.data;
        if (!ref) {
          throw new Error(`No credential_ref registered for target "${target}".`);
        }
        const lease = await vault.lease(ref.vaultKey, ref.ttlSeconds ?? defaultTtl);
        activeSecrets.add(lease.value);
        return {
          leaseId: lease.leaseId,
          refId: ref.id,
          target: ref.target,
          secretValue: lease.value,
          expiresAtMs: lease.expiresAtMs,
        };
      },

      // Leased values are held for the whole process today; the context is where per-tenant
      // scoping plugs in (see the deferred secrets restart and tenancy work).
      redactText: (_ctx, text) => redactText(text),
      redactValue: (_ctx, value) => redactValue(value),
      containsSecret: (_ctx, text) => containsSecret(text),
    };

    return {
      ports: { [SECRETS_PORT]: secretsPort },
      filters: {
        'secret-redact': (_ctx, _input, items: readonly ContextItem[]) =>
          items.map((item) => ({
            ...item,
            content: redactValue(item.content),
          })),
      },
      guards: {
        'secret-leak-guard': (_evalCtx, output: OutputReleaseInput) => {
          if (containsSecret(output.text ?? '') || valueContainsSecret(output.structured)) {
            return {
              decision: 'deny',
              code: 'SECRET_LEAK_BLOCKED',
              reason: 'Output blocked: contains a leased secret value.',
            };
          }
          return { decision: 'abstain' };
        },
      },
    };
  },
};

export function createSecretsKit(): KitDefinition {
  return secretsKit;
}

export default secretsKit;
