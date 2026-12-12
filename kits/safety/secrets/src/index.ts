import { EXECUTOR_POINTS } from '@neusym/contract-executor';
import { CODE_SECRETS_NOT_WARMED, REDACTOR_CONTRACT, REDACTOR_PORT, type RedactorPort } from '@neusym/contract-redactor';
import {
  SECRETS_CONTRACT,
  SECRETS_PORT,
  type CredentialRef,
  type LeasedCredential,
  type SecretsPort,
} from '@neusym/contract-secrets';
import { TASKS_POINTS, type OutputReleaseInput } from '@neusym/contract-tasks';
import { VAULT_CONTRACT, VAULT_PORT, type VaultDriver } from '@neusym/contract-vault';
import {
  collectStrings,
  redactSecrets,
  type ContextItem,
  type KitDefinition,
  type KitDriverPort,
  type KitManifest,
  type ReadOnlyTenantStoreView,
  type RuntimeContext,
} from '@neusym/sdk';
import kitJson from '../kit.json' with { type: 'json' };
import { compileSecretPatterns, hasPatternMatch, redactPatternMatches } from './patterns.js';
import { parseVaultKeyPatterns, vaultKeyMatches } from './vault-keys.js';

export const SECRETS_KIT: KitManifest = kitJson as KitManifest;

/** A ref as stored: with its tenant, so a tenant's refs can be listed to lease again after a restart. */
type StoredCredentialRef = CredentialRef & { readonly tenantId?: string };

/**
 * One document per tenant, written in the same commit as every `registerRef`. Its store version is
 * the tenant's refs epoch: a process whose warm-up read an older epoch has not seen a ref another
 * process registered since, and its warm cache is stale whatever `warmCacheTtlMs` says.
 */
const REFS_META_COLLECTION = 'credential_refs_meta';
const REFS_META_ID = 'refs';

/** True when a stored ref leases what `ref` declares, for the same tenant: every `CredentialRef` field alike. */
function sameStoredRef(stored: StoredCredentialRef, ref: CredentialRef, tenantId: string): boolean {
  return (
    stored.tenantId === tenantId &&
    stored.id === ref.id &&
    stored.target === ref.target &&
    stored.vaultKey === ref.vaultKey &&
    stored.ttlSeconds === ref.ttlSeconds &&
    stored.dynamic === ref.dynamic
  );
}

/**
 * contract review #15: the dynamic leases this kit handed out and nobody released yet, by lease id
 * (in the leasing tenant's store, so a tenant releases only its own), with when they end on their
 * own. Kept in the store, so a process that did not lease a credential can still end it. Never the
 * value: a dynamic credential cannot be fetched again, and the store is no place for it.
 */
const LEASES_COLLECTION = 'credential_leases';
/** How many of a ref's open leases one new lease of it looks at to drop the ones that ended. */
const LEASE_SWEEP_LIMIT = 100;
interface StoredDynamicLease {
  readonly leaseId: string;
  readonly refId: string;
  readonly tenantId: string;
  readonly expiresAtMs: number;
}

