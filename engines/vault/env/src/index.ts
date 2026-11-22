import { VAULT_CONTRACT, type SecretLease, type VaultEngine } from '@nsym/contract-vault';
import type { Clock, EngineDefinition, EngineManifest, IdGenerator } from '@nsym/sdk';
import engineJson from '../engine.json' with { type: 'json' };

export const ENV_VAULT_MANIFEST: EngineManifest = engineJson as EngineManifest;

export interface EnvVaultOptions {
  /** Key/value secret source (defaults to `process.env`). */
  env?: Readonly<Record<string, string | undefined>>;
  prefix?: string;
  clock?: Clock;
  ids?: IdGenerator;
}

export class EnvVault implements VaultEngine {
  private readonly env: Readonly<Record<string, string | undefined>>;
  private readonly prefix: string;
  private readonly leasedValues = new Set<string>();
  private leaseSeq = 0;

  constructor(private readonly options: EnvVaultOptions = {}) {
    this.env = options.env ?? process.env;
    this.prefix = options.prefix ?? '';
  }

  async lease(key: string, ttlSeconds: number): Promise<SecretLease> {
    const lookupKey = this.prefix ? `${this.prefix}${key}` : key;
    const value = this.env[lookupKey];
    if (value === undefined || value.length === 0) {
      throw new Error(`Secret "${key}" not found in vault-env.`);
    }
    this.leasedValues.add(value);
    const nowMs = this.options.clock ? this.options.clock.nowMs() : Date.now();
    const leaseId = this.options.ids ? this.options.ids.next('lease') : `lease_${++this.leaseSeq}`;
    return {
      leaseId,
      key,
      value,
      expiresAtMs: nowMs + ttlSeconds * 1000,
    };
  }

  redact(input: string): string {
    let out = input;
    for (const secret of this.leasedValues) {
      if (secret.length > 0 && out.includes(secret)) {
        out = out.split(secret).join('[REDACTED]');
      }
    }
    return out;
  }
}

export function createEnvVault(options?: EnvVaultOptions): EnvVault {
  return new EnvVault(options);
}

export const envVaultEngine: EngineDefinition<EnvVault> = {
  manifest: ENV_VAULT_MANIFEST,
  contract: VAULT_CONTRACT,
  create(env, config) {
    return new EnvVault({
      env: (env.runtime?.env as Readonly<Record<string, string | undefined>> | undefined) ?? process.env,
      prefix: config.prefix as string,
      clock: env.clock,
      ids: env.ids,
    });
  },
};

export default envVaultEngine;
