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

/** Shortest wait between refreshes, and the wait after a failed one. */
const MIN_DELAY_MS = 50;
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
 * renew it, the key is leased again. A value that changed goes to the driver through its
 * `updateSecrets` hook, and the leases it replaces are revoked afterwards. A driver without the hook
 * cannot take a new value: that is reported and its secrets are no longer refreshed (it keeps the old
 * ones until they stop working). A failed refresh is reported and tried again later.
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

  const refresh = async (set: DriverSecretSet): Promise<void> => {
    if (stopped) return;
    const replaced: HeldSecretLease[] = [];
    const fresh: HeldSecretLease[] = [];
    const changedNames: string[] = [];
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
        const next = await vault.lease(item.vaultKey, options.ttlSeconds);
        if (next.value !== item.lease.value) {
          replaced.push(item.lease);
          fresh.push(next);
          changedNames.push(item.secretName);
        }
        item.lease = next;
      }
    } catch (err) {
      report(err, set.portName);
      schedule(set, Math.min(RETRY_DELAY_MS, Math.max(MIN_DELAY_MS, nextDelay(set) / 2)));
      return;
    }
    if (changedNames.length > 0) {
      const update = (set.instance as DriverInstance | null | undefined)?.updateSecrets;
      if (typeof update !== 'function') {
        report(
          new Error(
            `driver "${set.driverId}" was given new values for ${changedNames.join(', ')} but has no updateSecrets hook; it keeps the old values until they stop working.`
          ),
          set.portName
        );
        for (const lease of fresh) await vault.revoke?.(lease.leaseId).catch(() => undefined);
        return;
      }
      for (const name of changedNames) set.secrets[name] = set.leased.find((l) => l.secretName === name)!.lease.value;
      try {
        await update.call(set.instance, Object.freeze({ ...set.secrets }));
      } catch (err) {
        report(err, set.portName);
        schedule(set, RETRY_DELAY_MS);
        return;
      }
      for (const lease of replaced) await vault.revoke?.(lease.leaseId).catch(() => undefined);
    }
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
