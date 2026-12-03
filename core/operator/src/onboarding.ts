import type { Kernel, KitMigrationPlanReport } from '@neusym/kernel';
import type { ResolvedDomainSeeds } from '@neusym/loader';
import { applyDomainSeeds, hasDomainSeeds, type AppliedDomainSeeds } from './seeds.js';

export interface OnboardTenantOptions {
  /**
   * The domain seeds of the kernel's workspace, applied after the migrations as boot applies them to
   * its seed tenants. Absent or empty: migrations only.
   */
  readonly seeds?: ResolvedDomainSeeds;
}

export interface TenantOnboarding {
  readonly tenantId: string;
  /** One report per versioned kit, as `kernel.migrateTenant` returns them. */
  readonly migrations: readonly KitMigrationPlanReport[];
  /** What the seeds added; absent without seeds. */
  readonly seeds?: AppliedDomainSeeds;
}

/** What `onboardTenant` uses of a kernel. */
export type OnboardingKernel = Pick<Kernel, 'migrateTenant' | 'createContext' | 'getPort'>;

interface Onboarding {
  readonly seeds: ResolvedDomainSeeds | undefined;
  readonly run: Promise<TenantOnboarding>;
}

/** Per kernel, per tenant: its onboarding, running or done. A failed one is dropped. */
const onboardings = new WeakMap<OnboardingKernel, Map<string, Onboarding>>();

/**
 * Brings a tenant the kernel did not migrate at boot (an OIDC tenant on its first request) up to
 * date before its first work: `kernel.migrateTenant`, then the workspace's domain seeds, as boot does
 * for its seed tenants. A host can call it before every request of a tenant:
 *
 * - It runs once per kernel and tenant. A call while it runs, or after it succeeded, gets that run's
 *   result; a failed run is not kept, so the next call tries again. A reload's new kernel onboards
 *   each tenant again, since its kits may be newer.
 * - Seeds are applied idempotently but by reading first, so two applications to one tenant at once
 *   could both write: calls on one kernel never overlap for a tenant. A call with other `seeds` than
 *   the tenant's last onboarding on this kernel runs again, after it.
 * - It refuses what `migrateTenant` refuses: an unbooted kernel (`KERNEL_NOT_BOOTED`), a stopping
 *   one (`KERNEL_STOPPED`), a blank tenant (`TENANT_REQUIRED`).
 *
 * Seeds are applied as `loader`, the actor boot applies them as.
 */
export function onboardTenant(
  kernel: OnboardingKernel,
  tenantId: string,
  options: OnboardTenantOptions = {}
): Promise<TenantOnboarding> {
  let tenants = onboardings.get(kernel);
  if (tenants === undefined) {
    tenants = new Map();
    onboardings.set(kernel, tenants);
  }
  const previous = tenants.get(tenantId);
  if (previous !== undefined && previous.seeds === options.seeds) return previous.run;

  const after = previous?.run.then(
    () => undefined,
    () => undefined
  );
  const run = (async (): Promise<TenantOnboarding> => {
    await after;
    const migrations = await kernel.migrateTenant(tenantId);
    const seeds =
      options.seeds !== undefined && hasDomainSeeds(options.seeds)
        ? await applyDomainSeeds(kernel, kernel.createContext({ tenantId, actorId: 'loader' }), options.seeds)
        : undefined;
    return { tenantId, migrations, ...(seeds !== undefined ? { seeds } : {}) };
  })();
  const onboarding: Onboarding = { seeds: options.seeds, run };
  tenants.set(tenantId, onboarding);
  const held = tenants;
  run.catch(() => {
    if (held.get(tenantId) === onboarding) held.delete(tenantId);
  });
  return run;
}
