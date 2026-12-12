import { StoreError } from '@neusym/sdk';
import type { DriverInstance, DriverManifest, KitDefinition, KitInstance } from '@neusym/sdk';
import type { EventDelivery } from './delivery.js';
import { EVENT_CHAIN_ANCHORS_SPEC } from './event-chains.js';
import { createKitHandles, registerKit, type KitWiring } from './kit-wiring.js';
import {
  KIT_SCHEMA_VERSIONS_SPEC,
  runKitMigrationsForTenant,
  type KitMigrationPlanReport,
} from './migrations.js';

export const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Orders kits so that a kit is created after the kits providing its required ports.
 * Stable for kits without such a dependency; a cycle keeps the given order (those kits
 * must resolve each other lazily).
 */
function orderKitsByRequiredPorts(kits: readonly KitDefinition[]): KitDefinition[] {
  const byId = new Map(kits.map((k) => [k.manifest.id, k]));
  const providerOf = new Map<string, string>();
  for (const k of kits) {
    for (const port of k.manifest.provides) providerOf.set(port, k.manifest.id);
  }

  const ordered: KitDefinition[] = [];
  const state = new Map<string, 'visiting' | 'done'>();
  const visit = (kit: KitDefinition): void => {
    const id = kit.manifest.id;
    if (state.has(id)) return;
    state.set(id, 'visiting');
    for (const port of kit.manifest.requires) {
      const providerId = providerOf.get(port);
      const provider = providerId && providerId !== id ? byId.get(providerId) : undefined;
      if (provider) visit(provider);
    }
    state.set(id, 'done');
    ordered.push(kit);
  };
  for (const k of kits) visit(k);
  return ordered;
}

/** One bound driver's answer to a readiness check. */
export interface DriverReadiness {
  /** The port name the driver is bound to (`store`, `vault`, `identity`, ...). */
  readonly port: string;
  readonly driverId: string;
  readonly ready: boolean;
  /** Why not, when not ready: the driver's error code (or `NOT_READY`) and message. */
  readonly code?: string;
  readonly message?: string;
}

export interface KernelReadiness {
  /** Booted, not stopping, and every driver that can tell says it can serve. */
  readonly ready: boolean;
  readonly drivers: readonly DriverReadiness[];
}

const DEFAULT_READINESS_TIMEOUT_MS = 2_000;

/** What boot, stop and migrations work with: what kits are wired with, the boot options they read, and delivery. */
export interface LifecycleParts extends KitWiring {
  /** The kernel's boot options, read on every use. */
  readonly options: KitWiring['options'] & {
    readonly kits: readonly KitDefinition[];
    readonly drivers: ReadonlyMap<string, { readonly manifest: DriverManifest; readonly instance: unknown }>;
    readonly migrationTenants?: readonly string[];
    readonly spanFlushTimeoutMs?: number;
  };
  readonly delivery: EventDelivery;
}

/**
 * Where a kernel is in its life, and the steps that move it: boot (all or nothing), stop, tenant
 * migrations, and the readiness check. One per kernel; the kernel's public methods call into it.
 */
export class KernelLifecycle {
  private readonly kitInstances = new Map<string, KitInstance>();
  private stopping = false;
  private booted = false;
  /** Set once stop() ran: drivers are closed and registrations stay behind, so this kernel never boots again (review #10). */
  private stopped = false;
  /** Set when boot() failed: what it started was stopped, but its registrations stay, so it never boots again. */
  private bootFailed = false;
  /** Per tenant: the end of its latest `migrateTenant` run (settled, never rejecting), while one runs. */
  private readonly tenantMigrations = new Map<string, Promise<void>>();

  constructor(
    private readonly parts: LifecycleParts,
    /** The bound drivers' port names, in the order they are flushed and closed. */
    private readonly driverStopOrder: readonly string[]
  ) {}

  /** Whether a stop has begun: nothing new is delivered or migrated from then on. */
  isStopping(): boolean {
    return this.stopping;
  }

