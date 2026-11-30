import { VAULT_CONTRACT, type SecretLease, type VaultEngine } from '@neusym/contract-vault';
import { redactSecrets, type Clock, type EngineDefinition, type EngineManifest, type IdGenerator } from '@neusym/sdk';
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
    // review #11: only the source's own string values are secrets; an inherited property
    // ("constructor", "toString") or a non-string is not found.
    const value = Object.hasOwn(this.env, lookupKey) ? (this.env[lookupKey] as unknown) : undefined;
    if (typeof value !== 'string' || value.length === 0) {
      throw Object.assign(new Error(`Secret "${key}" not found in vault-env.`), { code: 'VAULT_KEY_NOT_FOUND' });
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

  /** Longest secret first, so one leased value inside another never leaves the rest of it behind. */
  redact(input: string): string {
    return redactSecrets(input, this.leasedValues);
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
