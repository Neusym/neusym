import type { Clock, DriverInstance } from '@neusym/sdk';

/** A lease as `vault@1` hands it out. */
export interface HeldSecretLease {
  readonly leaseId: string;
  readonly value: string;
  readonly expiresAtMs: number;
}

/** The vault members the refresher uses (`renew` and `revoke` are optional in `vault@1`). */
export interface RefreshingVault {
  lease(key: string, ttlSeconds: number): Promise<HeldSecretLease>;
  renew?(leaseId: string, ttlSeconds: number): Promise<HeldSecretLease>;
  revoke?(leaseId: string): Promise<void>;
}

/** One secret a driver was given from the vault, and the lease it came with. */
export interface LeasedDriverSecret {
  readonly secretName: string;
  readonly vaultKey: string;
  lease: HeldSecretLease;
}

/** A driver's resolved secrets, the ones among them leased from the vault, and the driver itself. */
export interface DriverSecretSet {
  readonly portName: string;
  readonly driverId: string;
  readonly instance: unknown;
  readonly secrets: Record<string, string>;
  readonly leased: LeasedDriverSecret[];
}

export interface SecretRefreshOptions {
  readonly clock: Clock;
  /** Lease length asked for on every lease and renewal (seconds). */
  readonly ttlSeconds: number;
  /** Refresh once this share of a lease's remaining life has passed (default 0.7). */
  readonly refreshAt?: number;
  /** Told about a refresh that failed or a value a driver cannot take; a process warning by default. */
  readonly onError?: (err: Error, portName: string) => void;
}

export interface SecretRefresher {
  stop(): Promise<void>;
}

/** Shortest wait between refreshes. */
const MIN_DELAY_MS = 50;
/** A failed round is tried again at half the time left before the next refresh, within these bounds. */
const RETRY_MIN_DELAY_MS = 1_000;
const RETRY_DELAY_MS = 30_000;

function codeOf(err: unknown): unknown {
  return (err as { code?: unknown } | null)?.code;
}

function defaultReport(err: Error, portName: string): void {
  process.emitWarning(`driver "${portName}" secret refresh: ${err.message}`, { code: 'NEUSYM_SECRET_REFRESH' });
}

/**
 * Keeps the secrets drivers were given from the vault alive: once `refreshAt` of a lease's remaining
 * life has passed, each lease is renewed (`vault.renew`, keeping its value), or, when the vault cannot
 * renew it, the key is leased again. The values that changed go to the driver together through its
 * `updateSecrets` hook, and the leases they replace are revoked afterwards. A driver without the hook
 * cannot take a new value: that is reported and the secrets whose values changed are no longer
 * refreshed (it keeps the old ones until they stop working), while its other secrets still are. A
 * failed refresh changes nothing, is reported and is tried again later.
 */
