import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { bootKernel, type BoundEngineEntry } from '@neusym/kernel';
import type {
  ExtensionPointContract,
  KitDefinition,
  ProfileManifest,
} from '@neusym/sdk';
import inprocBusEngine from '@neusym/engine-bus-inproc';
import memoryStoreEngine from '@neusym/engine-store-memory';
import { FakeClock, SeqIdGenerator } from '../src/index.js';

const TEST_PROFILE: ProfileManifest = {
  id: 'test',
  version: '0.1.0',
  description: 'Circuit breaker test profile',
  bindings: {},
};

const TEST_POINTS: readonly ExtensionPointContract[] = [
  {
    point: 'test.context',
    description: 'Test context pipeline',
    requiresAuthority: false,
    phases: {
      collect: ['gather'],
      filter: ['redact'],
    },
  },
  {
    point: 'test.guard',
    description: 'Test guard point',
    requiresAuthority: false,
    phases: {
      guard: ['policy'],
    },
  },
];

describe('WP 5.3: Per-Kit Latency Budget & Circuit Breaker', () => {
  it('opens circuit for slow/failing optional collectors and recovers half-open, while guards ALWAYS fail closed on timeout and never bypass', async () => {
    const clock = new FakeClock();
    const ids = new SeqIdGenerator();
    const storeInst = await memoryStoreEngine.create(
      { clock, ids, secrets: {}, requireEngine: () => undefined as never, getEngine: () => undefined },
      {}
    );
    const busInst = await inprocBusEngine.create(
      {
        clock,
        ids,
        secrets: {},
        requireEngine: () => storeInst as never,
        getEngine: () => storeInst as never,
      },
      {}
    );

    let flakyCollectCalls = 0;
    let shouldHangCollector = true;
    let shouldHangGuard = true;

    const runnerKit: KitDefinition = {
      manifest: {
        id: 'host-runner',
        version: '0.1.0',
        needs: { minLevel: 'review' },
        provides: [],
        requires: [],
        optional: [],
        owns: [],
        collections: [],
        runs: ['test.context', 'test.guard'],
        contributes: [],
        events: { publishes: [], listens: [] },
        configSchema: { type: 'object', additionalProperties: false, properties: {} },
      },
      contracts: { points: TEST_POINTS },
      create: () => ({}),
    };

    const flakyEnricherKit: KitDefinition = {
      manifest: {
        id: 'flaky-enricher',
        version: '0.1.0',
        needs: { minLevel: 'review' },
        provides: [],
        requires: [],
        optional: [],
        owns: [],
        collections: [],
        runs: [],
        contributes: [
          {
            point: 'test.context',
            kind: 'collect',
            stage: 'slow-enrich',
            phase: 'gather',
            optional: true,
          },
        ],
        events: { publishes: [], listens: [] },
        configSchema: { type: 'object', additionalProperties: false, properties: {} },
      },
      contracts: { points: TEST_POINTS },
      create: () => ({
        collectors: {
          'slow-enrich': async (ctx) => {
            flakyCollectCalls++;
            if (shouldHangCollector) {
              await new Promise((resolve) => setTimeout(resolve, 120));
            }
            return [
              {
                id: 'item-recovered',
                tenantId: ctx.tenantId,
                source: 'flaky-enricher',
                kind: 'note',
                content: 'healthy-again',
              },
            ];
          },
        },
      }),
    };

    const slowSecurityGuardKit: KitDefinition = {
      manifest: {
        id: 'slow-guard',
        version: '0.1.0',
        needs: { minLevel: 'review' },
        provides: [],
        requires: [],
        optional: [],
        owns: [],
        collections: [],
        runs: [],
        contributes: [
          {
            point: 'test.guard',
            kind: 'guard',
            stage: 'strict-check',
            phase: 'policy',
          },
        ],
        events: { publishes: [], listens: [] },
        configSchema: { type: 'object', additionalProperties: false, properties: {} },
      },
      contracts: { points: TEST_POINTS },
      create: () => ({
        guards: {
          'strict-check': async () => {
            if (shouldHangGuard) {
              await new Promise((resolve) => setTimeout(resolve, 120));
            }
            return { decision: 'allow' };
          },
        },
      }),
    };

    const engines = new Map<string, BoundEngineEntry>([
      ['store', { manifest: memoryStoreEngine.manifest, instance: storeInst }],
      ['bus', { manifest: inprocBusEngine.manifest, instance: busInst }],
    ]);

    const kernel = await bootKernel({
      level: 'review',
      profile: TEST_PROFILE,
      kits: [runnerKit, flakyEnricherKit, slowSecurityGuardKit],
      engines,
      clock,
      ids,
      levelRules: [],
      resilience: {
        kitBudgets: {
          'flaky-enricher': {
            stageTimeoutMs: 25,
            circuitFailureThreshold: 2,
            circuitResetMs: 5_000,
          },
          'slow-guard': {
            stageTimeoutMs: 25,
            circuitFailureThreshold: 1,
            circuitResetMs: 60_000,
          },
        },
      },
    });

    try {
      const ctx = kernel.createContext({ tenantId: 't-res', actorId: 'u-1' });

      const r1 = await kernel.runContextPipeline('test.context', ctx, {});
      assert.equal(r1.length, 0);
      const r2 = await kernel.runContextPipeline('test.context', ctx, {});
      assert.equal(r2.length, 0);
      assert.equal(flakyCollectCalls, 2);
      assert.equal(kernel.getKitCircuitSnapshot('flaky-enricher').state, 'open');

      const r3 = await kernel.runContextPipeline('test.context', ctx, {});
      assert.equal(r3.length, 0);
      assert.equal(flakyCollectCalls, 2, 'Open circuit must short-circuit optional collector without calling it');

      shouldHangCollector = false;
      clock.advance(6_000);
      assert.equal(kernel.getKitCircuitSnapshot('flaky-enricher').state, 'half_open');
      const r4 = await kernel.runContextPipeline('test.context', ctx, {});
      assert.equal(r4.length, 1);
      assert.equal(r4[0]?.id, 'item-recovered');
      assert.equal(kernel.getKitCircuitSnapshot('flaky-enricher').state, 'closed');

      const g1 = await kernel.runGuards('test.guard', ctx, {});
      assert.equal(g1.decision, 'deny');
      assert.equal(g1.code, 'GUARD_TIMEOUT_DENIED');

      const g2 = await kernel.runGuards('test.guard', ctx, {});
      assert.equal(g2.decision, 'deny');
      assert.equal(g2.code, 'GUARD_TIMEOUT_DENIED');

      shouldHangGuard = false;
      const g3 = await kernel.runGuards('test.guard', ctx, {});
      assert.equal(g3.decision, 'allow');
    } finally {
      await kernel.stop();
    }
  });
});
