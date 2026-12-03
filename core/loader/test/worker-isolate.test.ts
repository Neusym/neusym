import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { PLATFORM_LEVEL_POLICY } from '@neusym/contract-levels';
import { bootKernel, type Kernel } from '@neusym/kernel';
import type { GuardTallyResult, KitDefinition, KitManifest, RuntimeContext } from '@neusym/sdk';
import {
  createWorkerIsolatedKitDefinition,
  loadDriversFromProfile,
  loadProfileBySpec,
  type LoadedDrivers,
  type WorkerKitIsolateOptions,
} from '../src/index.js';

const repoRoot = resolve(import.meta.dirname, '../../../..');

function kitManifest(fields: Partial<KitManifest> & Pick<KitManifest, 'id'>): KitManifest {
  return {
    version: '0.1.0',
    needs: { minLevel: 'review' },
    provides: [],
    requires: [],
    optional: [],
    owns: [],
    collections: [],
    runs: [],
    contributes: [],
    events: { publishes: [], listens: [] },
    configSchema: { type: 'object', additionalProperties: false, properties: {} },
    ...fields,
  };
}

/** The isolated kit under test: provides `probe@1`, contributes the `probe.check` guard, listens to `probe.pinged`. */
const PROBE_MANIFEST = kitManifest({
  id: 'probe',
  provides: ['probe@1'],
  requires: ['sink@1'],
  collections: [{ name: 'probe_notes', indexes: [] }],
  contributes: [{ point: 'probe.check', kind: 'guard', stage: 'probe-check', phase: 'verify' }],
  events: { publishes: ['probe.pinged'], listens: ['probe.pinged'] },
});

/**
 * An in-process kit beside it: provides `sink@1` (`record` writes to its store, `note` is a write
 * that takes no context, `peek` is its only read member), runs `probe.check`, and carries the
 * contracts both kits use.
 */
function sinkKit(notes: string[]): KitDefinition {
  return {
    manifest: kitManifest({
      id: 'sink',
      provides: ['sink@1'],
      collections: [{ name: 'sink_records', indexes: [] }],
      runs: ['probe.check'],
    }),
    contracts: {
      ports: [
        { port: 'sink@1', kind: 'kit', capabilities: [], readMembers: ['peek'] },
        { port: 'probe@1', kind: 'kit', capabilities: [] },
      ],
      points: [{ point: 'probe.check', phases: { guard: ['verify'] }, requiresAuthority: false }],
      events: [{ type: 'probe.pinged' }],
    },
    create(handles) {
      return {
        ports: {
          'sink@1': {
            async record(ctx: RuntimeContext, value: string) {
              await handles.storeFor(ctx).commit({
                writes: [{ kind: 'put', collection: 'sink_records', id: value, data: { value } }],
              });
              return true;
            },
            async note(value: string) {
              notes.push(value);
              return true;
            },
            async peek(ctx: RuntimeContext, id: string) {
              return (await handles.storeFor(ctx).get('sink_records', id)) != null;
            },
          },
        },
      };
    },
  };
}

interface IsolateFixture {
  readonly kernel: Kernel;
  readonly notes: string[];
  readonly dir: string;
  ctx(tenantId?: string): RuntimeContext;
  close(): Promise<void>;
}

/**
 * Writes `source` as the entry of an installed package `@test/kit-probe` under a fresh directory
 * (with `extraFiles` beside it), and boots a kernel on the `test` profile with it isolated in a
 * worker and the in-process sink kit.
 */
