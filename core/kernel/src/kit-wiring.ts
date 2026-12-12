import type {
  BusSlot,
  Clock,
  CompositionPlan,
  ContextItem,
  DeploymentInfo,
  IdGenerator,
  InterceptNext,
  IssueContextInput,
  KitDefinition,
  KitInstance,
  RunGuardsOptions,
  RuntimeContext,
  RuntimeHandles,
  StoreSlot,
  WorkspaceLevel,
} from '@neusym/sdk';
import type { ContextIssuer } from './context-binding.js';
import { runInDelivery } from './delivery-depth.js';
import type { ExtensionExecutor } from './executor.js';
import { currentPortCaller, type PortRegistry } from './facades.js';
import { createEventChains } from './event-chains.js';
import { CODE_KIT_CIRCUIT_OPEN, type KitResilienceController } from './resilience.js';
import { createKitDataScope, createSystemStoreView, createTenantStoreView } from './tenant-store.js';
import type { Tracer } from './tracer.js';

/** Kernel slots are reached through `handles.storeFor` and declarative `events`, never as raw ports. */
const KERNEL_SLOT_PORTS: ReadonlySet<string> = new Set(['store@1', 'bus@1']);

/** What the kernel wires each kit with. */
export interface KitWiring {
  /** The kernel's boot options: the clock and ids kits are handed. */
  readonly options: { readonly clock: Clock; readonly ids: IdGenerator };
  readonly plan: CompositionPlan;
  readonly level: WorkspaceLevel;
  readonly deployment: DeploymentInfo;
  /** The store view every commit goes through. */
  readonly store: StoreSlot;
  readonly bus: BusSlot;
  readonly ports: PortRegistry;
  readonly contexts: ContextIssuer;
  readonly executor: ExtensionExecutor;
  readonly resilience: KitResilienceController;
  readonly tracer: Tracer;
}

/** The least-privilege handles the kit `def` describes is created with. */
export function createKitHandles(def: KitDefinition, w: KitWiring): RuntimeHandles {
  const grantedSystemStore = w.plan.systemStoreGrants.has(def.manifest.id);
  const allowedRuns = new Set(def.manifest.runs);
  const assertCanRun = (point: string): void => {
    if (!allowedRuns.has(point)) {
      throw new Error(
        `Kit "${def.manifest.id}" attempted to run extension point "${point}" without declaring it in its "runs".`
      );
    }
  };

  const declaredPorts = new Set([
    ...def.manifest.requires,
    ...def.manifest.optional,
    ...def.manifest.provides,
  ]);
  const assertPortAccess = (port: string): void => {
    if (KERNEL_SLOT_PORTS.has(port)) {
      throw new Error(
        `Kit "${def.manifest.id}" asked for kernel slot "${port}". Kits use handles.storeFor(ctx) and declarative events instead.`
      );
    }
    if (!declaredPorts.has(port)) {
      throw new Error(
        `Kit "${def.manifest.id}" asked for port "${port}" without declaring it in its "requires" or "optional".`
      );
    }
  };

  const dataScope = createKitDataScope(def.manifest);
  const kitId = def.manifest.id;

  const handles: RuntimeHandles = {
    // Events committed through this view carry the context's run, task, span and mode, and the
    // actor, cause and depth the kernel issued the context with.
    storeFor: (ctx) => {
      const checked = w.contexts.checkedContext(ctx, kitId);
      return createTenantStoreView(w.store, checked.tenantId, dataScope, w.contexts.eventRunContextFor(checked));
    },
    systemStore: grantedSystemStore ? createSystemStoreView(w.store, dataScope) : undefined,
    // Only for a kit the workspace granted it: the host's own power to issue contexts.
    ...(w.plan.contextIssuerGrants?.has(def.manifest.id)
      ? { issueContext: (input: IssueContextInput) => w.contexts.createContext(input) }
      : {}),
    clock: w.options.clock,
    deployment: w.deployment,
    ids: w.options.ids,
    // Driver ports reach kits as method-only facades: a driver's fields (its raw store, its
    // options) are the host's, and a kit holding one could write any tenant's data unchecked.
    getPort: <T = unknown>(port: string): T | undefined => {
      assertPortAccess(port);
      return w.ports.kitPort<T>(port, kitId);
    },
    requirePort: <T = unknown>(port: string): T => {
      assertPortAccess(port);
      w.ports.require(port);
      return w.ports.kitPort<T>(port, kitId) as T;
    },
    // Set by the facade the calling kit got for this kit's port, never by the caller.
    callerKitId: () => currentPortCaller(kitId),
    // Anchors are the kernel's, per tenant and kit; their budget bounds how often a chain restarts.
    eventChains: createEventChains({ store: w.store, contexts: w.contexts, ids: w.options.ids }, kitId),
    // Every runner checks the context: guards read and commit for `ctx.tenantId`, so a forged
    // context would let a kit run them against another tenant's data.
    runGuards: async <TInput>(point: string, ctx: RuntimeContext, input: TInput, options?: RunGuardsOptions) => {
      assertCanRun(point);
      return w.executor.runGuards(point, w.contexts.checkedContext(ctx, kitId), input, options);
    },
    runIntercepts: async <TInput, TOutput>(
      point: string,
      ctx: RuntimeContext,
      input: TInput,
      target: InterceptNext<TInput, TOutput>
    ) => {
      assertCanRun(point);
      return w.executor.runIntercepts(point, w.contexts.checkedContext(ctx, kitId), input, target);
    },
    runContextPipeline: async <TInput>(
      point: string,
      ctx: RuntimeContext,
      input: TInput,
      initialItems?: readonly ContextItem[]
    ) => {
      assertCanRun(point);
      return w.executor.runContextPipeline(point, w.contexts.checkedContext(ctx, kitId), input, initialItems);
    },
    runContextFilters: async <TInput>(
      point: string,
      ctx: RuntimeContext,
      input: TInput,
      items: readonly ContextItem[]
    ) => {
      assertCanRun(point);
      return w.executor.runContextFilters(point, w.contexts.checkedContext(ctx, kitId), input, items);
    },
    withSpan: async (ctx, name, fn, attributes) =>
      w.tracer.run(w.contexts.checkedContext(ctx, kitId), name, kitId, attributes, fn),
  };
  return handles;
}

