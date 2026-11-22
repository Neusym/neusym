import { dirname, resolve } from 'node:path';
import { INTAKE_PORT, type IntakePort } from '@nsym/contract-intake';
import { selectSpans, type SpanQuery, type TelemetryEngine } from '@nsym/contract-telemetry';
import { TOOLS_PORT, type ToolDefinition, type ToolsPort } from '@nsym/contract-tools';
import { PLATFORM_LEVEL_POLICY, PLATFORM_LEVEL_RULES } from '@nsym/contract-levels';
import { bootKernel, type DeliveryIssue, type Kernel } from '@nsym/kernel';
import {
  loadConnectorDefinition,
  loadEnginesFromProfile,
  loadKitDefinition,
  loadPackManifest,
  loadProfileBySpec,
  loadWorkspaceConfig,
} from '@nsym/loader';
import {
  compareWorkspaceLevel,
  validateConfig,
  validateConfigSchemaDefaults,
  type BusDeliveryFailure,
  type BusDeliveryReport,
  type CaptureLevel,
  type Clock,
  type IdGenerator,
  type RuntimeContext,
  type SpanRecord,
  type SpanSink,
  type WorkspaceLevel,
} from '@nsym/sdk';

/** Wall-clock time for a real process (the deterministic layers never read it themselves). */
export const systemClock: Clock = {
  nowMs: () => Date.now(),
  nowIso: () => new Date().toISOString(),
};

/** Time-ordered, process-unique ids: a run started later sorts later. */
export function createProcessIds(): IdGenerator {
  let counter = 0;
  const nonce = crypto.randomUUID().replace(/-/g, '').slice(0, 8);
  return {
    next(prefix = 'id') {
      counter++;
      return `${prefix}_${Date.now().toString(36)}${nonce}${counter.toString(36).padStart(3, '0')}`;
    },
  };
}

export interface OpenWorkspaceOptions {
  /** Extra directory to resolve packages from (the repository root when run from a checkout). */
  fallbackRoot?: string;
  tenantId?: string;
  /** Non-serializable engine injections, merged per engine port (for example a scripted model's `turns`). */
  runtimeOverrides?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  /** Where `env:*` and the env vault read secrets (default `process.env`). */
  env?: Readonly<Record<string, string | undefined>>;
  clock?: Clock;
  ids?: IdGenerator;
  /**
   * What the work of this invocation may capture (`--capture`). It can only lower what the
   * workspace's `observe` settings allow, never raise it.
   */
  capture?: CaptureLevel;
}

export interface WorkspaceSession {
  readonly kernel: Kernel;
  readonly level: WorkspaceLevel;
  readonly tenantId: string;
  /** Every span recorded while the session was open (also sent on to the bound telemetry engine). */
  readonly spans: readonly SpanRecord[];
  /**
   * A context for one operation, with its own trace id, in `sessionId`'s session when one is given
   * (and sessions are on), capturing at most the invocation's `capture`.
   */
  newContext(options?: { sessionId?: string }): RuntimeContext;
  /** A new session id, or none when the workspace turns sessions off. */
  newSessionId(): string | undefined;
  /**
   * Recorded spans of this tenant, also those of earlier invocations when the bound telemetry engine
   * can read (`read` capability); otherwise only the spans recorded while this session was open.
   */
  readSpans(query: Omit<SpanQuery, 'tenantId'>): Promise<readonly SpanRecord[]>;
  /** Stable per-session producer token registered once for `cli` on `intake@1`, if loaded. */
  readonly cliProducerToken?: string;
  /** Drains and returns any dead-lettered failures collected by automatic background delivery. */
  takeDeliveryFailures?(): readonly BusDeliveryFailure[];
  /**
   * Events are delivered automatically after every commit. This waits for those deliveries, delivers
   * anything still pending for the tenant, and reports what failed since the last call: failures the
   * final delivery still hit, and events set aside (dead-lettered) along the way.
   */
  flushEvents(): Promise<BusDeliveryReport>;
  port<T>(name: string): T | undefined;
  close(): Promise<void>;
}

/**
 * Boots a workspace directory the way a host does: kits and engines by package name (never by
 * folder), connectors of its packs registered as tools, and a span sink that keeps the session's
 * spans for display while forwarding them to the bound telemetry engine.
 */