async function bootIsolatedProbe(
  source: string,
  options: { readonly isolate?: Omit<WorkerKitIsolateOptions, 'contracts'>; readonly manifest?: KitManifest } = {}
): Promise<IsolateFixture> {
  const dir = mkdtempSync(join(tmpdir(), 'neusym-worker-isolate-'));
  const manifest = options.manifest ?? PROBE_MANIFEST;
  const kitDir = join(dir, 'node_modules', '@test', 'kit-probe');
  mkdirSync(join(kitDir, 'dist'), { recursive: true });
  writeFileSync(join(kitDir, 'kit.json'), JSON.stringify(manifest));
  writeFileSync(
    join(kitDir, 'package.json'),
    JSON.stringify({ name: '@test/kit-probe', version: '0.1.0', type: 'module', exports: { '.': './dist/index.js' } })
  );
  writeFileSync(join(kitDir, 'dist', 'index.js'), `const manifest = ${JSON.stringify(manifest)};\n${source}`);

  const notes: string[] = [];
  const kits: KitDefinition[] = [
    sinkKit(notes),
    createWorkerIsolatedKitDefinition(join(kitDir, 'dist', 'index.js'), manifest, options.isolate ?? {}),
  ];
  let now = 1_767_225_600_000;
  let seq = 0;
  const clock = { nowMs: () => now++, nowIso: () => new Date(now).toISOString() };
  const ids = { next: (prefix = 'id') => `${prefix}_${++seq}` };
  const profile = loadProfileBySpec('test', repoRoot);
  let loaded: LoadedDrivers | undefined;
  try {
    loaded = await loadDriversFromProfile({
      profile,
      level: 'review',
      levelPolicy: PLATFORM_LEVEL_POLICY,
      kits: kits.map((k) => k.manifest),
      fromDir: repoRoot,
      clock,
      ids,
    });
    const kernel = await bootKernel({
      level: 'review',
      profile,
      kits,
      drivers: loaded.drivers,
      driverOrder: loaded.orderedPorts,
      clock,
      ids,
      levelRules: [],
    });
    return {
      kernel,
      notes,
      dir,
      ctx: (tenantId = 'tenant-a') => kernel.createContext({ tenantId, actorId: 'tester' }),
      async close() {
        try {
          await kernel.stop();
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      },
    };
  } catch (err) {
    await loaded?.stop().catch(() => undefined);
    rmSync(dir, { recursive: true, force: true });
    throw err;
  }
}

/** The reason a refused guard tally gives for its first stage. */
function refusal(tally: GuardTallyResult): string {
  const outcome = tally.stageOutcomes?.find((o) => o.vote.decision === 'deny');
  return `${outcome?.vote.code ?? ''}: ${outcome?.vote.reason ?? ''}`;
}

interface ProbePort {
  hold(ctx: RuntimeContext): Promise<boolean>;
  release(ctx: RuntimeContext): Promise<boolean>;
  ping(ctx: RuntimeContext, n: number): Promise<boolean>;
  depths(ctx: RuntimeContext): Promise<number[]>;
}

describe('worker-isolated kits: calls back to the host keep the frame of the call they belong to', () => {
  const PROBE_SOURCE = `
let held;
let releaseHeld;
const depths = [];
export default {
  manifest,
  create(handles) {
    const sink = handles.requirePort('sink@1');
    return {
      ports: {
        'probe@1': {
          async hold(ctx) {
            held = ctx;
            await new Promise((resolve) => { releaseHeld = resolve; });
            return true;
          },
          async release() {
            releaseHeld?.();
            return true;
          },
          async ping(ctx, n) {
            await handles.storeFor(ctx).commit({ events: [{ type: 'probe.pinged', payload: { n } }] });
            return true;
          },
          async depths() {
            return depths;
          },
        },
      },
      guards: {
        'probe-check': async ({ ctx }, input) => {
          if (input.via === 'port') await sink.record(ctx, 'from-guard');
          if (input.via === 'no-context') await sink.note('from-guard');
          if (input.via === 'held-context') {
            await handles.storeFor(held).commit({
              writes: [{ kind: 'put', collection: 'probe_notes', id: 'from-guard', data: {} }],
            });
          }
          return { decision: 'allow' };
        },
      },
      events: {
        'probe.pinged': async (ev) => {
          depths.push(ev.depth ?? 0);
          // Commits the next ping through a context held by another call, issued outside any delivery.
          if (ev.payload.n === 1) {
            await handles.storeFor(held).commit({ events: [{ type: 'probe.pinged', payload: { n: 2 } }] });
          }
        },
      },
    };
  },
};
`;
  let fx: IsolateFixture;
  before(async () => {
    fx = await bootIsolatedProbe(PROBE_SOURCE);
  });
  after(async () => {
    await fx.close();
  });

  it('a guard calling a write member of a kit port is refused (Phase 1 is read-only)', async () => {
    const ctx = fx.ctx();
    const tally = await fx.kernel.runGuards('probe.check', ctx, { via: 'port' });
    assert.equal(tally.decision, 'deny');
    assert.match(refusal(tally), /read-only/);
    const sink = fx.kernel.requirePort<{ peek(c: RuntimeContext, id: string): Promise<boolean> }>('sink@1');
    assert.equal(await sink.peek(ctx, 'from-guard'), false, 'nothing was written');
    assert.equal((await fx.kernel.runGuards('probe.check', ctx, { via: 'none' })).decision, 'allow');
  });

  it('a guard calling a write member that takes no context is refused too', async () => {
    const tally = await fx.kernel.runGuards('probe.check', fx.ctx(), { via: 'no-context' });
    assert.equal(tally.decision, 'deny');
    assert.match(refusal(tally), /read-only/);
    assert.deepEqual(fx.notes, []);
  });

  it("a guard writing through another call's context is refused", async () => {
    const ctx = fx.ctx();
    const probe = fx.kernel.requirePort<ProbePort>('probe@1');
    const holding = probe.hold(ctx);
    try {
      const tally = await fx.kernel.runGuards('probe.check', ctx, { via: 'held-context' });
      assert.equal(tally.decision, 'deny');
      assert.match(refusal(tally), /PHASE1_WRITE_FORBIDDEN|read-only/);
    } finally {
      await probe.release(ctx);
      await holding;
    }
  });

  it("an event handler's commit through a context from outside the delivery is still one deeper", async () => {
    const ctx = fx.ctx();
    const probe = fx.kernel.requirePort<ProbePort>('probe@1');
    const holding = probe.hold(ctx);
    try {
      await probe.ping(ctx, 1);
      await fx.kernel.drainEvents('tenant-a');
      assert.deepEqual(await probe.depths(ctx), [0, 1]);
    } finally {
      await probe.release(ctx);
      await holding;
    }
  });
});