export const secretsKit: KitDefinition = {
  manifest: SECRETS_KIT,
  contracts: {
    ports: [SECRETS_CONTRACT, REDACTOR_CONTRACT, VAULT_CONTRACT],
    points: [...EXECUTOR_POINTS, ...TASKS_POINTS],
  },
  create(handles, config) {
    const vault = handles.requirePort<KitDriverPort<VaultDriver>>(VAULT_PORT);
    const defaultTtl = config.defaultLeaseTtlSeconds as number;
    const warmCacheTtlMs = typeof config.warmCacheTtlMs === 'number' ? config.warmCacheTtlMs : 30_000;
    // review #11: which vault keys a credential ref may name (exact, or a prefix ending in '*'),
    // each entry maybe naming the ref's own tenant (`{tenantId}`).
    const allowedVaultKeys =
      config.allowedVaultKeys === undefined ? undefined : parseVaultKeyPatterns(config.allowedVaultKeys as readonly string[]);
    const activePatterns = compileSecretPatterns(
      config.redactBuiltInPatterns !== false,
      config.redactPatterns as readonly string[] | undefined
    );
    const isVaultKeyAllowed = (tenantId: string, vaultKey: string): boolean =>
      allowedVaultKeys === undefined || vaultKeyMatches(allowedVaultKeys, tenantId, vaultKey);
    const assertVaultKeyAllowed = (tenantId: string, vaultKey: string): void => {
      if (!isVaultKeyAllowed(tenantId, vaultKey)) {
        throw Object.assign(
          new Error(`Vault key "${vaultKey}" is not on the secrets allowedVaultKeys list for this tenant.`),
          { code: 'VAULT_KEY_NOT_ALLOWED' }
        );
      }
    };
    // Secrets leased through this kit are scoped per tenant so one tenant's leased value never
    // acts as an output-blocking oracle against another tenant.
    const activeSecretsByTenant = new Map<string, Set<string>>();
    /** When each dynamic value's lease ends: past it, the value is a revoked credential and is let go. */
    const dynamicExpiry = new Map<string, Map<string, number>>();

    /**
     * Records an open dynamic lease (`LEASES_COLLECTION`). If it cannot be recorded, no process could
     * end it early, so it is revoked now and the lease fails: the caller never holds a credential that
     * `releaseLease` cannot end.
     */
    const recordOpenLease = async (ctx: RuntimeContext, refId: string, leaseId: string, expiresAtMs: number): Promise<void> => {
      const store = handles.storeFor(ctx);
      const lease: StoredDynamicLease = { leaseId, refId, tenantId: store.tenantId, expiresAtMs };
      try {
        await store.commit({
          writes: [{ kind: 'put', collection: LEASES_COLLECTION, id: leaseId, data: lease as unknown as Record<string, unknown> }],
        });
      } catch (err) {
        if (typeof vault.revoke === 'function') await vault.revoke(ctx, leaseId).catch(() => undefined);
        throw err;
      }
      // Leases of this ref that ended without a release (their process stopped first) go now, on
      // a commit of their own: a sweep that loses a race with a release must not fail the lease.
      try {
        const nowMs = ctx.nowMs();
        const ended = (
          await store.query<StoredDynamicLease>(LEASES_COLLECTION, { index: 'by_ref', values: [refId], limit: LEASE_SWEEP_LIMIT })
        ).filter((doc) => doc.id !== leaseId && doc.data.expiresAtMs <= nowMs);
        if (ended.length > 0) {
          await store.commit({
            writes: ended.map((doc) => ({ kind: 'delete' as const, collection: LEASES_COLLECTION, id: doc.id, expectedVersion: doc.version })),
          });
        }
      } catch {
        // Best effort: the next lease of this ref sweeps again.
      }
    };

    const secretsForTenant = (tenantId: string): ReadonlySet<string> =>
      activeSecretsByTenant.get(tenantId) ?? new Set<string>();

    const remember = (tenantId: string, value: string, dynamicUntilMs?: number): void => {
      let values = activeSecretsByTenant.get(tenantId);
      if (!values) {
        values = new Set<string>();
        activeSecretsByTenant.set(tenantId, values);
      }
      values.add(value);
      if (dynamicUntilMs !== undefined) {
        let expiries = dynamicExpiry.get(tenantId);
        if (!expiries) {
          expiries = new Map();
          dynamicExpiry.set(tenantId, expiries);
        }
        expiries.set(value, Math.max(expiries.get(value) ?? 0, dynamicUntilMs));
      }
    };

    /** Lets go of dynamic values whose lease ended, so a long-lived process does not keep every one. */
    const forgetExpired = (tenantId: string, nowMs: number): void => {
      const expiries = dynamicExpiry.get(tenantId);
      if (!expiries) return;
      for (const [value, untilMs] of expiries) {
        if (untilMs > nowMs) continue;
        expiries.delete(value);
        activeSecretsByTenant.get(tenantId)?.delete(value);
      }
    };

    /**
     * §7 #10: what this kit leased lives in memory, so after a restart it knows nothing until the
     * next lease, and text that reaches a model or a release first would go unredacted. Before a
     * tenant's first context filtering or lease in this process, its static secrets are leased
     * again (they come back with the same value). A dynamic secret (`dynamic: true`) is never
     * leased just to learn its value: each lease would issue a new credential, and the old one ends
     * with its lease anyway. A failed warm-up fails the step (it is tried again next time), since
     * the filter cannot redact what it does not know.
     */
    const warmed = new Map<string, { promise: Promise<void>; settledAtMs?: number; refsEpoch: number }>();
    /**
     * The tenant's refs epoch (see `REFS_META_COLLECTION`): one point read, so a ref registered on
     * another process is seen on the next warm-up or release check here, not when the cache expires.
     */
    const refsEpochOf = async (store: ReadOnlyTenantStoreView): Promise<number> =>
      (await store.get(REFS_META_COLLECTION, REFS_META_ID))?.version ?? 0;
    const isWarmAndFresh = (tenantId: string, nowMs: number, refsEpoch: number): boolean => {
      const existing = warmed.get(tenantId);
      if (!existing || existing.settledAtMs === undefined) return false;
      if (existing.refsEpoch < refsEpoch) return false;
      if (warmCacheTtlMs === 0) return false;
      return nowMs - existing.settledAtMs < warmCacheTtlMs;
    };

    const warmTenant = async (ctx: RuntimeContext): Promise<void> => {
      const store = handles.storeFor(ctx);
      const tenantId = store.tenantId;
      // Read before the refs, so the refs the warm-up lists include every one up to this epoch.
      const refsEpoch = await refsEpochOf(store);
      const nowMs = ctx.nowMs();
      // Checked after the read: of two calls racing here, the second finds the first one's warm-up.
      const existing = warmed.get(tenantId);
      if (existing && existing.refsEpoch >= refsEpoch) {
        if (existing.settledAtMs === undefined) {
          return existing.promise;
        }
        if (warmCacheTtlMs > 0 && nowMs - existing.settledAtMs < warmCacheTtlMs) {
          return existing.promise;
        }
      }
      const entry: { promise: Promise<void>; settledAtMs?: number; refsEpoch: number } = {
        promise: Promise.resolve(),
        refsEpoch,
      };
      entry.promise = (async () => {
        const docs = await store.query<StoredCredentialRef>('credential_refs', { index: 'by_tenant', values: [tenantId] });
        for (const { data: ref } of docs) {
          if (ref.dynamic === true || !isVaultKeyAllowed(tenantId, ref.vaultKey)) continue;
          try {
            remember(tenantId, (await vault.lease(ctx, ref.vaultKey, ref.ttlSeconds ?? defaultTtl)).value);
          } catch (err) {
            // A key the vault no longer has holds no value that could leak.
            if ((err as { code?: unknown } | undefined)?.code !== 'VAULT_KEY_NOT_FOUND') throw err;
          }
        }
        entry.settledAtMs = ctx.nowMs();
      })();
      warmed.set(tenantId, entry);
      entry.promise.catch(() => {
        if (warmed.get(tenantId) === entry) warmed.delete(tenantId);
      });
      return entry.promise;
    };

    /**
     * Values this kit leased for other tenants only. The vault's own `redact` knows every value
     * leased in the process (including platform secrets such as a model key, which every tenant's
     * output must have scrubbed), so another tenant's leased value is masked from it: otherwise
     * whether tenant B's text gets redacted or blocked would tell B that it guessed A's secret.
     */
    const foreignSecretsFor = (tenantId: string): string[] => {
      const own = secretsForTenant(tenantId);
      const foreign = new Set<string>();
      for (const [other, values] of activeSecretsByTenant) {
        if (other === tenantId) continue;
        for (const v of values) if (v.length > 0 && !own.has(v)) foreign.add(v);
      }
      // Longest first, so a foreign value containing another is masked whole.
      return [...foreign].sort((a, b) => b.length - a.length);
    };

    /** `vault.redact` with other tenants' leased values left as they were, unless part of a longer platform secret. */
    const vaultRedactFor = (ctx: RuntimeContext, tenantId: string, text: string): string => {
      const foreign = foreignSecretsFor(tenantId);
      if (foreign.length === 0) return vault.redact(ctx, text);
      // Private-use sentinels the text itself cannot forge (any already present are escaped first).
      const ESC = '\uE000';
      const OPEN = '\uE001';
      const CLOSE = '\uE002';
      let masked = text.split(ESC).join(`${ESC}${ESC}`).split(OPEN).join(`${ESC}o`).split(CLOSE).join(`${ESC}c`);
      const baseUnredactedLen = vault.redact(ctx, masked).split('[REDACTED]').join('').length;
      foreign.forEach((value, i) => {
        if (!masked.includes(value)) return;
        const sentinel = `${OPEN}${i}${CLOSE}`;
        // Mask only occurrences of `value` that do not break a longer platform secret in `vault.redact`.
        let pos = 0;
        while ((pos = masked.indexOf(value, pos)) !== -1) {
          const candidate = masked.slice(0, pos) + sentinel + masked.slice(pos + value.length);
          const candidateUnredactedLen = vault
            .redact(ctx, candidate)
            .replace(new RegExp(`${OPEN}\\d+${CLOSE}`, 'g'), '')
            .split('[REDACTED]')
            .join('').length;
          if (candidateUnredactedLen <= baseUnredactedLen) {
            masked = candidate;
            pos += sentinel.length;
          } else {
            pos += value.length;
          }
        }
      });
      let out = vault.redact(ctx, masked);
      out = out.replace(new RegExp(`${OPEN}(\\d+)${CLOSE}`, 'g'), (_m, i: string) => foreign[Number(i)]!);
      return out.replace(new RegExp(`${ESC}(${ESC}|o|c)`, 'g'), (_m, c: string) => (c === 'o' ? OPEN : c === 'c' ? CLOSE : ESC));
    };

    // Leased values for this tenant first (longest first, so a secret inside another is not left
    // half-shown), then whatever else the vault knows to scrub (never another tenant's value),
    // followed by tenant-agnostic credential format patterns.
    const redactTextFor = (ctx: RuntimeContext, tenantId: string, text: string): string =>
      redactPatternMatches(activePatterns, vaultRedactFor(ctx, tenantId, redactSecrets(text, secretsForTenant(tenantId))));

    /**
     * Scrubs every string a value carries, as `collectStrings` sees them: strings, the text of numbers,
     * booleans and bigints (a numeric PIN is still a secret), and object keys. Two keys that redact to
     * the same text are both kept, under distinct names.
     */
    const redactValueFor = <T>(ctx: RuntimeContext, tenantId: string, value: T, seen = new WeakSet<object>()): T => {
      if (typeof value === 'string') {
        return redactTextFor(ctx, tenantId, value) as T;
      }
      if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
        const text = String(value);
        const redacted = redactTextFor(ctx, tenantId, text);
        return (redacted === text ? value : redacted) as T;
      }
      if (Array.isArray(value)) {
        if (seen.has(value)) return [] as unknown as T;
        seen.add(value);
        return value.map((item) => redactValueFor(ctx, tenantId, item, seen)) as T;
      }
      if (value !== null && typeof value === 'object') {
        if (seen.has(value)) return {} as unknown as T;
        seen.add(value);
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(value)) {
          let key = redactTextFor(ctx, tenantId, k);
          for (let n = 2; key !== k && Object.hasOwn(out, key); n++) key = `${redactTextFor(ctx, tenantId, k)}#${n}`;
          out[key] = redactValueFor(ctx, tenantId, v, seen);
        }
        return out as T;
      }
      return value;
    };

    const containsSecretFor = (ctx: RuntimeContext, tenantId: string, text: string): boolean => {
      for (const s of secretsForTenant(tenantId)) {
        if (s.length > 0 && text.includes(s)) return true;
      }
      if (hasPatternMatch(activePatterns, text)) return true;
      return vaultRedactFor(ctx, tenantId, text) !== text;
    };

    const maxSecretLengthFor = (tenantId: string, nowMs: number): number => {
      forgetExpired(tenantId, nowMs);
      let maxLen = 0;
      for (const s of secretsForTenant(tenantId)) {
        if (s.length > maxLen) maxLen = s.length;
      }
      return maxLen;
    };

    /** Checks every string a value carries (see `collectStrings`), so escaping cannot hide a secret. */
    const valueContainsSecretFor = (ctx: RuntimeContext, tenantId: string, value: unknown): boolean =>
      collectStrings(value).some((s) => containsSecretFor(ctx, tenantId, s));

    const secretsPort: SecretsPort = {
      async registerRef(ctx, ref) {
        const store = handles.storeFor(ctx);
        assertVaultKeyAllowed(store.tenantId, ref.vaultKey);
        // The ref is registered for its target: a ref under another id for the same target (a ref a
        // host renamed) is replaced, so a lease never picks between two by index order. Each delete
        // is against the version read, so a concurrent change fails this commit instead.
        const sameTarget = await store.query<StoredCredentialRef>('credential_refs', { index: 'by_target', values: [ref.target] });
        // Already stored exactly as declared, and alone on its target: nothing to write. Writing it
        // again would move the refs epoch, and every other process would refuse releases until it
        // warmed up again; a host that applies its seeds on every start (a command line polled every
        // few seconds) would keep the epoch moving for nothing.
        if (sameTarget.length === 1 && sameTarget[0]!.id === ref.id && sameStoredRef(sameTarget[0]!.data, ref, store.tenantId)) {
          return;
        }
        await store.commit({
          writes: [
            ...sameTarget
              .filter((doc) => doc.id !== ref.id)
              .map((doc) => ({ kind: 'delete' as const, collection: 'credential_refs', id: doc.id, expectedVersion: doc.version })),
            {
              kind: 'put',
              collection: 'credential_refs',
              id: ref.id,
              data: { ...ref, tenantId: ctx.tenantId } satisfies StoredCredentialRef as unknown as Record<string, unknown>,
            },
            // Moves the tenant's refs epoch in the same commit, so every other process sharing the
            // store knows its warm cache is missing this ref (a put always bumps the version).
            { kind: 'put', collection: REFS_META_COLLECTION, id: REFS_META_ID, data: { lastRefId: ref.id } },
          ],
        });
        // Invalidate local warm cache so subsequent checks pick up the new static ref immediately.
        warmed.delete(ctx.tenantId);
      },

      async leaseForTarget(ctx, target): Promise<LeasedCredential> {
        await warmTenant(ctx);
        const store = handles.storeFor(ctx);
        const docs = await store.query<CredentialRef>('credential_refs', { index: 'by_target', values: [target] });
        const ref = docs[0]?.data;
        if (!ref) {
          throw new Error(`No credential_ref registered for target "${target}".`);
        }
        assertVaultKeyAllowed(store.tenantId, ref.vaultKey);
        const lease = await vault.lease(ctx, ref.vaultKey, ref.ttlSeconds ?? defaultTtl);
        forgetExpired(store.tenantId, ctx.nowMs());
        remember(store.tenantId, lease.value, ref.dynamic === true ? lease.expiresAtMs : undefined);
        if (ref.dynamic === true) {
          await recordOpenLease(ctx, ref.id, lease.leaseId, lease.expiresAtMs);
        }
        return {
          leaseId: lease.leaseId,
          refId: ref.id,
          target: ref.target,
          secretValue: lease.value,
          expiresAtMs: lease.expiresAtMs,
        };
      },

      async releaseLease(ctx, leaseId) {
        const store = handles.storeFor(ctx);
        const open = await store.get<StoredDynamicLease>(LEASES_COLLECTION, leaseId);
        // A static secret's lease, an unknown or released id, or another tenant's lease (not in
        // this tenant's store): nothing to end.
        if (open === undefined) return;
        try {
          await store.commit({ writes: [{ kind: 'delete', collection: LEASES_COLLECTION, id: leaseId, expectedVersion: open.version }] });
        } catch (err) {
          // Another process released it first, and revoked it.
          if ((err as { code?: unknown } | undefined)?.code === 'CAS_CONFLICT') return;
          throw err;
        }
        // A lease that already ended on its own has nothing left to revoke.
        if (open.data.expiresAtMs <= ctx.nowMs()) return;
        // The value stays in the redaction set until its lease would have ended (forgetExpired).
        if (typeof vault.revoke === 'function') await vault.revoke(ctx, leaseId);
      },

      warmTenant: (ctx) => warmTenant(ctx),
      redactText: (ctx, text) => redactTextFor(ctx, handles.storeFor(ctx).tenantId, text),
      redactValue: (ctx, value) => redactValueFor(ctx, handles.storeFor(ctx).tenantId, value),
      containsSecret: (ctx, text) => containsSecretFor(ctx, handles.storeFor(ctx).tenantId, text),
      maxSecretLength: (ctx) => maxSecretLengthFor(handles.storeFor(ctx).tenantId, ctx.nowMs()),
    };

    /**
     * The redaction members alone, over the same values: what a kit that only scrubs or checks text
     * gets, without the members that lease, release or register credentials.
     */
    const redactorPort: RedactorPort = {
      warmTenant: (ctx) => warmTenant(ctx),
      redactText: secretsPort.redactText,
      redactValue: secretsPort.redactValue,
      containsSecret: secretsPort.containsSecret,
      maxSecretLength: secretsPort.maxSecretLength,
    };

    return {
      ports: { [SECRETS_PORT]: secretsPort, [REDACTOR_PORT]: redactorPort },
      filters: {
        'secret-redact': async (ctx, _input, items: readonly ContextItem[]) => {
          await warmTenant(ctx);
          forgetExpired(ctx.tenantId, ctx.nowMs());
          return items.map((item) => ({
            ...item,
            content: redactValueFor(ctx, ctx.tenantId, item.content),
          }));
        },
      },
      guards: {
        'secret-leak-guard': async ({ ctx, store }, output: OutputReleaseInput) => {
          forgetExpired(ctx.tenantId, ctx.nowMs());
          if (containsSecretFor(ctx, ctx.tenantId, output.text ?? '') || valueContainsSecretFor(ctx, ctx.tenantId, output.structured)) {
            return {
              decision: 'deny',
              code: 'SECRET_LEAK_BLOCKED',
              reason: 'Output blocked: contains a leased secret value.',
            };
          }
          // Guard Phase 1 is read-only (vault.lease is forbidden here). If this tenant has static
          // credential refs and this process has not warmed (or its warm cache expired), fail
          // closed instead of letting unknown static secrets pass through unblocked.
          // A ref registered on another process since this one warmed up makes the cache stale too:
          // the epoch read costs one point read per release, and `warmTenant` (which `tasks` calls
          // just before release) has already caught up, so only a ref registered in between denies.
          if (!isWarmAndFresh(ctx.tenantId, ctx.nowMs(), await refsEpochOf(store))) {
            const docs = await store.query<StoredCredentialRef>('credential_refs', {
              index: 'by_tenant',
              values: [ctx.tenantId],
            });
            const hasStaticRefs = docs.some(
              ({ data: ref }) => ref.dynamic !== true && isVaultKeyAllowed(ctx.tenantId, ref.vaultKey)
            );
            if (hasStaticRefs) {
              return {
                decision: 'deny',
                code: CODE_SECRETS_NOT_WARMED,
                reason: 'Output blocked: tenant static secrets have not been warmed on this process.',
              };
            }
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