export function startSecretRefresh(
  vault: RefreshingVault,
  sets: readonly DriverSecretSet[],
  options: SecretRefreshOptions
): SecretRefresher {
  const refreshAt = options.refreshAt !== undefined && options.refreshAt > 0 && options.refreshAt < 1 ? options.refreshAt : 0.7;
  const report = (err: unknown, portName: string): void => {
    try {
      (options.onError ?? defaultReport)(err instanceof Error ? err : new Error(String(err)), portName);
    } catch {
      // A reporter that throws never stops the refresher.
    }
  };
  const timers = new Map<DriverSecretSet, ReturnType<typeof setTimeout>>();
  const running = new Set<Promise<void>>();
  let stopped = false;

  const schedule = (set: DriverSecretSet, delayMs: number): void => {
    if (stopped) return;
    const timer = setTimeout(() => {
      timers.delete(set);
      const run = refresh(set).finally(() => running.delete(run));
      running.add(run);
    }, Math.max(MIN_DELAY_MS, delayMs));
    timer.unref?.();
    timers.set(set, timer);
  };

  const nextDelay = (set: DriverSecretSet): number => {
    const soonest = Math.min(...set.leased.map((l) => l.lease.expiresAtMs));
    return Number.isFinite(soonest) ? (soonest - options.clock.nowMs()) * refreshAt : RETRY_DELAY_MS;
  };

  /** A lease that already ran out must not turn retries into a busy loop against the vault. */
  const retryDelay = (set: DriverSecretSet): number => Math.min(RETRY_DELAY_MS, Math.max(RETRY_MIN_DELAY_MS, nextDelay(set) / 2));

  /** Revokes leases the driver never took; they hold credentials no one will use. */
  const discard = async (leases: readonly HeldSecretLease[]): Promise<void> => {
    for (const lease of leases) await vault.revoke?.(lease.leaseId).catch(() => undefined);
  };

  /**
   * One round for one driver, all or nothing for its changed values: every lease is renewed or
   * leased again first, and only then does the driver get the new values, all of them in one
   * `updateSecrets` call. The set's leases and secrets change only after the driver took them. A
   * round that fails part way (a vault error on one key, or `updateSecrets` throwing) leaves the
   * driver and the set as they were, revokes the leases it fetched for nothing, and is tried again,
   * so a driver with two secrets (an access key and its secret key) never gets one new and one old.
   * A renewal keeps a lease's value, so it is kept even when the round fails.
   */
  const refresh = async (set: DriverSecretSet): Promise<void> => {
    if (stopped) return;
    /** Leases fetched again this round (a renewal keeps the value, so it is kept at once). */
    const fetched = new Map<LeasedDriverSecret, HeldSecretLease>();
    try {
      for (const item of set.leased) {
        if (vault.renew) {
          try {
            item.lease = await vault.renew(item.lease.leaseId, options.ttlSeconds);
            continue;
          } catch (err) {
            if (codeOf(err) !== 'VAULT_LEASE_NOT_RENEWABLE') throw err;
          }
        }
        fetched.set(item, await vault.lease(item.vaultKey, options.ttlSeconds));
      }
    } catch (err) {
      await discard([...fetched.values()]);
      report(err, set.portName);
      schedule(set, retryDelay(set));
      return;
    }

    const changed = [...fetched].filter(([item, lease]) => lease.value !== item.lease.value);
    const update = (set.instance as DriverInstance | null | undefined)?.updateSecrets;
    if (changed.length > 0 && typeof update !== 'function') {
      report(
        new Error(
          `driver "${set.driverId}" was given new values for ${changed.map(([item]) => item.secretName).join(', ')} but has no updateSecrets hook; it keeps the old values until they stop working.`
        ),
        set.portName
      );
      // Those secrets are no longer refreshed: the driver keeps their old leases (not revoked, it still
      // uses them) and the new ones are given back. The set's other secrets are still kept alive, the
      // ones renewed this round and the ones read again with the same value alike.
      const dropped = new Set(changed.map(([item]) => item));
      await discard(changed.map(([, lease]) => lease));
      for (const item of dropped) fetched.delete(item);
      for (let i = set.leased.length - 1; i >= 0; i--) {
        if (dropped.has(set.leased[i]!)) set.leased.splice(i, 1);
      }
      for (const [item, lease] of fetched) item.lease = lease;
      if (set.leased.length > 0) schedule(set, nextDelay(set));
      return;
    }
    if (changed.length > 0 && typeof update === 'function') {
      const next = { ...set.secrets };
      for (const [item, lease] of changed) next[item.secretName] = lease.value;
      try {
        await update.call(set.instance, Object.freeze({ ...next }));
      } catch (err) {
        await discard([...fetched.values()]);
        report(err, set.portName);
        schedule(set, retryDelay(set));
        return;
      }
      Object.assign(set.secrets, next);
    }
    // The driver holds the new values (or none changed): the set follows, and the leases replaced
    // by new values are revoked. A lease read again with the same value (a KV secret) just takes
    // the old one's place.
    const replaced: HeldSecretLease[] = [];
    for (const [item, lease] of fetched) {
      if (lease.value !== item.lease.value) replaced.push(item.lease);
      item.lease = lease;
    }
    await discard(replaced);
    schedule(set, nextDelay(set));
  };

  for (const set of sets) {
    if (set.leased.length > 0) schedule(set, nextDelay(set));
  }

  return {
    async stop() {
      stopped = true;
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
      await Promise.all([...running]);
    },
  };
}
