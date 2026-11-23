import { EVENT_MODEL_CALLED, EXECUTOR_EVENTS, type ModelCalledPayload } from '@nsym/contract-executor';
import { SECRETS_CONTRACT, SECRETS_PORT, type SecretsPort } from '@nsym/contract-secrets';
import { TELEMETRY_CONTRACT, TELEMETRY_PORT, type TelemetryKitPort } from '@nsym/contract-telemetry';
import { captureAllows, captureOf, EVENT_WILDCARD, type KitDefinition, type KitManifest } from '@nsym/sdk';
import kitJson from '../kit.json' with { type: 'json' };

export const OBSERVABILITY_KIT: KitManifest = kitJson as KitManifest;

export const observabilityKit: KitDefinition = {
  manifest: OBSERVABILITY_KIT,
  contracts: {
    ports: [TELEMETRY_CONTRACT, SECRETS_CONTRACT],
    events: EXECUTOR_EVENTS,
  },
  create(handles, config) {
    // review #2: context-first; the kernel refuses a record for any tenant but the delivery's.
    const telemetry = handles.requirePort<TelemetryKitPort>(TELEMETRY_PORT);
    const forwardEvents = config.forwardEvents as boolean;
    const eventPayloads = config.eventPayloads as boolean;
    const recordCost = config.recordCost as boolean;

    return {
      events: {
        // The delivery context carries the capture of the work that committed the event: nothing is
        // exported for `none`, and payloads (which may hold content) only for `content`.
        [EVENT_WILDCARD]: async (ev, ctx) => {
          if (!forwardEvents || !captureAllows(captureOf(ctx), 'metadata')) return;
          const withPayload = eventPayloads && captureAllows(captureOf(ctx), 'content');
          const rawAttrs: Record<string, unknown> = {
            source: ev.source,
            eventId: ev.id,
            ...(withPayload ? { payload: ev.payload } : {}),
          };
          const secrets = handles.getPort<SecretsPort>(SECRETS_PORT);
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
        },
        // For a model call the kernel runs this listener and the wildcard one: cost here, the event above.
        [EVENT_MODEL_CALLED]: async (ev, ctx) => {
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
        },
      },
    };
  },
};

export function createObservabilityKit(): KitDefinition {
  return observabilityKit;
}

export default observabilityKit;
