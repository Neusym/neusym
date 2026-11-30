import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { EVENT_MODEL_CALLED } from '@neusym/contract-executor';
import { SECRETS_PORT, type SecretsPort } from '@neusym/contract-secrets';
import {
  TELEMETRY_CONTRACT,
  TELEMETRY_PORT,
  type SpanQuery,
  type TelemetryKitPort,
  type TelemetrySpan,
} from '@neusym/contract-telemetry';
import inprocBusEngine from '@neusym/engine-bus-inproc';
import memoryStoreEngine from '@neusym/engine-store-memory';
import memoryTelemetryEngine, { type MemoryTelemetry } from '@neusym/engine-telemetry-memory';
import {
  DEFAULT_MAX_DELIVERY_ATTEMPTS,
  EMPTY_CONFIG_SCHEMA,
  type EngineDefinition,
  type KitDefinition,
  type RuntimeHandles,
} from '@neusym/sdk';
import { bootKitInIsolation } from '@neusym/testkit';
import observabilityKit from '../src/index.js';

function engines(): Map<string, EngineDefinition> {
  return new Map<string, EngineDefinition>([
    ['store', memoryStoreEngine],
    ['bus', inprocBusEngine],
    ['telemetry', memoryTelemetryEngine],
  ]);
}

describe('@neusym/kit-observability (standalone)', () => {
  it("review #2: a kit records and reads only its own tenant's telemetry", async () => {
    let probe!: RuntimeHandles;
    const probeKit: KitDefinition = {
      manifest: {
        id: 'telemetry-probe',
        version: '0.1.0',
        needs: { minLevel: 'review' },
        provides: [],
        requires: [TELEMETRY_PORT],
        optional: [],
        owns: [],
        collections: [],
        runs: [],
        contributes: [],
        events: { publishes: [], listens: [] },
        configSchema: EMPTY_CONFIG_SCHEMA,
      },
      contracts: { ports: [TELEMETRY_CONTRACT] },
      create(handles) {
        probe = handles;
        return {};
      },
    };
    const h = await bootKitInIsolation(observabilityKit, { engineDefinitions: engines(), extraKits: [probeKit] });
    try {
      const raw = h.kernel.requirePort<MemoryTelemetry>(TELEMETRY_PORT);
      const telemetry = probe.requirePort<TelemetryKitPort>(TELEMETRY_PORT);
      const t1 = h.kernel.createContext({ tenantId: 't1' });
      const span = (tenantId: string, spanId: string): TelemetrySpan => ({
        spanId,
        traceId: 'tr-1',
        tenantId,
        name: 'work',
        startedAt: '2026-01-01T00:00:00.000Z',
        endedAt: '2026-01-01T00:00:00.100Z',
        durationMs: 100,
        status: 'ok',
      });
      const mismatch = (err: unknown) => (err as { code?: unknown }).code === 'CONTEXT_TENANT_MISMATCH';
      raw.recordSpan(span('t2', 'theirs'));
      await telemetry.recordSpan(t1, span('t1', 'mine'));

      // Nothing can be recorded for another tenant, or read from one.
      assert.throws(() => telemetry.recordSpan(t1, span('t2', 'forged')), mismatch);
      assert.throws(
        () => telemetry.recordEvent(t1, { traceId: 'tr-1', tenantId: 't2', name: 'forged', timestamp: '2026-01-01T00:00:00.000Z' }),
        mismatch
      );
      assert.throws(
        () =>
          telemetry.recordCost(t1, {
            traceId: 'tr-1',
            tenantId: 't2',
            modelId: 'm',
            inputTokens: 1,
            outputTokens: 1,
            costUsd: 1,
            timestamp: '2026-01-01T00:00:00.000Z',
          }),
        mismatch
      );
      assert.throws(() => telemetry.readSpans!(t1, { tenantId: 't2' }), mismatch);
      // A context changed to another tenant is refused too.
      assert.throws(() => telemetry.readSpans!({ ...t1, tenantId: 't2' }, { tenantId: 't2' }), mismatch);
      assert.deepEqual([raw.getEvents(), raw.getCosts()], [[], []]);
      assert.deepEqual(raw.getSpans().map((s) => s.spanId), ['theirs', 'mine']);

      // A query naming no tenant reads the context's.
      assert.deepEqual((await telemetry.readSpans!(t1, { traceId: 'tr-1' } as SpanQuery)).map((s) => s.spanId), ['mine']);
      assert.deepEqual((await telemetry.readSpans!(t1, { tenantId: 't1' })).map((s) => s.spanId), ['mine']);
    } finally {
      await h.stop();
    }
  });

  it('records wildcard events and model.called cost metrics, scrubbing secrets when secrets@1 is bound', async () => {
    const SECRET = 'sk-obs-secret-42';
    const fakeSecrets: SecretsPort = {
      async registerRef() {},
      async leaseForTarget() {
        throw new Error('unused');
      },
      redactText: (_ctx, s) => s.split(SECRET).join('[REDACTED]'),
      redactValue: <T>(_ctx: unknown, v: T) => JSON.parse(JSON.stringify(v).split(SECRET).join('[REDACTED]')) as T,
      containsSecret: (_ctx, s) => s.includes(SECRET),
    };

    const h = await bootKitInIsolation(observabilityKit, {
      engineDefinitions: engines(),
      stubPorts: { [SECRETS_PORT]: fakeSecrets },
    });
    const telemetry = h.kernel.requirePort<MemoryTelemetry>(TELEMETRY_PORT);

    await h.store.commit({
      tenantId: 't1',
      events: [
        {
          type: EVENT_MODEL_CALLED,
          source: 'harness',
          traceId: 'tr-1',
          payload: {
            taskId: 'task-1',
            runId: 'run-1',
            modelId: 'scripted-v1',
            inputTokens: 120,
            outputTokens: 30,
            costUsd: 0.002,
            note: `secret=${SECRET}`,
          },
        },
      ],
    });

    const report = await h.kernel.drainEvents('t1');
    assert.equal(report.failed, 0);
    assert.equal(telemetry.getEvents().length, 1);
    assert.ok(!JSON.stringify(telemetry.getEvents()).includes(SECRET));
    assert.equal(telemetry.getCosts().length, 1);
    assert.equal(telemetry.totalCostUsd('t1'), 0.002);
    await h.stop();
  });

  it('sets aside an event the telemetry engine keeps refusing, and keeps exporting the ones after it', async () => {
    // Telemetry is best-effort: the kit's consumer dead-letters instead of holding every later event.
    const flaky: EngineDefinition = {
      manifest: memoryTelemetryEngine.manifest,
      contract: memoryTelemetryEngine.contract,
      async create(env, config) {
        const inner = (await memoryTelemetryEngine.create(env, config)) as MemoryTelemetry;
        return new Proxy(inner, {
          get(target, prop) {
            if (prop === 'recordEvent') {
              return (event: { traceId: string }) => {
                if (event.traceId === 'tr-bad') throw new Error('exporter rejected the event');
                return target.recordEvent(event as Parameters<MemoryTelemetry['recordEvent']>[0]);
              };
            }
            const value: unknown = Reflect.get(target, prop, target);
            return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
          },
        });
      },
    };
    const h = await bootKitInIsolation(observabilityKit, {
      engineDefinitions: new Map<string, EngineDefinition>([...engines(), ['telemetry', flaky]]),
    });
    const telemetry = h.kernel.requirePort<MemoryTelemetry>(TELEMETRY_PORT);
    const called = (traceId: string) => ({
      type: EVENT_MODEL_CALLED,
      source: 'harness',
      traceId,
      payload: { modelId: 'm', inputTokens: 1, outputTokens: 1, costUsd: 0 },
    });
    await h.store.commit({ tenantId: 't1', events: [called('tr-bad'), called('tr-good')] });

    let reports = 0;
    while ((await h.kernel.listDeliveryFailures('t1', { status: 'dead_lettered' })).length === 0) {
      assert.ok(++reports <= DEFAULT_MAX_DELIVERY_ATTEMPTS, 'the failing event is set aside after its attempts');
      await h.kernel.drainEvents('t1');
    }
    const [deadLettered] = await h.kernel.listDeliveryFailures('t1', { status: 'dead_lettered' });
    assert.equal(deadLettered?.consumerId, 'kit:observability');
    assert.deepEqual(
      telemetry.getEvents().map((e) => e.traceId),
      ['tr-good']
    );
    await h.stop();
  });

  it('records a model call cost once, however often the event export fails and is retried', async () => {
    let eventFailures = 2;
    let costFailures = 1;
    const flaky: EngineDefinition = {
      manifest: memoryTelemetryEngine.manifest,
      contract: memoryTelemetryEngine.contract,
      async create(env, config) {
        const inner = (await memoryTelemetryEngine.create(env, config)) as MemoryTelemetry;
        return new Proxy(inner, {
          get(target, prop) {
            if (prop === 'recordEvent') {
              return (event: Parameters<MemoryTelemetry['recordEvent']>[0]) => {
                if (event.traceId === 'tr-event' && eventFailures-- > 0) throw new Error('exporter busy');
                return target.recordEvent(event);
              };
            }
            if (prop === 'recordCost') {
              return (cost: Parameters<MemoryTelemetry['recordCost']>[0]) => {
                if (cost.traceId === 'tr-cost' && costFailures-- > 0) throw new Error('exporter busy');
                return target.recordCost(cost);
              };
            }
            const value: unknown = Reflect.get(target, prop, target);
            return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
          },
        });
      },
    };
    const h = await bootKitInIsolation(observabilityKit, {
      engineDefinitions: new Map<string, EngineDefinition>([...engines(), ['telemetry', flaky]]),
    });
    const telemetry = h.kernel.requirePort<MemoryTelemetry>(TELEMETRY_PORT);
    const called = (traceId: string, costUsd: number) => ({
      type: EVENT_MODEL_CALLED,
      source: 'harness',
      traceId,
      payload: { modelId: 'm', inputTokens: 10, outputTokens: 5, costUsd },
    });
    await h.store.commit({ tenantId: 't1', events: [called('tr-event', 0.5), called('tr-cost', 0.25)] });
    for (let i = 0; i < 6 && (telemetry.getEvents().length < 2 || telemetry.getCosts().length < 2); i++) {
      await h.kernel.drainEvents('t1');
    }
    // Every retry of a failed delivery runs the listener again: the cost is still recorded once,
    // and an event already exported is not exported again when only its cost failed.
    assert.deepEqual(telemetry.getCosts().map((c) => c.traceId).sort(), ['tr-cost', 'tr-event']);
    assert.equal(telemetry.totalCostUsd('t1'), 0.75);
    assert.deepEqual(telemetry.getEvents().map((e) => e.traceId).sort(), ['tr-cost', 'tr-event']);
    await h.stop();
  });

  it('warms a cold secrets cache before it redacts an exported payload (a freshly started process)', async () => {
    const SECRET = 'sk-cold-start-7';
    // Like secrets@1 right after a restart: it knows no secret value until the tenant is warmed.
    const known = new Set<string>();
    const warmed: string[] = [];
    const scrub = (s: string) => [...known].reduce((t, v) => t.split(v).join('[REDACTED]'), s);
    const coldSecrets: SecretsPort = {
      async registerRef() {},
      async leaseForTarget() {
        throw new Error('unused');
      },
      async warmTenant(ctx) {
        warmed.push(ctx.tenantId);
        known.add(SECRET);
      },
      redactText: (_ctx, s) => scrub(s),
      redactValue: <T>(_ctx: unknown, v: T) => JSON.parse(scrub(JSON.stringify(v))) as T,
      containsSecret: (_ctx, s) => [...known].some((v) => s.includes(v)),
    };
    const h = await bootKitInIsolation(observabilityKit, {
      engineDefinitions: engines(),
      stubPorts: { [SECRETS_PORT]: coldSecrets },
    });
    const telemetry = h.kernel.requirePort<MemoryTelemetry>(TELEMETRY_PORT);
    await h.store.commit({
      tenantId: 't1',
      events: [
        { type: 'x.happened', source: 'harness', traceId: 'tr-1', payload: { note: `token=${SECRET}` } },
        { type: EVENT_MODEL_CALLED, source: 'harness', traceId: 'tr-2', payload: { modelId: 'm', note: SECRET, costUsd: 0 } },
      ],
    });
    await h.kernel.drainEvents('t1');
    assert.equal(telemetry.getEvents().length, 2);
    assert.ok(!JSON.stringify(telemetry.getEvents()).includes(SECRET), 'the first export after a restart is redacted');
    assert.ok(warmed.includes('t1'));
    await h.stop();
  });

  it('works cleanly when optional secrets@1 is absent', async () => {
    const h = await bootKitInIsolation(observabilityKit, { engineDefinitions: engines() });
    const telemetry = h.kernel.requirePort<MemoryTelemetry>(TELEMETRY_PORT);
    await h.store.commit({
      tenantId: 't1',
      events: [{ type: EVENT_MODEL_CALLED, source: 'harness', traceId: 'tr-2', payload: { modelId: 'm', inputTokens: 1, outputTokens: 2, costUsd: 0 } }],
    });
    await h.kernel.drainEvents('t1');
    assert.equal(telemetry.getEvents().length, 1);
    assert.equal(telemetry.getCosts().length, 1);
    await h.stop();
  });

  it('exports by the capture each event carries: payloads only at content, ids and cost at metadata, nothing at none', async () => {
    const h = await bootKitInIsolation(observabilityKit, { engineDefinitions: engines() });
    const telemetry = h.kernel.requirePort<MemoryTelemetry>(TELEMETRY_PORT);
    const called = (traceId: string, capture?: 'metadata' | 'none') => ({
      type: EVENT_MODEL_CALLED,
      source: 'harness',
      traceId,
      ...(capture ? { capture } : {}),
      sessionId: `ses-${traceId}`,
      payload: { modelId: 'm', inputTokens: 1, outputTokens: 2, costUsd: 0.5, note: 'private words' },
    });
    await h.store.commit({ tenantId: 't1', events: [called('tr-c'), called('tr-m', 'metadata'), called('tr-n', 'none')] });
    await h.kernel.drainEvents('t1');

    const events = telemetry.getEvents();
    assert.deepEqual(events.map((e) => e.traceId), ['tr-c', 'tr-m']);
    assert.ok(JSON.stringify(events[0]).includes('private words'), 'content work exports its payload');
    assert.ok(!JSON.stringify(events[1]).includes('private words'), 'metadata work exports no payload');
    assert.deepEqual(events.map((e) => e.sessionId), ['ses-tr-c', 'ses-tr-m']);
    assert.deepEqual(telemetry.getCosts().map((c) => [c.traceId, c.sessionId]), [['tr-c', 'ses-tr-c'], ['tr-m', 'ses-tr-m']]);
    await h.stop();
  });

  it('can export without payloads, without events, or without cost', async () => {
    const h = await bootKitInIsolation(observabilityKit, {
      engineDefinitions: engines(),
      kitConfig: { eventPayloads: false, recordCost: false },
    });
    const telemetry = h.kernel.requirePort<MemoryTelemetry>(TELEMETRY_PORT);
    await h.store.commit({
      tenantId: 't1',
      events: [{ type: EVENT_MODEL_CALLED, source: 'harness', traceId: 'tr-1', payload: { modelId: 'm', inputTokens: 1, outputTokens: 2, costUsd: 0.5, note: 'private words' } }],
    });
    await h.kernel.drainEvents('t1');
    assert.equal(telemetry.getEvents().length, 1);
    assert.ok(!JSON.stringify(telemetry.getEvents()).includes('private words'));
    assert.equal(telemetry.getCosts().length, 0);
    await h.stop();

    const off = await bootKitInIsolation(observabilityKit, { engineDefinitions: engines(), kitConfig: { forwardEvents: false } });
    const quiet = off.kernel.requirePort<MemoryTelemetry>(TELEMETRY_PORT);
    await off.store.commit({ tenantId: 't1', events: [{ type: 'x.happened', source: 'harness', traceId: 'tr-1', payload: {} }] });
    await off.kernel.drainEvents('t1');
    assert.equal(quiet.getEvents().length, 0);
    await off.stop();
  });
});