  /** `Kernel.migrateTenant`. */
  async migrateTenant(
    tenantId: string,
    options?: { readonly dryRun?: boolean }
  ): Promise<readonly KitMigrationPlanReport[]> {
    if (this.stopping || this.stopped) {
      throw Object.assign(new Error('This kernel is stopping or stopped; it migrates no more tenants.'), {
        code: 'KERNEL_STOPPED',
      });
    }
    if (!this.booted) {
      throw Object.assign(new Error('Boot the kernel before migrating a tenant: boot registers the collections migrations use.'), {
        code: 'KERNEL_NOT_BOOTED',
      });
    }
    if (typeof tenantId !== 'string' || tenantId.trim().length === 0) {
      throw new StoreError('TENANT_REQUIRED', 'A non-empty tenantId is required to migrate a tenant.');
    }
    const previous = this.tenantMigrations.get(tenantId) ?? Promise.resolve();
    const run = previous.then(() => this.applyKitMigrations(tenantId, options));
    const settled = run.then(
      () => undefined,
      () => undefined
    );
    this.tenantMigrations.set(tenantId, settled);
    void settled.then(() => {
      if (this.tenantMigrations.get(tenantId) === settled) this.tenantMigrations.delete(tenantId);
    });
    return run;
  }

  /** Runs (or with `dryRun`, plans) every versioned kit's migrations for `tenantId`, providers first. */
  private async applyKitMigrations(
    tenantId: string,
    options?: { readonly dryRun?: boolean }
  ): Promise<readonly KitMigrationPlanReport[]> {
    const reports: KitMigrationPlanReport[] = [];
    for (const def of orderKitsByRequiredPorts(this.parts.options.kits)) {
      if (def.manifest.dataSchemaVersion === undefined) continue;
      const report = await runKitMigrationsForTenant({
        store: this.parts.store,
        tenantId,
        manifest: def.manifest,
        migrations: def.migrations ?? [],
        makeContext: (tid) => this.parts.contexts.createContext({ tenantId: tid, actorId: 'kernel:migrator' }),
        dryRun: options?.dryRun === true,
      });
      if (report) reports.push(report);
    }
    return reports;
  }

  /** `Kernel.boot`. */
  async boot(): Promise<void> {
    if (this.booted) return;
    if (this.stopped) {
      throw Object.assign(
        new Error('This kernel was stopped and cannot boot again: its drivers are closed. Boot a new kernel.'),
        { code: 'KERNEL_STOPPED' }
      );
    }
    if (this.bootFailed) {
      throw Object.assign(
        new Error('This kernel failed to boot and was rolled back; its kits stay registered. Boot a new kernel.'),
        { code: 'KERNEL_BOOT_FAILED' }
      );
    }
    this.stopping = false;
    try {
      await this.bootSteps();
    } catch (err) {
      this.bootFailed = true;
      // Stop every kit instantiated so far (newest first), including created-but-unstarted kits
      // whose create() already allocated resources (such as worker isolate threads).
      const rollbackErrors = await this.stopRunningParts([...this.kitInstances.values()]);
      // stop() must not stop these kits a second time; the drivers are still the host's to close.
      this.kitInstances.clear();
      if (rollbackErrors.length > 0 && err instanceof Error && Object.isExtensible(err)) {
        Object.defineProperty(err, 'rollbackErrors', { value: rollbackErrors, enumerable: false });
      }
      throw err;
    }
    this.booted = true;
  }

  private async bootSteps(): Promise<void> {
    // 1. Register declared collections on store (plus internal schema ledger when versioned kits exist)
    const colSpecs = [...this.parts.plan.collections.values()].map((entry) => entry.spec);
    const hasVersionedKits = this.parts.options.kits.some((k) => k.manifest.dataSchemaVersion !== undefined);
    if (hasVersionedKits) {
      colSpecs.push(KIT_SCHEMA_VERSIONS_SPEC);
    }
    // Every kit is handed `eventChains`, so its anchors' collection always exists.
    colSpecs.push(EVENT_CHAIN_ANCHORS_SPEC);
    if (colSpecs.length > 0) {
      this.parts.store.registerCollections(colSpecs);
    }

    // 2. Expose bound driver ports
    for (const [, entry] of this.parts.options.drivers) {
      this.parts.ports.bindDriver(entry.manifest.port, entry.instance);
    }

    // 3. Instantiate kits with least-privilege RuntimeHandles, providers before consumers
    for (const def of orderKitsByRequiredPorts(this.parts.options.kits)) {
      const handles = createKitHandles(def, this.parts);

      // Validated config with manifest schema defaults already applied (Rule 11)
      const resolvedConfig = this.parts.plan.resolvedKitConfigs.get(def.manifest.id) ?? {};
      const instance = await def.create(handles, resolvedConfig);
      this.kitInstances.set(def.manifest.id, instance);

      registerKit(def, instance, this.parts);
    }

    // 4. Register the subscriptions with the store (fixing `latest` start positions) before any kit
    //    can commit, then let commits wake the bus
    await this.parts.bus.start?.();
    this.parts.delivery.setStarted(true);

    // 4b. Run fenced kit data schema migrations BEFORE any kit start() executes
    if (hasVersionedKits) {
      const migrationTenants = this.parts.options.migrationTenants ?? ['default'];
      for (const tid of migrationTenants) {
        await this.applyKitMigrations(tid);
      }
    }

    // 5. Start kits. If any step fails here (or earlier in steps 3-4b), boot rollback stops every
    //    instantiated kit in reverse creation order so nothing created in step 3 outlives the boot.
    for (const instance of this.kitInstances.values()) {
      await instance.start?.();
    }

    // 6. Start multi-process bus watcher (e.g. Postgres LISTEN/NOTIFY + leased fallback sweep) when
    //    automatic delivery is enabled, so events committed in peer processes or left behind before
    //    boot are delivered automatically without manual drain calls.
    await this.parts.delivery.watchBus();
  }

