import { EVENT_MODEL_CALLED, EXECUTOR_EVENTS, type ModelCalledPayload } from '@neusym/contract-executor';
import { REDACTOR_CONTRACT, REDACTOR_PORT, type RedactorPort } from '@neusym/contract-redactor';
import { TELEMETRY_CONTRACT, TELEMETRY_PORT, type TelemetryKitPort } from '@neusym/contract-telemetry';
import {
  captureAllows,
  captureOf,
  EVENT_WILDCARD,
  type KitDefinition,
  type KitManifest,
  type RuntimeContext,
  type StoredEvent,
} from '@neusym/sdk';
import kitJson from '../kit.json' with { type: 'json' };

export const OBSERVABILITY_KIT: KitManifest = kitJson as KitManifest;

/** At most this many events are remembered as exported while their cost export is retried. */
const MAX_PENDING_COSTS = 1_000;

export const observabilityKit: KitDefinition = {
  manifest: OBSERVABILITY_KIT,
  contracts: {
    ports: [TELEMETRY_CONTRACT, REDACTOR_CONTRACT],
    events: EXECUTOR_EVENTS,
  },
  create(handles, config) {
    // review #2: context-first; the kernel refuses a record for any tenant but the delivery's.
    const telemetry = handles.requirePort<TelemetryKitPort>(TELEMETRY_PORT);
    const forwardEvents = config.forwardEvents as boolean;
    const eventPayloads = config.eventPayloads as boolean;
    const recordCost = config.recordCost as boolean;
    /**
     * Model-call events already exported whose cost export failed. A failed delivery is retried as a
     * whole, so the retry skips the event it already exported and records only the cost.
     */
    const exportedAwaitingCost = new Set<string>();

    const exportEvent = async (ev: StoredEvent, ctx: RuntimeContext): Promise<void> => {
      if (!forwardEvents || !captureAllows(captureOf(ctx), 'metadata')) return;
      const withPayload = eventPayloads && captureAllows(captureOf(ctx), 'content');
      const rawAttrs: Record<string, unknown> = {
        source: ev.source,
        eventId: ev.id,
        ...(withPayload ? { payload: ev.payload } : {}),
      };
      const secrets = handles.getPort<RedactorPort>(REDACTOR_PORT);
      // A process that has leased nothing yet knows no secret values: warm the tenant first, or the
      // payloads exported right after a restart (or on a delivery-only worker) leave unredacted.
      if (withPayload && secrets) await secrets.warmTenant?.(ctx);
      const scrubbedAttrs = withPayload && secrets ? secrets.redactValue(ctx, rawAttrs) : rawAttrs;

      await telemetry.recordEvent(ctx, {
        traceId: ev.traceId,
        tenantId: ev.tenantId,
        // The kernel stamps these on the envelope, so events join their run's span tree.
        ...(ev.runId !== undefined ? { runId: ev.runId } : {}),
        ...(ev.taskId !== undefined ? { taskId: ev.taskId } : {}),
        ...(ev.spanId !== undefined ? { spanId: ev.spanId } : {}),
        ...(ev.sessionId !== undefined ? { sessionId: ev.sessionId } : {}),
        name: ev.type,
        timestamp: ev.occurredAt,
        attributes: scrubbedAttrs,
      });
    };

    const exportCost = async (ev: StoredEvent, ctx: RuntimeContext): Promise<void> => {
      if (!recordCost || !captureAllows(captureOf(ctx), 'metadata')) return;
      const p = (ev.payload ?? {}) as Partial<ModelCalledPayload>;
      // A call that failed before the model answered used nothing; there is no cost to record.
      if (p.status === 'error' && !p.inputTokens && !p.outputTokens && !p.costUsd) return;
      await telemetry.recordCost(ctx, {
        traceId: ev.traceId,
        tenantId: ev.tenantId,
        taskId: p.taskId ?? ev.taskId,
        runId: p.runId ?? ev.runId,
        ...(ev.sessionId !== undefined ? { sessionId: ev.sessionId } : {}),
        modelId: p.modelId ?? 'unknown',
        inputTokens: p.inputTokens ?? 0,
        outputTokens: p.outputTokens ?? 0,
        costUsd: p.costUsd ?? 0,
        timestamp: ev.occurredAt,
      });
    };

    return {
      events: {
        // The delivery context carries the capture of the work that committed the event: nothing is
        // exported for `none`, and payloads (which may hold content) only for `content`.
        //
        [EVENT_WILDCARD]: async (ev, ctx) => {
          // A model call is exported by its own listener below, event and cost in order.
          if (ev.type !== EVENT_MODEL_CALLED) await exportEvent(ev, ctx);
        },
        // A model call's event, then its cost. The cost is the last step, so a delivery retried
        // because the event export failed never records the cost twice (the cost used to run first
        // and was recorded again on every retry).
        [EVENT_MODEL_CALLED]: async (ev, ctx) => {
          const key = `${ev.tenantId}\u0000${ev.id}`;
          if (!exportedAwaitingCost.has(key)) await exportEvent(ev, ctx);
          try {
            await exportCost(ev, ctx);
            exportedAwaitingCost.delete(key);
          } catch (err) {
            if (!exportedAwaitingCost.has(key)) {
              if (exportedAwaitingCost.size >= MAX_PENDING_COSTS) {
                exportedAwaitingCost.delete(exportedAwaitingCost.values().next().value!);
              }
              exportedAwaitingCost.add(key);
            }
            throw err;
          }
        },
      },
    };
  },
};

export function createObservabilityKit(): KitDefinition {
  return observabilityKit;
}

export default observabilityKit;
