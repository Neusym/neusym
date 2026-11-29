/** Stands for the tenant registering or leasing a ref in an `allowedVaultKeys` entry. */
export const TENANT_PLACEHOLDER = '{tenantId}';

/** One `allowedVaultKeys` entry: an exact key or a prefix (ending in '*'), maybe naming the tenant. */
export interface VaultKeyPattern {
  /** The entry without its trailing '*'. */
  readonly text: string;
  readonly prefix: boolean;
  /**
   * For an entry with `{tenantId}`: the character right after it, which a tenant id must not hold.
   * Otherwise tenant "a" with `tenants/{tenantId}/*` would reach `tenants/a/b/...`, tenant "a/b"'s keys.
   */
  readonly separator?: string;
  readonly perTenant: boolean;
}

function invalid(raw: string, why: string): Error {
  return Object.assign(new Error(`Invalid secrets allowedVaultKeys entry ${JSON.stringify(raw)}: ${why}`), {
    code: 'INVALID_VAULT_KEY_PATTERN',
  });
}

/**
 * Parses the `allowedVaultKeys` config. An entry may hold `{tenantId}` once. In a prefix entry it
 * must be followed by a literal before the '*' (`tenants/{tenantId}/*`, not `tenants/{tenantId}*`),
 * or tenant "a" would match every key of tenant "ab".
 */
export function parseVaultKeyPatterns(raw: readonly string[]): readonly VaultKeyPattern[] {
  return raw.map((entry) => {
    const prefix = entry.endsWith('*');
    const text = prefix ? entry.slice(0, -1) : entry;
    const at = text.indexOf(TENANT_PLACEHOLDER);
    if (at === -1) return { text, prefix, perTenant: false };
    if (text.indexOf(TENANT_PLACEHOLDER, at + 1) !== -1) throw invalid(entry, `${TENANT_PLACEHOLDER} may appear only once.`);
    const separator = text.charAt(at + TENANT_PLACEHOLDER.length);
    if (prefix && separator === '') {
      throw invalid(entry, `a prefix needs a separator between ${TENANT_PLACEHOLDER} and '*' (for example "tenants/${TENANT_PLACEHOLDER}/*").`);
    }
    return { text, prefix, perTenant: true, ...(separator !== '' ? { separator } : {}) };
  });
}

/**
 * Whether `tenantId` may name `vaultKey`. `{tenantId}` is replaced by the tenant's id; an id that
 * holds '*' or the entry's separator matches no such entry, so no tenant reaches into another's keys.
 */
export function vaultKeyMatches(patterns: readonly VaultKeyPattern[], tenantId: string, vaultKey: string): boolean {
  return patterns.some((p) => {
    let expected = p.text;
    if (p.perTenant) {
      if (tenantId.length === 0 || tenantId.includes('*') || (p.separator !== undefined && tenantId.includes(p.separator))) {
        return false;
      }
      expected = p.text.replace(TENANT_PLACEHOLDER, () => tenantId);
    }
    return p.prefix ? vaultKey.startsWith(expected) : vaultKey === expected;
  });
}