  /**
   * Stops what the kernel itself runs, for stop() and for a boot that failed: automatic delivery first
   * (the bus watch and pending retries; what they would retry stays in the log for the next start),
   * then, once deliveries and tenant migrations in flight have ended (they run kit handlers and kit
   * migration steps), `kits` newest first, then the span writes. One failing step must not leave the
   * rest running: every step runs, and the failures are returned.
   */
  private async stopRunningParts(kits: readonly KitInstance[]): Promise<unknown[]> {
    this.stopping = true;
    this.parts.delivery.cancelRetries();
    const errors: unknown[] = [];
    const attempt = async (step: () => unknown): Promise<void> => {
      try {
        await step();
      } catch (err) {
        errors.push(err);
      }
    };
    const stopWatch = this.parts.delivery.takeBusWatch();
    if (stopWatch) await attempt(() => stopWatch());
    await attempt(() => this.parts.delivery.settleEvents());
    // A tenant migration still running finishes before the kits stop and the store closes under it.
    await attempt(() => Promise.all([...this.tenantMigrations.values()]));
    for (const instance of [...kits].reverse()) {
      await attempt(() => instance.stop?.());
    }
    // Wait for any in-flight async SpanSink.recordSpan writes before flushing/closing telemetry.
    await attempt(() => this.parts.tracer.flush(this.parts.options.spanFlushTimeoutMs));
    this.parts.delivery.setStarted(false);
    return errors;
  }

  async stop(): Promise<void> {
    const errors = await this.stopRunningParts([...this.kitInstances.values()]);
    const attempt = async (step: () => unknown): Promise<void> => {
      try {
        await step();
      } catch (err) {
        errors.push(err);
      }
    };
    // Rule 9: Flush and close ALL bound drivers in reverse dependency order (the store closes last)
    for (const portName of this.driverStopOrder) {
      const inst = this.parts.options.drivers.get(portName)?.instance as DriverInstance | undefined;
      await attempt(() => inst?.flush?.());
      await attempt(() => inst?.close?.());
    }
    this.booted = false;
    this.stopped = true;
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) throw new AggregateError(errors, `Kernel stop: ${errors.length} kits or drivers failed to stop.`);
  }

  /** `Kernel.checkReadiness`. */
  async checkReadiness(options: { readonly timeoutMs?: number } = {}): Promise<KernelReadiness> {
    const timeoutMs = Math.max(1, options.timeoutMs ?? DEFAULT_READINESS_TIMEOUT_MS);
    const checks = [...this.parts.options.drivers].map(async ([port, entry]): Promise<DriverReadiness> => {
      const driverId = entry.manifest.id;
      const check = (entry.instance as DriverInstance | null | undefined)?.checkReady;
      if (typeof check !== 'function') return { port, driverId, ready: true };
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          Promise.resolve().then(() => check.call(entry.instance)),
          new Promise<never>((_, reject) => {
            timer = setTimeout(
              () => reject(Object.assign(new Error(`No answer within ${timeoutMs} ms.`), { code: 'READINESS_TIMEOUT' })),
              timeoutMs
            );
          }),
        ]);
        return { port, driverId, ready: true };
      } catch (err) {
        const code = (err as { code?: unknown } | null)?.code;
        return {
          port,
          driverId,
          ready: false,
          code: typeof code === 'string' && code.length > 0 ? code : 'NOT_READY',
          message: err instanceof Error ? err.message : String(err),
        };
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    });
    const drivers = (await Promise.all(checks)).sort((a, b) => byText(a.port, b.port));
    return { ready: this.booted && !this.stopping && drivers.every((d) => d.ready), drivers };
  }
}