export async function openWorkspace(workspaceDir: string, options: OpenWorkspaceOptions = {}): Promise<WorkspaceSession> {
  const wsDir = resolve(workspaceDir);
  const fallbackDirs = options.fallbackRoot ? [resolve(options.fallbackRoot)] : [];
  const ws = loadWorkspaceConfig(wsDir);
  const profile = loadProfileBySpec(ws.profile, wsDir, fallbackDirs);
  const kits = await Promise.all(ws.kits.map((spec) => loadKitDefinition(spec, wsDir, fallbackDirs)));
  const clock = options.clock ?? systemClock;
  const ids = options.ids ?? createProcessIds();
  const env = options.env ?? process.env;

  const loaded = await loadEnginesFromProfile({
    profile,
    level: ws.level,
    levelPolicy: PLATFORM_LEVEL_POLICY,
    kits: kits.map((k) => k.manifest),
    fromDir: wsDir,
    fallbackDirs,
    ...(ws.bindingOverrides ? { bindingOverrides: ws.bindingOverrides } : {}),
    ...(ws.observe ? { observe: ws.observe } : {}),
    clock,
    ids,
    bootstrapSecrets: env,
    runtimeOverrides: {
      ...options.runtimeOverrides,
      vault: { env, ...options.runtimeOverrides?.vault },
    },
  });

  const spans: SpanRecord[] = [];
  const telemetry = loaded.engines.get('telemetry')?.instance as (Partial<SpanSink> & Partial<Pick<TelemetryEngine, 'readSpans'>>) | undefined;
  const spanSink: SpanSink = {
    recordSpan(span) {
      spans.push(span);
      return typeof telemetry?.recordSpan === 'function' ? telemetry.recordSpan(span) : undefined;
    },
  };

  // Listeners run as events are committed, not only when a command remembers to drain.
  const deliveryIssues: DeliveryIssue[] = [];
  let kernel: Kernel;
  try {
    kernel = await bootKernel({
      level: ws.level,
      profile,
      kits,
      engines: loaded.engines,
      engineOrder: loaded.orderedPorts,
      clock,
      ids,
      ...(ws.grants ? { grants: ws.grants } : {}),
      ...(ws.kitConfigs ? { kitConfigs: ws.kitConfigs } : {}),
      levelRules: PLATFORM_LEVEL_RULES,
      spanSink,
      eventDelivery: 'auto',
      onDeliveryIssue: (issue) => deliveryIssues.push(issue),
      ...(ws.observe ? { observe: ws.observe } : {}),
    });
  } catch (err) {
    await loaded.stop().catch(() => undefined);
    throw err;
  }

  let cliProducerToken: string | undefined;
  try {
    const intake = kernel.getPort<IntakePort>(INTAKE_PORT);
    if (intake) {
      cliProducerToken = `cli-${ids.next('token')}`;
      intake.registerTrustedProducer('cli', cliProducerToken);
    }
    const tools = kernel.getPort<ToolsPort>(TOOLS_PORT);
    for (const packRel of ws.packs ?? []) {
      const packPath = resolve(wsDir, packRel);
      const pack = loadPackManifest(packPath);
      if (pack.minLevel && compareWorkspaceLevel(kernel.plan.level, pack.minLevel) < 0) {
        throw new Error(
          `Pack "${pack.id}" requires minimum level "${pack.minLevel}", but workspace level is "${kernel.plan.level}".`
        );
      }
      for (const reqPort of pack.needsPorts ?? []) {
        if (!kernel.plan.portProviders.has(reqPort)) {
          throw new Error(
            `Pack "${pack.id}" requires port "${reqPort}", which has no provider in this workspace.`
          );
        }
      }
      for (const spec of Object.values(pack.connectors ?? {})) {
        const connector = await loadConnectorDefinition<ToolDefinition>(spec, dirname(packPath), fallbackDirs);
        const defaultErrors = validateConfigSchemaDefaults(
          connector.manifest.configSchema,
          `${connector.manifest.id}.configSchema`
        );
        if (defaultErrors.length > 0) {
          throw new Error(
            `Invalid connector configSchema for "${connector.manifest.id}": ${defaultErrors.join('; ')}`
          );
        }
        const cfgRes = validateConfig(connector.manifest.configSchema, {}, `${connector.manifest.id}.config`);
        if (!cfgRes.ok) {
          throw new Error(
            `Invalid config for connector "${connector.manifest.id}": ${cfgRes.errors.join('; ')}`
          );
        }
        for (const tool of await connector.create(cfgRes.value)) tools?.registerTool(tool);
      }
    }
  } catch (err) {
    await kernel.stop();
    throw err;
  }

  const tenantId = options.tenantId ?? 'default';
  const takeDeliveryFailures = (): readonly BusDeliveryFailure[] => {
    const earlier = deliveryIssues.splice(0);
    const broken = earlier.find((issue) => issue.error !== undefined);
    if (broken) {
      throw new Error(
        `Event delivery failed: ${broken.error instanceof Error ? broken.error.message : String(broken.error)}`
      );
    }
    return earlier.flatMap((issue) => issue.report?.failures ?? []).filter((f) => f.deadLettered);
  };
  return {
    kernel,
    level: ws.level,
    tenantId,
    spans,
    ...(cliProducerToken !== undefined ? { cliProducerToken } : {}),
    newContext: (opts = {}) =>
      kernel.createContext({
        tenantId,
        actorId: 'cli',
        ...(opts.sessionId !== undefined ? { sessionId: opts.sessionId } : {}),
        ...(options.capture !== undefined ? { capture: options.capture } : {}),
      }),
    newSessionId: () => (kernel.observe.sessions ? ids.next('ses') : undefined),
    async readSpans(query) {
      const full: SpanQuery = { ...query, tenantId };
      if (typeof telemetry?.readSpans === 'function') return telemetry.readSpans(full);
      return selectSpans(spans, full);
    },
    takeDeliveryFailures,
    async flushEvents() {
      await kernel.settleEvents();
      const final = await kernel.drainEvents(tenantId);
      // A failure an earlier delivery still retries shows up in the final one; a dead letter does not.
      const setAside = takeDeliveryFailures();
      const failures = [...setAside, ...(final.failures ?? [])];
      return { ...final, failed: failures.length, failures };
    },
    port: <T>(name: string) => kernel.getPort<T>(name),
    close: () => kernel.stop(),
  };
}