/**
 * Registers what a created kit returned: its provided ports (checked against its manifest), its
 * extension stages, and its event listeners as a bus subscription.
 */
export function registerKit(def: KitDefinition, instance: KitInstance, w: KitWiring): void {
  const kitId = def.manifest.id;

  // Synthesize legacy port facades from declared `contractAdapters` before checking `provides`
  const resolvedPorts: Record<string, unknown> = { ...(instance.ports ?? {}) };
  for (const adapter of def.contractAdapters ?? []) {
    if (!(adapter.legacyPort in resolvedPorts) && adapter.targetPort in resolvedPorts) {
      resolvedPorts[adapter.legacyPort] = adapter.adapt(resolvedPorts[adapter.targetPort]);
    }
  }

  // Register provided ports and reject undeclared returned ports (Rule 2)
  const declaredProvides = new Set(def.manifest.provides);
  for (const port of def.manifest.provides) {
    if (!(port in resolvedPorts)) {
      throw new Error(
        `Kit "${def.manifest.id}" declared provides "${port}" but did not return it in instance.ports.`
      );
    }
    w.ports.provide(port, resolvedPorts[port], kitId);
  }
  for (const returnedPort of Object.keys(resolvedPorts)) {
    if (!declaredProvides.has(returnedPort)) {
      throw new Error(
        `Kit "${def.manifest.id}" returned undeclared port "${returnedPort}" not listed in manifest.provides.`
      );
    }
  }

  // Register extension stages (also rejects undeclared stages)
  w.executor.registerKit(def.manifest, instance);

  // Validate and register event subscriptions on bus (Rule 2)
  const declaredListens = new Set(def.manifest.events.listens);
  const listeners = instance.events ?? {};
  for (const evType of Object.keys(listeners)) {
    if (!declaredListens.has(evType)) {
      throw new Error(
        `Kit "${def.manifest.id}" returned handler for undeclared event "${evType}" not listed in manifest.events.listens.`
      );
    }
  }
  if (def.manifest.events.listens.length > 0) {
    const delivery = def.manifest.events.delivery;
    w.bus.subscribe({
      consumerId: `kit:${def.manifest.id}`,
      eventTypes: def.manifest.events.listens,
      ...(delivery?.startAt !== undefined ? { startAt: delivery.startAt } : {}),
      ...(delivery?.onFailure !== undefined ? { onFailure: delivery.onFailure } : {}),
      ...(delivery?.maxAttempts !== undefined ? { maxAttempts: delivery.maxAttempts } : {}),
      handler: async (ev) => {
        // §7 #10: bus drivers deliver the stored event only; the kernel alone issues the
        // handler's context, bound to the event's tenant and actor and continuing the event's
        // run, task, span, mode, session and capture. What it commits names this event as its
        // cause and sits one hop deeper.
        const ctx = w.contexts.issueContext({
          tenantId: ev.tenantId,
          traceId: ev.traceId,
          runId: ev.runId,
          taskId: ev.taskId,
          spanId: ev.spanId,
          actorId: ev.actorId,
          causationId: ev.id,
          eventDepth: (ev.depth ?? 0) + 1,
          mode: ev.mode ?? 'live',
          sessionId: ev.sessionId,
          capture: ev.capture,
          level: w.level,
          nowMs: w.contexts.contextNowMs,
          nowIso: w.contexts.contextNowIso,
          nextId: w.contexts.contextNextId,
          sleep: w.contexts.contextSleep,
        });
        const specific = Object.hasOwn(listeners, ev.type) ? listeners[ev.type] : undefined;
        const wildcard = Object.hasOwn(listeners, '*') ? listeners['*'] : undefined;
        // One span per delivery, under the span that committed the event (detail `stages` only).
        await runInDelivery((ev.depth ?? 0) + 1, () => w.tracer.run(
          ctx,
          `event ${ev.type}`,
          kitId,
          { kind: 'delivery', eventId: ev.id, seq: ev.seq },
          async (span) => {
            if (delivery?.onFailure === 'dead-letter') {
              if (!w.resilience.canExecuteBypassable(kitId)) {
                throw Object.assign(new Error(`Circuit open for dead-letter listener "${kitId}".`), {
                  code: CODE_KIT_CIRCUIT_OPEN,
                });
              }
              try {
                await w.resilience.runWithTimeout(kitId, `${kitId}:event:${ev.type}`, async () => {
                  if (specific) await specific(ev, span.ctx);
                  if (wildcard) await wildcard(ev, span.ctx);
                });
                w.resilience.recordSuccess(kitId);
                return;
              } catch (err) {
                w.resilience.recordFailure(kitId);
                throw err;
              }
            }
            if (specific) await specific(ev, span.ctx);
            if (wildcard) await wildcard(ev, span.ctx);
          },
          { stage: true }
        ));
      },
    });
  }
}
