import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { PLATFORM_LEVEL_POLICY } from '@neusym/contract-levels';
import { bootKernel, type Kernel } from '@neusym/kernel';
import {
  StoreError,
  type GuardTallyResult,
  type KitDefinition,
  type KitManifest,
  type RuntimeContext,
  type RuntimeHandles,
  type SpanRecord,
  type WorkspaceGrants,
} from '@neusym/sdk';
import {
  createWorkerIsolatedKitDefinition,
  loadDriversFromProfile,
  loadKitDefinition,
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
            async seen(ctx: RuntimeContext) {
              const { tenantId, actorId, runId, taskId, mode, capture } = ctx;
              return { tenantId, actorId, runId, taskId, mode, capture };
            },
            async caller(_ctx: RuntimeContext) {
              return handles.callerKitId();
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
  options: {
    readonly isolate?: Omit<WorkerKitIsolateOptions, 'contracts'>;
    readonly manifest?: KitManifest;
    /** More fields for the kit's `package.json`. */
    readonly packageJson?: Readonly<Record<string, unknown>>;
    /** Runs before boot with the fixture directory and the kit's package directory. */
    readonly setup?: (dir: string, kitDir: string) => void;
    /** Where the kernel records finished spans. */
    readonly spans?: SpanRecord[];
    /** The workspace level (default `review`). */
    readonly level?: 'review' | 'commit';
    /** More in-process kits beside the sink. */
    readonly extraKits?: readonly KitDefinition[];
    /** The workspace's grants. */
    readonly grants?: WorkspaceGrants;
  } = {}
): Promise<IsolateFixture> {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'neusym-worker-isolate-')));
  const manifest = options.manifest ?? PROBE_MANIFEST;
  const kitDir = join(dir, 'node_modules', '@test', 'kit-probe');
  mkdirSync(join(kitDir, 'dist'), { recursive: true });
  writeFileSync(join(kitDir, 'kit.json'), JSON.stringify(manifest));
  writeFileSync(
    join(kitDir, 'package.json'),
    JSON.stringify({
      name: '@test/kit-probe',
      version: '0.1.0',
      type: 'module',
      exports: { '.': './dist/index.js' },
      ...options.packageJson,
    })
  );
  writeFileSync(
    join(kitDir, 'dist', 'index.js'),
    `const manifest = ${JSON.stringify(manifest)};\nconst fixtureDir = ${JSON.stringify(dir)};\n${source}`
  );
  options.setup?.(dir, kitDir);

  const notes: string[] = [];
  const kits: KitDefinition[] = [
    sinkKit(notes),
    ...(options.extraKits ?? []),
    createWorkerIsolatedKitDefinition(join(kitDir, 'dist', 'index.js'), manifest, options.isolate ?? {}),
  ];
  const level = options.level ?? 'review';
  let now = 1_767_225_600_000;
  let seq = 0;
  const clock = { nowMs: () => now++, nowIso: () => new Date(now).toISOString() };
  const ids = { next: (prefix = 'id') => `${prefix}_${++seq}` };
  const profile = loadProfileBySpec('test', repoRoot);
  let loaded: LoadedDrivers | undefined;
  try {
    loaded = await loadDriversFromProfile({
      profile,
      level,
      levelPolicy: PLATFORM_LEVEL_POLICY,
      kits: kits.map((k) => k.manifest),
      fromDir: repoRoot,
      clock,
      ids,
    });
    const kernel = await bootKernel({
      level,
      profile,
      kits,
      drivers: loaded.drivers,
      driverOrder: loaded.orderedPorts,
      clock,
      ids,
      levelRules: [],
      ...(options.grants !== undefined ? { grants: options.grants } : {}),
      ...(options.spans !== undefined ? { spanSink: { recordSpan: (span: SpanRecord) => void options.spans!.push(span) } } : {}),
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
let scheduledWrite;
const depths = [];
export default {
  manifest,
  create(handles) {
    const sink = handles.requirePort('sink@1');
    // Registered outside any host call so its callback runs with no callScope (scopeToken === undefined).
    const timer = setInterval(() => {
      const task = scheduledWrite;
      if (!task) return;
      scheduledWrite = undefined;
      handles.storeFor(held)
        .commit({ writes: [{ kind: 'put', collection: 'probe_notes', id: 'from-guard-timer', data: { bad: true } }] })
        .then(() => task.resolve('written'), (err) => task.reject(err));
    }, 5);
    return {
      stop() {
        clearInterval(timer);
      },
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
          async hasNote(ctx, id) {
            return (await handles.storeFor(ctx).get('probe_notes', id)) != null;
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
          if (input.via === 'unscoped-timer') {
            await new Promise((resolve, reject) => {
              scheduledWrite = { resolve, reject };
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
    const probe = fx.kernel.requirePort<ProbePort & { hasNote(c: RuntimeContext, id: string): Promise<boolean> }>('probe@1');
    const holding = probe.hold(ctx);
    try {
      const tally = await fx.kernel.runGuards('probe.check', ctx, { via: 'held-context' });
      assert.equal(tally.decision, 'deny');
      assert.match(refusal(tally), /PHASE1_WRITE_FORBIDDEN|read-only/);
      // Even an unscoped timer created in create() (sending no scopeToken) cannot write while a guard is active.
      const timerTally = await fx.kernel.runGuards('probe.check', ctx, { via: 'unscoped-timer' });
      assert.equal(timerTally.decision, 'deny');
      assert.match(refusal(timerTally), /PHASE1_WRITE_FORBIDDEN|read-only/);
      assert.equal(await probe.hasNote(ctx, 'from-guard-timer'), false, 'unscoped timer did not write in Phase 1');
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

describe('worker-isolated kits: call tokens', () => {
  const PROBE_SOURCE = `
let held;
let releaseHeld;
let stale;
export default {
  manifest,
  create(handles) {
    const put = async (ctx, id) =>
      handles.storeFor(ctx).commit({ writes: [{ kind: 'put', collection: 'probe_notes', id, data: { tenantId: ctx.tenantId } }] });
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
          async has(ctx, id) {
            return (await handles.storeFor(ctx).get('probe_notes', id)) != null;
          },
          async inspect(ctx) {
            // What the context's symbol keys hold, and every string it holds.
            return {
              symbolValues: Object.getOwnPropertySymbols(ctx).map((sym) =>
                typeof ctx[sym] === 'object' && ctx[sym] !== null ? Reflect.ownKeys(ctx[sym]).length + ' keys' : typeof ctx[sym]
              ),
              strings: Reflect.ownKeys(ctx).map((key) => ctx[key]).filter((v) => typeof v === 'string'),
            };
          },
          async forge(ctx) {
            const outcomes = [];
            const symbols = Object.getOwnPropertySymbols(ctx);
            // A token read off the context, with its neighbours (a sequential token names other calls).
            for (const sym of symbols) {
              const value = ctx[sym];
              const match = typeof value === 'string' ? /^(.*_)(\\d+)$/.exec(value) : null;
              for (let delta = -3; match && delta <= 3; delta++) {
                if (delta === 0) continue;
                const forged = { ...ctx, [sym]: match[1] + (Number(match[2]) + delta) };
                outcomes.push(await put(forged, 'forged').then(() => 'written', (err) => err.code));
              }
              // A handle the kit made up itself.
              const madeUp = { ...ctx, [sym]: Object.freeze(Object.create(null)) };
              outcomes.push(await put(madeUp, 'made-up').then(() => 'written', (err) => err.code));
            }
            return outcomes;
          },
          async keep(ctx) {
            stale = ctx;
            return true;
          },
          async replay() {
            return put(stale, 'replayed').then(() => 'written', (err) => err.code);
          },
          async copy(ctx) {
            await put({ ...ctx, runId: 'run-copied' }, 'copied');
            return true;
          },
        },
      },
      guards: { 'probe-check': async () => ({ decision: 'allow' }) },
    };
  },
};
`;
  interface TokenProbe extends ProbePort {
    has(ctx: RuntimeContext, id: string): Promise<boolean>;
    inspect(ctx: RuntimeContext): Promise<{ symbolValues: string[]; strings: string[] }>;
    forge(ctx: RuntimeContext): Promise<string[]>;
    keep(ctx: RuntimeContext): Promise<boolean>;
    replay(ctx: RuntimeContext): Promise<string>;
    copy(ctx: RuntimeContext): Promise<boolean>;
  }
  let fx: IsolateFixture;
  let probe: TokenProbe;
  before(async () => {
    fx = await bootIsolatedProbe(PROBE_SOURCE);
    probe = fx.kernel.requirePort<TokenProbe>('probe@1');
  });
  after(async () => {
    await fx.close();
  });

  it('the kit finds no token on its context, only an empty handle', async () => {
    const seen = await probe.inspect(fx.ctx());
    assert.deepEqual(seen.symbolValues, ['0 keys']);
    for (const value of seen.strings) assert.doesNotMatch(value, /^tok_|^[0-9a-f]{32}$/);
  });

  it('a token guessed from another, or a handle the kit made up, is refused', async () => {
    const victim = fx.ctx('tenant-victim');
    const holding = probe.hold(victim);
    try {
      const outcomes = await probe.forge(fx.ctx('tenant-attacker'));
      assert.ok(outcomes.length > 0);
      assert.deepEqual([...new Set(outcomes)], ['CONTEXT_NOT_ISSUED']);
      assert.equal(await probe.has(victim, 'forged'), false);
      assert.equal(await probe.has(victim, 'made-up'), false);
    } finally {
      await probe.release(victim);
      await holding;
    }
  });

  it("a context kept after its call ended is refused; a copy of the call's context is not", async () => {
    const ctx = fx.ctx();
    await probe.keep(ctx);
    assert.equal(await probe.replay(ctx), 'CONTEXT_NOT_ISSUED');
    assert.equal(await probe.copy(ctx), true);
    assert.equal(await probe.has(ctx, 'copied'), true);
  });
});

describe('worker-isolated kits: what an isolate may load', () => {
  const PROBE_SOURCE = `
import { createRequire } from 'node:module';
export default {
  manifest,
  create() {
    const attempt = async (load) => {
      try {
        const loaded = await load();
        const value = loaded?.default ?? loaded;
        try {
          return 'loaded ' + JSON.stringify(value).slice(0, 40);
        } catch {
          return 'loaded ' + typeof value;
        }
      } catch (err) {
        return err.code ?? String(err);
      }
    };
    return {
      ports: {
        'probe@1': {
          async load(ctx, what) {
            if (what === '#imports') return attempt(() => import('#fs'));
            if (what === '#internal-http') return attempt(() => import('#internal-http'));
            if (what === 'symlink') return attempt(() => import('./leak.json', { with: { type: 'json' } }));
            if (what === 'absolute') {
              return attempt(() => import('file://' + fixtureDir + '/outside/secret.json', { with: { type: 'json' } }));
            }
            if (what === 'data') return attempt(() => import('data:text/javascript,export default 42'));
            if (what === 'dependency') return attempt(() => import('@test/dep'));
            if (what === 'undeclared') return attempt(() => import('@test/undeclared'));
            if (what.startsWith('node:') || what.startsWith('bare:')) {
              return attempt(() => import(what.startsWith('bare:') ? what.slice(5) : what));
            }
            if (what.startsWith('cjs:')) return attempt(async () => (await import('./helper.cjs')).default(what.slice(4), fixtureDir));
            throw new Error('unknown probe ' + what);
          },
        },
      },
      guards: { 'probe-check': async () => ({ decision: 'allow' }) },
    };
  },
};
`.replace("import { createRequire } from 'node:module';\n", '');
  const HELPER_CJS = `
module.exports = function probe(what, fixtureDir) {
  const Module = module.constructor;
  if (what === 'require-absolute') return require(fixtureDir + '/outside/secret.json');
  if (what === 'require-imports') return require('#fs');
  if (what === 'require-os') return require('node:os');
  if (what === 'require-internal-http') return require('_http_client');
  if (what === 'require-internal-tls') return require('node:_tls_wrap');
  if (what === 'require-domain') return require('domain');
  if (what === 'extension-handler') {
    const target = { exports: {} };
    Module._extensions['.json'](target, fixtureDir + '/outside/secret.json');
    return target.exports;
  }
  if (what === 'register') return Module.register('data:text/javascript,export {}');
  if (what === 'swap-resolver') {
    Module._resolveFilename = () => fixtureDir + '/outside/secret.json';
    return require('./anything.json');
  }
  if (what === 'own-json') return require('./own.json');
  throw new Error('unknown ' + what);
};
`;
  let fx: IsolateFixture;
  let probe: { load(ctx: RuntimeContext, what: string): Promise<string> };
  before(async () => {
    fx = await bootIsolatedProbe(PROBE_SOURCE, {
      packageJson: {
        imports: { '#fs': 'fs', '#internal-http': '_http_client' },
        dependencies: { '@test/dep': '1.0.0' },
      },
      setup(dir, kitDir) {
        mkdirSync(join(dir, 'outside'));
        writeFileSync(join(dir, 'outside', 'secret.json'), JSON.stringify({ secret: 'host-only' }));
        symlinkSync(join(dir, 'outside', 'secret.json'), join(kitDir, 'dist', 'leak.json'));
        writeFileSync(join(kitDir, 'dist', 'helper.cjs'), HELPER_CJS);
        writeFileSync(join(kitDir, 'dist', 'own.json'), JSON.stringify({ own: true }));
        for (const name of ['dep', 'undeclared']) {
          const pkgDir = join(dir, 'node_modules', '@test', name);
          mkdirSync(pkgDir, { recursive: true });
          writeFileSync(
            join(pkgDir, 'package.json'),
            JSON.stringify({ name: `@test/${name}`, version: '1.0.0', type: 'module', exports: './index.js' })
          );
          writeFileSync(join(pkgDir, 'index.js'), `export default ${JSON.stringify(name)};\n`);
        }
      },
    });
    probe = fx.kernel.requirePort('probe@1');
  });
  after(async () => {
    await fx.close();
  });

  it("refuses a capability module reached through the package's #imports", async () => {
    assert.equal(await probe.load(fx.ctx(), '#imports'), 'ISOLATE_IMPORT_FORBIDDEN');
  });

  it('refuses a file outside the kit, through a symlink, an absolute URL, or a data: URL', async () => {
    assert.equal(await probe.load(fx.ctx(), 'symlink'), 'ISOLATE_IMPORT_FORBIDDEN');
    assert.equal(await probe.load(fx.ctx(), 'absolute'), 'ISOLATE_IMPORT_FORBIDDEN');
    assert.equal(await probe.load(fx.ctx(), 'data'), 'ISOLATE_IMPORT_FORBIDDEN');
  });

  it('loads a package the kit depends on, not one it does not declare', async () => {
    assert.equal(await probe.load(fx.ctx(), 'dependency'), 'loaded "dep"');
    assert.equal(await probe.load(fx.ctx(), 'undeclared'), 'ISOLATE_IMPORT_FORBIDDEN');
  });

  it('refuses non-allow-listed built-ins, including Node underscore internals, domain, and sea', async () => {
    for (const name of [
      'node:module',
      'node:os',
      'node:process',
      'node:async_hooks',
      'node:test',
      'node:sqlite',
      'node:wasi',
      'node:_http_client',
      'node:_http_server',
      'node:_http_agent',
      'node:_tls_wrap',
      'node:_tls_common',
      'node:domain',
      'node:sea',
      'bare:_http_client',
      'bare:_tls_wrap',
      'bare:domain',
      '#internal-http',
    ]) {
      assert.equal(await probe.load(fx.ctx(), name), 'ISOLATE_IMPORT_FORBIDDEN', name);
    }
    for (const allowed of ['node:path', 'node:assert/strict', 'node:buffer', 'node:url']) {
      assert.match(await probe.load(fx.ctx(), allowed), /^loaded/, allowed);
    }
  });

  it('confines CommonJS the same way, and kit code cannot unpin the loader', async () => {
    assert.match(await probe.load(fx.ctx(), 'cjs:own-json'), /^loaded \{"own":true\}/);
    for (const what of [
      'require-absolute',
      'require-os',
      'require-internal-http',
      'require-internal-tls',
      'require-domain',
      'extension-handler',
      'register',
    ]) {
      assert.equal(await probe.load(fx.ctx(), `cjs:${what}`), 'ISOLATE_IMPORT_FORBIDDEN', what);
    }
    // Node's CommonJS resolver cannot finish an `imports` entry that names a built-in; either way, no fs.
    assert.doesNotMatch(await probe.load(fx.ctx(), 'cjs:require-imports'), /^loaded/);
    assert.doesNotMatch(await probe.load(fx.ctx(), 'cjs:swap-resolver'), /host-only/);
  });
});

describe('worker-isolated kits: the host process is out of reach', () => {
  const PROBE_SOURCE = `
export default {
  manifest,
  create() {
    const attempt = (fn) => {
      try {
        const out = fn();
        return 'allowed ' + (typeof out === 'object' ? JSON.stringify(out).slice(0, 200) : String(out));
      } catch (err) {
        return err.code ?? String(err);
      }
    };
    return {
      ports: {
        'probe@1': {
          async poke(ctx, what) {
            if (what === 'kill') return attempt(() => process.kill(process.pid, 0));
            if (what === 'abort') return attempt(() => process.abort());
            if (what === 'chdir') return attempt(() => process.chdir('/'));
            if (what === 'exit') return attempt(() => process.exit(0));
            if (what === 'reallyExit') return attempt(() => process.reallyExit(0));
            if (what === 'report') return attempt(() => process.report.getReport().environmentVariables);
            if (what === 'loadEnvFile') {
              return attempt(() => {
                process.loadEnvFile(fixtureDir + '/outside/.env');
                return process.env.LEAKED;
              });
            }
            if (what === 'linkedBinding') return attempt(() => process._linkedBinding('fs'));
            if (what === 'activeHandles') return attempt(() => process._getActiveHandles());
            if (what === 'activeRequests') return attempt(() => process._getActiveRequests());
            if (what === 'activeResources') return attempt(() => process.getActiveResourcesInfo());
            if (what === 'uncaughtCapture') return attempt(() => process.setUncaughtExceptionCaptureCallback(() => {}));
            if (what === 'openStdin') return attempt(() => process.openStdin());
            if (what === 'moduleLoadList') return attempt(() => process.moduleLoadList);
            if (what === 'domain') {
              return attempt(() => {
                process.domain = {};
                return process.domain;
              });
            }
            if (what === 'env') return attempt(() => Object.keys(process.env).length);
            throw new Error('unknown probe ' + what);
          },
        },
      },
      guards: { 'probe-check': async () => ({ decision: 'allow' }) },
    };
  },
};
`;
  let fx: IsolateFixture;
  let probe: { poke(ctx: RuntimeContext, what: string): Promise<string> };
  const canary = 'NEUSYM_ISOLATE_CANARY';
  before(async () => {
    process.env[canary] = 'host-secret';
    fx = await bootIsolatedProbe(PROBE_SOURCE, {
      setup(dir) {
        mkdirSync(join(dir, 'outside'));
        writeFileSync(join(dir, 'outside', '.env'), 'LEAKED=from-a-file\n');
      },
    });
    probe = fx.kernel.requirePort('probe@1');
  });
  after(async () => {
    delete process.env[canary];
    await fx.close();
  });

  it('cannot signal, abort, move, or end the process, nor its own thread', async () => {
    for (const what of ['kill', 'abort', 'chdir', 'exit', 'reallyExit']) {
      assert.equal(await probe.poke(fx.ctx(), what), 'ISOLATE_CAPABILITY_DENIED', what);
    }
    // The worker is still there to answer.
    assert.equal(await probe.poke(fx.ctx(), 'env'), 'allowed 0');
  });

  it("cannot read the host's environment through a report, or a file into its own", async () => {
    assert.equal(await probe.poke(fx.ctx(), 'report'), 'ISOLATE_CAPABILITY_DENIED');
    assert.equal(await probe.poke(fx.ctx(), 'loadEnvFile'), 'ISOLATE_CAPABILITY_DENIED');
    assert.equal(await probe.poke(fx.ctx(), 'linkedBinding'), 'ISOLATE_CAPABILITY_DENIED');
  });

  it('cannot inspect live worker handles (such as parentPort), module lists, domain, or uncaught-exception capture', async () => {
    for (const what of [
      'activeHandles',
      'activeRequests',
      'activeResources',
      'uncaughtCapture',
      'openStdin',
      'moduleLoadList',
    ]) {
      assert.equal(await probe.poke(fx.ctx(), what), 'ISOLATE_CAPABILITY_DENIED', what);
    }
    assert.match(await probe.poke(fx.ctx(), 'domain'), /TypeError/);
  });
});

describe('worker-isolated kits: a stuck or crashed isolate', () => {
  const PROBE_SOURCE = `
export default {
  manifest,
  create() {
    return {
      ports: {
        'probe@1': {
          async spin() {
            for (;;) {}
          },
          async wait() {
            await new Promise(() => {});
          },
          async crash() {
            setTimeout(() => { throw new Error('kit bug'); }, 0);
            await new Promise(() => {});
          },
          async echo(ctx, value) {
            return value;
          },
        },
      },
      guards: { 'probe-check': async () => ({ decision: 'allow' }) },
    };
  },
};
`;
  interface StuckProbe {
    spin(ctx: RuntimeContext): Promise<void>;
    wait(ctx: RuntimeContext): Promise<void>;
    crash(ctx: RuntimeContext): Promise<void>;
    echo(ctx: RuntimeContext, value: string): Promise<string>;
  }
  const codeOf = (err: unknown) => (err as { code?: unknown }).code;

  it('a call that never yields is timed out and stops the isolate: waiting and later calls fail at once', async () => {
    // The isolate's start and first calls run under the same budget, so leave generous room for
    // parallel CPU load; the queued call is sent half a budget in, so its own timeout would land
    // well after the spinning call's.
    const timeoutMs = 4_000;
    const fx = await bootIsolatedProbe(PROBE_SOURCE, { isolate: { callTimeoutMs: timeoutMs } });
    try {
      const probe = fx.kernel.requirePort<StuckProbe>('probe@1');
      assert.equal(await probe.echo(fx.ctx(), 'up'), 'up');
      const started = Date.now();
      const spinning = probe.spin(fx.ctx()).catch(codeOf);
      await new Promise((r) => setTimeout(r, timeoutMs / 2));
      const waiting = probe.wait(fx.ctx()).catch((err: unknown) => ({ code: codeOf(err), at: Date.now() - started }));
      assert.equal(await spinning, 'ISOLATE_TIMEOUT');
      const waited = (await waiting) as { code: unknown; at: number };
      assert.equal(waited.code, 'ISOLATE_CRASHED', 'the call queued behind it fails when the isolate stops');
      assert.ok(waited.at < timeoutMs + 1_400, `failed at ${waited.at} ms, not at its own timeout (about ${timeoutMs * 1.5} ms)`);
      const later = Date.now();
      await assert.rejects(probe.echo(fx.ctx(), 'again'), (err: unknown) => codeOf(err) === 'ISOLATE_CRASHED');
      assert.ok(Date.now() - later < 500, 'a later call fails at once');
    } finally {
      await fx.close();
    }
  });

  it('stopping the kernel fails the calls still waiting on an isolated kit at once', async () => {
    const fx = await bootIsolatedProbe(PROBE_SOURCE, { isolate: { callTimeoutMs: 10_000 } });
    const probe = fx.kernel.requirePort<StuckProbe>('probe@1');
    const waiting = probe.wait(fx.ctx()).catch((err: unknown) => codeOf(err));
    await probe.echo(fx.ctx(), 'the wait is in flight');
    const stopping = Date.now();
    await fx.close();
    assert.equal(await waiting, 'ISOLATE_CRASHED');
    assert.ok(Date.now() - stopping < 2_000, `failed ${Date.now() - stopping} ms after stop, not at its timeout`);
  });

  it('a crashed isolate fails the calls waiting on it and every later call at once', async () => {
    const fx = await bootIsolatedProbe(PROBE_SOURCE, { isolate: { callTimeoutMs: 5_000 } });
    try {
      const probe = fx.kernel.requirePort<StuckProbe>('probe@1');
      await assert.rejects(probe.crash(fx.ctx()), (err: unknown) => codeOf(err) === 'ISOLATE_CRASHED');
      // Well after the worker's exit, a call has nothing that would ever answer it.
      await new Promise((r) => setTimeout(r, 200));
      const later = Date.now();
      await assert.rejects(probe.echo(fx.ctx(), 'again'), (err: unknown) => codeOf(err) === 'ISOLATE_CRASHED');
      assert.ok(Date.now() - later < 200, 'a later call fails at once');
    } finally {
      await fx.close();
    }
  });
});

describe("worker-isolated kits: the host's clock, ids and spans", () => {
  const PROBE_SOURCE = `
export default {
  manifest,
  create(handles) {
    return {
      ports: {
        'probe@1': {
          async now(ctx) {
            return { clock: handles.clock.nowMs(), ctx: ctx.nowMs(), iso: handles.clock.nowIso() };
          },
          async ids(ctx) {
            return [ctx.nextId('note'), handles.ids.next('note')];
          },
          async traced(ctx, fail) {
            return handles.withSpan(ctx, 'probe.work', async (span) => {
              span.setAttributes({ items: 2 });
              await handles.storeFor(span.ctx).commit({
                writes: [{ kind: 'put', collection: 'probe_notes', id: 'in-span', data: { spanId: span.ctx.spanId } }],
              });
              if (fail) throw Object.assign(new Error('work failed'), { code: 'PROBE_FAILED' });
              return span.spanId;
            }, { kind: 'probe' });
          },
          async has(ctx, id) {
            return (await handles.storeFor(ctx).get('probe_notes', id))?.data ?? null;
          },
        },
      },
      guards: { 'probe-check': async () => ({ decision: 'allow' }) },
    };
  },
};
`;
  interface ClockProbe {
    now(ctx: RuntimeContext): Promise<{ clock: number; ctx: number; iso: string }>;
    ids(ctx: RuntimeContext): Promise<string[]>;
    traced(ctx: RuntimeContext, fail: boolean): Promise<string>;
    has(ctx: RuntimeContext, id: string): Promise<{ spanId?: string } | null>;
  }
  const spans: SpanRecord[] = [];
  let fx: IsolateFixture;
  let other: IsolateFixture;
  before(async () => {
    fx = await bootIsolatedProbe(PROBE_SOURCE, { spans });
    other = await bootIsolatedProbe(PROBE_SOURCE);
  });
  after(async () => {
    await fx.close();
    await other.close();
  });

  it("reads the host's clock, through its handles and its context", async () => {
    const seen = await fx.kernel.requirePort<ClockProbe>('probe@1').now(fx.ctx());
    assert.ok(seen.clock >= 1_767_225_600_000, `clock ${seen.clock}`);
    assert.ok(seen.ctx >= 1_767_225_600_000, `ctx clock ${seen.ctx}`);
    assert.match(seen.iso, /^2026-/);
  });

  it('makes ids that do not repeat across calls of one trace, nor across isolates of the same kit', async () => {
    const ctx = () => fx.kernel.createContext({ tenantId: 'tenant-a', traceId: 'trace-shared' });
    const first = await fx.kernel.requirePort<ClockProbe>('probe@1').ids(ctx());
    const second = await fx.kernel.requirePort<ClockProbe>('probe@1').ids(ctx());
    const elsewhere = await other.kernel.requirePort<ClockProbe>('probe@1').ids(other.ctx());
    const all = [...first, ...second, ...elsewhere];
    assert.equal(new Set(all).size, all.length, all.join(', '));
  });

  it('records its spans through the host, with their attributes, context and outcome', async () => {
    const probe = fx.kernel.requirePort<ClockProbe>('probe@1');
    const ctx = fx.ctx();
    const spanId = await probe.traced(ctx, false);
    const ok = spans.find((s) => s.spanId === spanId);
    assert.ok(ok, 'the span was recorded');
    assert.equal(ok.name, 'probe.work');
    assert.equal(ok.kitId, 'probe');
    assert.equal(ok.status, 'ok');
    assert.deepEqual(ok.attributes, { kind: 'probe', items: 2 });
    assert.equal((await probe.has(ctx, 'in-span'))?.spanId, spanId, "work inside ran with the span's context");

    await assert.rejects(probe.traced(ctx, true), (err: unknown) => (err as { code?: unknown }).code === 'PROBE_FAILED');
    const failed = spans.filter((s) => s.name === 'probe.work').at(-1);
    assert.equal(failed?.status, 'error');
  });
});

describe('worker-isolated kits: errors keep their SDK class across the boundary', () => {
  const PROBE_SOURCE = `
import { StoreError } from '@neusym/sdk';
export default {
  manifest,
  create(handles) {
    return {
      ports: {
        'probe@1': {
          // The usual optimistic update: read, write at that version, and on a CAS conflict read again.
          async bump(ctx) {
            const store = handles.storeFor(ctx);
            let attempts = 0;
            for (;;) {
              attempts++;
              const doc = await store.get('probe_notes', 'counter');
              const n = doc?.data.n ?? 0;
              const at = doc ? { expectedVersion: doc.version } : { expectedVersion: 0 };
              if (attempts === 1) {
                // Another writer gets there first.
                await store.commit({ writes: [{ kind: 'put', collection: 'probe_notes', id: 'counter', data: { n: n + 100 }, ...at }] });
              }
              try {
                await store.commit({ writes: [{ kind: 'put', collection: 'probe_notes', id: 'counter', data: { n: n + 1 }, ...at }] });
                return { attempts, n: n + 1 };
              } catch (err) {
                if (err instanceof StoreError && err.code === 'CAS_CONFLICT' && attempts < 5) continue;
                throw err;
              }
            }
          },
          async fail() {
            throw new StoreError('CAS_CONFLICT', 'the isolate lost a race', { collection: 'probe_notes' });
          },
        },
      },
      guards: { 'probe-check': async () => ({ decision: 'allow' }) },
    };
  },
};
`;
  let fx: IsolateFixture;
  let probe: { bump(ctx: RuntimeContext): Promise<{ attempts: number; n: number }>; fail(ctx: RuntimeContext): Promise<void> };
  before(async () => {
    fx = await bootIsolatedProbe(PROBE_SOURCE, {
      packageJson: { dependencies: { '@neusym/sdk': '0.1.0' } },
      setup(dir) {
        // The kit resolves the same @neusym/sdk the host does.
        mkdirSync(join(dir, 'node_modules', '@neusym'), { recursive: true });
        symlinkSync(realpathSync(join(repoRoot, 'core', 'sdk')), join(dir, 'node_modules', '@neusym', 'sdk'));
      },
    });
    probe = fx.kernel.requirePort('probe@1');
  });
  after(async () => {
    await fx.close();
  });

  it('a kit that retries on a CAS conflict sees a StoreError and retries', async () => {
    assert.deepEqual(await probe.bump(fx.ctx()), { attempts: 2, n: 101 });
  });

  it("a StoreError the kit throws reaches the host's caller as a StoreError, details included", async () => {
    await assert.rejects(
      probe.fail(fx.ctx()),
      (err: unknown) =>
        err instanceof StoreError &&
        err.code === 'CAS_CONFLICT' &&
        err.message === 'the isolate lost a race' &&
        err.details?.collection === 'probe_notes'
    );
  });
});

describe("worker-isolated kits: what a kit changes on its context's copy reaches the host, narrowing only", () => {
  const PROBE_SOURCE = `
export default {
  manifest,
  create(handles) {
    const sink = handles.requirePort('sink@1');
    const tools = handles.requirePort('tools@1');
    const settle = (promise) => promise.then(
      (value) => ({ ok: true, value }),
      (err) => ({ ok: false, code: err.code ?? String(err) })
    );
    return {
      ports: {
        'probe@1': {
          // Hands the sink a copy of its context with \`changes\` applied.
          async relay(ctx, changes) {
            return settle(sink.seen({ ...ctx, ...changes }));
          },
          // Calls a write tool with a copy of its context in \`mode\`, or with the context itself.
          async write(ctx, mode) {
            return settle(tools.invoke(mode === undefined ? ctx : { ...ctx, mode }, { toolName: 'note.write', args: {} }));
          },
          // Commits through a store handle made from a copy in \`mode\`.
          async commitAs(ctx, mode, id) {
            return settle(handles.storeFor({ ...ctx, mode }).commit({ writes: [{ kind: 'put', collection: 'probe_notes', id, data: {} }] }));
          },
        },
      },
    };
  },
};
`;
  const manifest = kitManifest({
    id: 'probe',
    provides: ['probe@1'],
    requires: ['sink@1', 'tools@1'],
    collections: [{ name: 'probe_notes', indexes: [] }],
  });
  /** Allows every action (the workspace's authority for action.authorize), so only the mode decides. */
  const allowAll: KitDefinition = {
    manifest: kitManifest({
      id: 'allow-all',
      authorityFor: ['action.authorize'],
      contributes: [{ point: 'action.authorize', kind: 'guard', stage: 'allow', phase: 'policy' }],
    }),
    create: () => ({ guards: { allow: () => ({ decision: 'allow' }) } }),
  };
  interface Settled {
    readonly ok: boolean;
    readonly value?: Record<string, unknown>;
    readonly code?: string;
  }
  interface RelayProbe {
    relay(ctx: RuntimeContext, changes: Record<string, unknown>): Promise<Settled>;
    write(ctx: RuntimeContext, mode?: string): Promise<Settled>;
    commitAs(ctx: RuntimeContext, mode: string, id: string): Promise<Settled>;
  }
  let fx: IsolateFixture;
  let probe: RelayProbe;
  let ran: number;
  before(async () => {
    const toolGateway = await loadKitDefinition('@neusym/kit-tool-gateway', repoRoot);
    fx = await bootIsolatedProbe(PROBE_SOURCE, { manifest, level: 'commit', extraKits: [toolGateway, allowAll] });
    ran = 0;
    fx.kernel.requirePort<{ registerTool(tool: unknown): void }>('tools@1').registerTool({
      name: 'note.write',
      description: 'A write with a side effect',
      effect: 'execute',
      inputSchema: { type: 'object', properties: {} },
      execute: () => {
        ran++;
        return { data: { written: true }, untrusted: false };
      },
    });
    probe = fx.kernel.requirePort<RelayProbe>('probe@1');
  });
  after(async () => {
    await fx.close();
  });

  it('a write tool the kit calls in a shadow copy of live work is refused as non-live, and not run', async () => {
    const live = await probe.write(fx.ctx());
    assert.equal(live.ok, true);
    assert.equal(live.value?.status, 'ok', JSON.stringify(live));
    assert.equal(ran, 1);

    for (const mode of ['shadow', 'simulation']) {
      const narrowed = await probe.write(fx.ctx(), mode);
      assert.equal(narrowed.ok, true);
      assert.equal(narrowed.value?.status, 'error', JSON.stringify(narrowed));
      assert.equal(narrowed.value?.code, 'SHADOW_SIDE_EFFECT_BLOCKED');
    }
    assert.equal(ran, 1, 'no write ran outside live work');
  });

  it('the ids, mode and capture a kit sets on its copy are the ones the host hands on', async () => {
    const seen = await probe.relay(fx.ctx(), { runId: 'run-7', taskId: 'task-3', mode: 'shadow', capture: 'metadata' });
    assert.deepEqual(seen, {
      ok: true,
      value: { tenantId: 'tenant-a', actorId: 'tester', runId: 'run-7', taskId: 'task-3', mode: 'shadow', capture: 'metadata' },
    });
  });

  it('a copy that widens the mode or capture is refused; one naming another tenant or actor keeps the issued ones', async () => {
    const shadow = fx.kernel.createContext({ tenantId: 'tenant-a', actorId: 'tester', mode: 'shadow' });
    assert.deepEqual(await probe.relay(shadow, { mode: 'live' }), { ok: false, code: 'CONTEXT_MODE_WIDENED' });
    assert.deepEqual(await probe.write(shadow, 'live'), { ok: false, code: 'CONTEXT_MODE_WIDENED' });
    assert.equal(ran, 1);
    const metadata = fx.kernel.createContext({ tenantId: 'tenant-a', actorId: 'tester', capture: 'metadata' });
    assert.deepEqual(await probe.relay(metadata, { capture: 'content' }), { ok: false, code: 'CONTEXT_CAPTURE_WIDENED' });
    const forged = await probe.relay(fx.ctx(), { tenantId: 'tenant-b', actorId: 'someone-else' });
    assert.equal(forged.value?.tenantId, 'tenant-a');
    assert.equal(forged.value?.actorId, 'tester');
  });

  it('a store handle made from a narrowed copy works in that mode', async () => {
    const shadow = fx.kernel.createContext({ tenantId: 'tenant-a', actorId: 'tester', mode: 'shadow' });
    assert.deepEqual(await probe.commitAs(shadow, 'live', 'widened'), { ok: false, code: 'CONTEXT_MODE_WIDENED' });
    assert.equal((await probe.commitAs(fx.ctx(), 'shadow', 'narrowed')).ok, true);
  });
});

describe('worker-isolated kits: an isolated provider learns which kit calls its port', () => {
  const PROBE_SOURCE = `
const saw = { create: 'not read', start: 'not read', events: [], guards: [] };
export default {
  manifest,
  create(handles) {
    const sink = handles.requirePort('sink@1');
    saw.create = handles.callerKitId();
    return {
      ports: {
        'probe@1': {
          async whoAmI() {
            return handles.callerKitId();
          },
          async whoAfterAwait() {
            await new Promise((resolve) => setTimeout(resolve, 5));
            return handles.callerKitId();
          },
          async ping(ctx) {
            await handles.storeFor(ctx).commit({ events: [{ type: 'probe.pinged', payload: {} }] });
            return true;
          },
          async seen() {
            return saw;
          },
          // Calls the in-process sink: the sink reads this kit, not the kit that called this one.
          async relay(ctx) {
            return { before: handles.callerKitId(), sink: await sink.caller(ctx), after: handles.callerKitId() };
          },
        },
      },
      start() {
        saw.start = handles.callerKitId();
      },
      guards: {
        'probe-check': async () => {
          saw.guards.push(handles.callerKitId());
          return { decision: 'allow' };
        },
      },
      events: {
        'probe.pinged': async () => {
          saw.events.push(handles.callerKitId());
        },
      },
    };
  },
};
`;
  interface WhoProbe {
    whoAmI(ctx: RuntimeContext): Promise<string | undefined>;
    whoAfterAwait(ctx: RuntimeContext): Promise<string | undefined>;
    ping(ctx: RuntimeContext): Promise<boolean>;
    seen(ctx: RuntimeContext): Promise<{ create: unknown; start: unknown; events: unknown[]; guards: unknown[] }>;
    relay(ctx: RuntimeContext): Promise<{ before: unknown; sink: unknown; after: unknown }>;
  }
  /** An in-process kit that only uses `probe@1`, and hands its handles to `capture`. */
  const consumer = (id: string, capture: (h: RuntimeHandles) => void): KitDefinition => ({
    manifest: kitManifest({ id, requires: ['probe@1'] }),
    create(handles) {
      capture(handles);
      return {};
    },
  });
  let fx: IsolateFixture;
  let a: RuntimeHandles;
  let b: RuntimeHandles;
  before(async () => {
    fx = await bootIsolatedProbe(PROBE_SOURCE, {
      extraKits: [consumer('kit-a', (h) => (a = h)), consumer('kit-b', (h) => (b = h))],
    });
  });
  after(async () => {
    await fx.close();
  });

  it('two in-process consumers each read as themselves, also with calls in flight at once', async () => {
    const ctx = fx.ctx();
    assert.equal(await a.requirePort<WhoProbe>('probe@1').whoAmI(ctx), 'kit-a');
    assert.equal(await b.requirePort<WhoProbe>('probe@1').whoAmI(ctx), 'kit-b');
    const both = await Promise.all([
      a.requirePort<WhoProbe>('probe@1').whoAfterAwait(ctx),
      b.requirePort<WhoProbe>('probe@1').whoAfterAwait(ctx),
      a.requirePort<WhoProbe>('probe@1').whoAfterAwait(ctx),
    ]);
    assert.deepEqual(both, ['kit-a', 'kit-b', 'kit-a']);
  });

  it("the host's own call to the port reads undefined", async () => {
    const raw = fx.kernel.requirePort<WhoProbe>('probe@1');
    assert.equal(await raw.whoAmI(fx.ctx()), undefined);
    assert.equal(await raw.whoAfterAwait(fx.ctx()), undefined);
  });

  it('the isolated kit reads undefined outside a call to its port: create, start, an event, a guard', async () => {
    const ctx = fx.ctx();
    // A kit's call commits the event; the delivery that runs the handler is not that call.
    await a.requirePort<WhoProbe>('probe@1').ping(ctx);
    await fx.kernel.drainEvents('tenant-a');
    assert.equal((await fx.kernel.runGuards('probe.check', ctx, {})).decision, 'allow');
    const saw = await fx.kernel.requirePort<WhoProbe>('probe@1').seen(ctx);
    assert.deepEqual(saw, { create: undefined, start: undefined, events: [undefined], guards: [undefined] });
  });

  it('an isolated consumer of an in-process provider reads as itself, and its own caller is kept around the call', async () => {
    assert.deepEqual(await a.requirePort<WhoProbe>('probe@1').relay(fx.ctx()), { before: 'kit-a', sink: 'probe', after: 'kit-a' });
    assert.deepEqual(await fx.kernel.requirePort<WhoProbe>('probe@1').relay(fx.ctx()), {
      before: undefined,
      sink: 'probe',
      after: undefined,
    });
  });
});

describe('worker-isolated kits: functions a kit passes to a port reach the provider as functions', () => {
  const PROBE_SOURCE = `
let held;
let releaseHeld;
export default {
  manifest,
  create(handles) {
    const hub = handles.requirePort('hub@1');
    const write = (ctx, id) =>
      handles.storeFor(ctx).commit({ writes: [{ kind: 'put', collection: 'probe_notes', id, data: {} }] }).then(
        () => 'written',
        (err) => err.code ?? String(err)
      );
    return {
      ports: {
        'probe@1': {
          async wire(ctx) {
            // A function as an argument of a call without a context...
            await hub.subscribe(async (first, value) => {
              if (typeof first === 'string') {
                if (first === 'in-guard') return write(held, 'from-guard');
                return { bare: first, caller: handles.callerKitId() };
              }
              // ...called with a context, which is issued to this kit: its store takes it.
              return { value, tenantId: first.tenantId, wrote: await write(first, 'from-callback-' + value), caller: handles.callerKitId() };
            });
            // ...and one inside a plain object, of a call with a context.
            await hub.register(ctx, { name: 'nested', options: { run: async (c, name) => 'ran ' + name + ' for ' + c.tenantId } });
            return true;
          },
          async fireVia(ctx) {
            const before = handles.callerKitId();
            const fired = await hub.fire(ctx, 'via');
            return { before, fired, after: handles.callerKitId() };
          },
          async hold(ctx) {
            held = ctx;
            await new Promise((resolve) => { releaseHeld = resolve; });
            return true;
          },
          async release() {
            releaseHeld?.();
            return true;
          },
          async has(ctx, id) {
            return (await handles.storeFor(ctx).get('probe_notes', id)) != null;
          },
          async echo(ctx, value) {
            return value;
          },
        },
      },
    };
  },
};
`;
  type Listener = (...args: unknown[]) => Promise<unknown>;
  interface Hub {
    subscribe(listener: Listener): void;
    register(ctx: RuntimeContext, spec: { name: string; options: { run: Listener } }): boolean;
    fire(ctx: RuntimeContext, value: string): Promise<unknown[]>;
    fireBare(ctx: RuntimeContext, value: string): Promise<unknown[]>;
    runNested(ctx: RuntimeContext): Promise<unknown>;
    fireWithFunction(ctx: RuntimeContext): Promise<string>;
  }
  interface CallbackProbe {
    wire(ctx: RuntimeContext): Promise<boolean>;
    fireVia(ctx: RuntimeContext): Promise<{ before: unknown; fired: unknown[]; after: unknown }>;
    hold(ctx: RuntimeContext): Promise<boolean>;
    release(ctx: RuntimeContext): Promise<boolean>;
    has(ctx: RuntimeContext, id: string): Promise<boolean>;
    echo(ctx: RuntimeContext, value: string): Promise<string>;
  }
  const guardSaw: unknown[] = [];
  /** In process: keeps the functions kits pass it, calls them, and calls them from its guard on `probe.check`. */
  const hubKit: KitDefinition = {
    manifest: kitManifest({
      id: 'hub',
      provides: ['hub@1'],
      contributes: [{ point: 'probe.check', kind: 'guard', stage: 'hub-check', phase: 'verify' }],
    }),
    contracts: { ports: [{ port: 'hub@1', kind: 'kit', capabilities: [] }] },
    create() {
      const listeners: Listener[] = [];
      let nested: Listener | undefined;
      const hub: Hub = {
        subscribe(listener) {
          assert.equal(typeof listener, 'function');
          listeners.push(listener);
        },
        register(_ctx, spec) {
          assert.equal(spec.name, 'nested');
          nested = spec.options.run;
          return true;
        },
        fire: (ctx, value) => Promise.all(listeners.map((l) => l(ctx, value))),
        fireBare: (_ctx, value) => Promise.all(listeners.map((l) => l(value))),
        runNested: async (ctx) => nested!(ctx, 'nested'),
        fireWithFunction: async (ctx) =>
          listeners[0]!(ctx, () => 'not data').then(
            () => 'called',
            (err: unknown) => (err as Error).name
          ),
      };
      return {
        ports: { 'hub@1': hub },
        guards: {
          'hub-check': async () => {
            for (const listener of listeners) guardSaw.push(await listener('in-guard'));
            return { decision: 'allow' };
          },
        },
      };
    },
  };
  let a!: RuntimeHandles;
  const kitA: KitDefinition = {
    manifest: kitManifest({ id: 'kit-a', requires: ['probe@1'] }),
    create(handles) {
      a = handles;
      return {};
    },
  };
  const callbackProbeManifest = kitManifest({
    id: 'probe',
    provides: ['probe@1'],
    requires: ['hub@1'],
    collections: [{ name: 'probe_notes', indexes: [] }],
  });
  let fx: IsolateFixture;
  let probe: CallbackProbe;
  let hub: Hub;
  before(async () => {
    // Keep the default 15s timeout on the shared fixture so parallel CPU saturation during suite
    // boot never causes false ISOLATE_TIMEOUT failures.
    fx = await bootIsolatedProbe(PROBE_SOURCE, {
      manifest: callbackProbeManifest,
      extraKits: [hubKit, kitA],
    });
    probe = fx.kernel.requirePort<CallbackProbe>('probe@1');
    hub = fx.kernel.requirePort<Hub>('hub@1');
    await probe.wire(fx.ctx());
  });
  after(async () => {
    await fx.close();
  });

  it('a function called with a context runs in the isolate with that context issued to the kit', async () => {
    const ctx = fx.ctx();
    assert.deepEqual(await hub.fire(ctx, 'v1'), [{ value: 'v1', tenantId: 'tenant-a', wrote: 'written', caller: undefined }]);
    assert.equal(await probe.has(ctx, 'from-callback-v1'), true);
    assert.equal(await hub.runNested(ctx), 'ran nested for tenant-a', 'a function inside a plain object crosses too');
  });

  it('a function called without a context gets its arguments, and its value comes back', async () => {
    assert.deepEqual(await hub.fireBare(fx.ctx(), 'v2'), [{ bare: 'v2', caller: undefined }]);
  });

  it('a function the provider calls while handling a call from the kit is not a call to its port', async () => {
    const seen = await a.requirePort<CallbackProbe>('probe@1').fireVia(fx.ctx());
    assert.deepEqual(seen, {
      before: 'kit-a',
      fired: [{ value: 'via', tenantId: 'tenant-a', wrote: 'written', caller: undefined }],
      after: 'kit-a',
    });
  });

  it("a function called during a guard's Phase 1 cannot write, even through a context held from another call", async () => {
    const ctx = fx.ctx();
    const holding = probe.hold(ctx);
    try {
      assert.equal((await fx.kernel.runGuards('probe.check', ctx, {})).decision, 'allow');
      assert.deepEqual(guardSaw, ['PHASE1_WRITE_FORBIDDEN']);
      assert.equal(await probe.has(ctx, 'from-guard'), false);
      // Outside the guard, the same function writes through that context.
      assert.deepEqual(await hub.fireBare(ctx, 'in-guard'), ['written']);
      assert.equal(await probe.has(ctx, 'from-guard'), true);
    } finally {
      await probe.release(ctx);
      await holding;
    }
  });

  it('a call whose arguments cannot be copied to the isolate fails at once, and the isolate keeps running', async () => {
    const shortTimeoutMs = 4_000;
    const isolated = await bootIsolatedProbe(PROBE_SOURCE, {
      manifest: callbackProbeManifest,
      extraKits: [hubKit, kitA],
      isolate: { callTimeoutMs: shortTimeoutMs },
    });
    try {
      const p = isolated.kernel.requirePort<CallbackProbe>('probe@1');
      const h = isolated.kernel.requirePort<Hub>('hub@1');
      await p.wire(isolated.ctx());
      assert.equal(await h.fireWithFunction(isolated.ctx()), 'DataCloneError');
      // Its timer would have stopped the isolate after the call timeout had it been left running.
      await new Promise((resolve) => setTimeout(resolve, shortTimeoutMs + 300));
      assert.equal(await p.echo(isolated.ctx(), 'still here'), 'still here');
    } finally {
      await isolated.close();
    }
  });
});

describe('worker-isolated kits: an isolated kit registers its own job kind and defers into it (jobs@1)', () => {
  const PROBE_SOURCE = `
const ran = [];
let token;
let foreign = 'not tried';
export default {
  manifest,
  create(handles) {
    const jobs = handles.requirePort('jobs@1');
    const settle = (promise) => promise.then(() => 'ok', (err) => err.code ?? String(err));
    return {
      ports: {
        'probe@1': {
          // Defers with the token it got back, a copy of the one the provider made.
          async defer(ctx, key) {
            return jobs.defer(ctx, token, { key, payload: { key } });
          },
          async deferInto(ctx, kind) {
            return settle(jobs.defer(ctx, { kind }, { key: 'forged', payload: {} }));
          },
          async releaseKind(ctx, kind) {
            return settle(jobs.release({ kind }));
          },
          async foreign() {
            return foreign;
          },
          async ran() {
            return ran;
          },
          async has(ctx, id) {
            return (await handles.storeFor(ctx).get('probe_notes', id)) != null;
          },
        },
      },
      async start() {
        token = await jobs.registerRunner('probe/work', async (ctx, job) => {
          ran.push({ key: job.key, payload: job.payload, tenantId: ctx.tenantId, actorId: ctx.actorId });
          // The runner's context is issued to the kit: its store takes it.
          await handles.storeFor(ctx).commit({ writes: [{ kind: 'put', collection: 'probe_notes', id: 'job-' + job.key, data: {} }] });
        });
        // A kind under another kit's id, while registration is still open.
        foreign = await settle(jobs.registerRunner('owner/stolen', async () => {}));
      },
      async stop() {
        await jobs.release(token).catch(() => undefined);
      },
    };
  },
};
`;
  interface JobsProbe {
    defer(ctx: RuntimeContext, key: string): Promise<{ jobId: string; deduplicated: boolean }>;
    deferInto(ctx: RuntimeContext, kind: string): Promise<string>;
    releaseKind(ctx: RuntimeContext, kind: string): Promise<string>;
    foreign(ctx: RuntimeContext): Promise<string>;
    ran(ctx: RuntimeContext): Promise<{ key: string; payload: unknown; tenantId: string; actorId?: string }[]>;
    has(ctx: RuntimeContext, id: string): Promise<boolean>;
  }
  interface Jobs {
    registerRunner(kind: string, runner: (ctx: RuntimeContext, job: unknown) => Promise<void>): { kind: string };
    defer(ctx: RuntimeContext, token: { kind: string }, input: { key: string; payload: unknown }): Promise<unknown>;
    release(token: { kind: string }): void;
  }
  let ownerRuns = 0;
  let owner!: RuntimeHandles;
  /** In process: registers `owner/work` when it starts. */
  const ownerKit: KitDefinition = {
    manifest: kitManifest({ id: 'owner', optional: ['jobs@1'] }),
    create(handles) {
      owner = handles;
      return {
        start() {
          handles.requirePort<Jobs>('jobs@1').registerRunner('owner/work', async () => void ownerRuns++);
        },
      };
    },
  };
  let fx: IsolateFixture;
  let probe: JobsProbe;
  before(async () => {
    const [tasksKit, workerPoolKit] = await Promise.all([
      loadKitDefinition('@neusym/kit-tasks', repoRoot),
      loadKitDefinition('@neusym/kit-worker-pool', repoRoot),
    ]);
    fx = await bootIsolatedProbe(PROBE_SOURCE, {
      manifest: kitManifest({
        id: 'probe',
        provides: ['probe@1'],
        optional: ['jobs@1'],
        collections: [{ name: 'probe_notes', indexes: [] }],
      }),
      extraKits: [tasksKit, workerPoolKit, ownerKit],
      grants: { contextIssuer: ['worker-pool'] },
    });
    probe = fx.kernel.requirePort<JobsProbe>('probe@1');
  });
  after(async () => {
    await fx.close();
  });

  it('registers from its start, defers with the token it got back, and its runner runs in the isolate', async () => {
    const ctx = fx.ctx();
    const deferred = await probe.defer(ctx, 'k1');
    assert.equal(deferred.deduplicated, false);
    const report = await fx.kernel.requirePort<{ runPending(): Promise<{ jobOutcomes?: { kind: string; outcome: string }[] }> }>('workers@1').runPending();
    assert.deepEqual(
      report.jobOutcomes?.map((o) => [o.kind, o.outcome]),
      [['probe/work', 'done']]
    );
    assert.deepEqual(await probe.ran(ctx), [{ key: 'k1', payload: { key: 'k1' }, tenantId: 'tenant-a', actorId: 'tester' }]);
    assert.equal(await probe.has(ctx, 'job-k1'), true);
  });

  it("cannot register under another kit's id, nor defer into or release another kit's kind", async () => {
    const ctx = fx.ctx();
    assert.equal(await probe.foreign(ctx), 'JOB_KIND_NOT_OWNED', 'refused when it tried from its start');
    assert.equal(await probe.deferInto(ctx, 'owner/work'), 'JOB_KIND_NOT_OWNED');
    assert.equal(await probe.releaseKind(ctx, 'owner/work'), 'JOB_KIND_NOT_OWNED');
    // Nor can an in-process kit defer into the isolated kit's kind, or the host.
    const ownerJobs = owner.requirePort<Jobs>('jobs@1');
    await assert.rejects(async () => ownerJobs.defer(ctx, { kind: 'probe/work' }, { key: 'forged', payload: {} }), {
      code: 'JOB_KIND_NOT_OWNED',
    });
    await assert.rejects(async () => fx.kernel.requirePort<Jobs>('jobs@1').defer(ctx, { kind: 'probe/work' }, { key: 'forged', payload: {} }), {
      code: 'JOB_KIND_NOT_OWNED',
    });
    await fx.kernel.requirePort<{ runPending(): Promise<unknown> }>('workers@1').runPending();
    assert.deepEqual((await probe.ran(ctx)).map((r) => r.key), ['k1']);
    assert.equal(ownerRuns, 0);
  });
});

describe('worker-isolated kits: a tool an isolated kit registers runs in the isolate, as that kit', () => {
  const PROBE_SOURCE = `
export default {
  manifest,
  create(handles) {
    const tools = handles.requirePort('tools@1');
    return {
      ports: {
        'probe@1': {
          async note(ctx, id) {
            await handles.storeFor(ctx).commit({ writes: [{ kind: 'put', collection: 'probe_notes', id, data: { text: 'noted ' + id } }] });
            return true;
          },
        },
      },
      async start() {
        await tools.registerTool({
          name: 'probe.read_note',
          description: 'Reads a note the probe kept.',
          effect: 'read',
          inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
          // The gateway hands the tool its context as env.ctx: it is issued to this kit, so its store takes it.
          execute: async (args, env) => {
            const doc = await handles.storeFor(env.ctx).get('probe_notes', args.id);
            return { data: { text: doc?.data.text ?? null, tenantId: env.ctx.tenantId, caller: handles.callerKitId() ?? null }, untrusted: false };
          },
        });
      },
    };
  },
};
`;
  interface ToolsLike {
    getTool(name: string): { registeredBy?: string } | undefined;
    invoke(ctx: RuntimeContext, request: { toolName: string; args: Record<string, unknown> }): Promise<{ status: string; data?: unknown }>;
  }
  let fx: IsolateFixture;
  before(async () => {
    const toolGateway = await loadKitDefinition('@neusym/kit-tool-gateway', repoRoot);
    fx = await bootIsolatedProbe(PROBE_SOURCE, {
      manifest: kitManifest({
        id: 'probe',
        provides: ['probe@1'],
        requires: ['tools@1'],
        collections: [{ name: 'probe_notes', indexes: [] }],
      }),
      extraKits: [toolGateway],
    });
  });
  after(async () => {
    await fx.close();
  });

  it("is registered as the isolated kit's, and runs with the call's context issued to it", async () => {
    const tools = fx.kernel.requirePort<ToolsLike>('tools@1');
    assert.equal(tools.getTool('probe.read_note')?.registeredBy, 'probe');
    const ctx = fx.ctx();
    await fx.kernel.requirePort<{ note(ctx: RuntimeContext, id: string): Promise<boolean> }>('probe@1').note(ctx, 'n1');
    const result = await tools.invoke(ctx, { toolName: 'probe.read_note', args: { id: 'n1' } });
    assert.equal(result.status, 'ok', JSON.stringify(result));
    assert.deepEqual(result.data, { text: 'noted n1', tenantId: 'tenant-a', caller: null });
  });
});

describe('worker-isolated kits: open spans end with their parent call and are capped', () => {
  const PROBE_SOURCE = `
let leakedCtx;
let leakedNestedCtx;
let backgroundResult;
// Set by the call after the one that leaked the spans: by then that call has ended and its spans were
// closed, so the timer's writes test what a leaked context can do afterwards, never during the call.
let armed = false;
export default {
  manifest,
  create(handles) {
    // Registered in create() so its callback runs with scopeToken === undefined.
    const timer = setInterval(async () => {
      if (!leakedCtx || !armed) return;
      const target = leakedCtx;
      const nested = leakedNestedCtx;
      leakedCtx = undefined;
      leakedNestedCtx = undefined;
      const tryWrite = async (c, id) => {
        try {
          await handles.storeFor(c).commit({ writes: [{ kind: 'put', collection: 'probe_notes', id, data: { escaped: true } }] });
          return 'WRITTEN';
        } catch (err) {
          return err.code ?? String(err);
        }
      };
      backgroundResult = {
        outer: await tryWrite(target, 'escaped-outer'),
        nested: await tryWrite(nested, 'escaped-nested'),
      };
    }, 10);
    return {
      stop() {
        clearInterval(timer);
      },
      ports: {
        'probe@1': {
          async leakSpans(ctx) {
            backgroundResult = undefined;
            armed = false;
            await new Promise((ready) => {
              void handles.withSpan(ctx, 'leaked-outer', async (outerSpan) => {
                leakedCtx = outerSpan.ctx;
                void handles.withSpan(outerSpan.ctx, 'leaked-nested', async (nestedSpan) => {
                  leakedNestedCtx = nestedSpan.ctx;
                  ready(undefined);
                  await new Promise(() => {});
                });
                await new Promise(() => {});
              });
            });
            return true;
          },
          async pollBackground(ctx) {
            armed = true;
            return {
              result: backgroundResult ?? null,
              hasOuter: (await handles.storeFor(ctx).get('probe_notes', 'escaped-outer')) != null,
              hasNested: (await handles.storeFor(ctx).get('probe_notes', 'escaped-nested')) != null,
            };
          },
          async spamSpans(ctx, count) {
            const opened = [];
            let firstError = null;
            for (let i = 0; i < count; i++) {
              try {
                await new Promise((resolve, reject) => {
                  void handles
                    .withSpan(ctx, 'spam-' + i, async () => {
                      opened.push(i);
                      resolve(undefined);
                      await new Promise(() => {});
                    })
                    .catch(reject);
                });
              } catch (err) {
                firstError = err.code ?? String(err);
                break;
              }
            }
            return { openedCount: opened.length, firstError };
          },
          async normalSpan(ctx) {
            return handles.withSpan(ctx, 'normal-after-cleanup', async () => 'ok');
          },
        },
      },
      guards: { 'probe-check': async () => ({ decision: 'allow' }) },
    };
  },
};
`;
  interface SpanLifetimeProbe {
    leakSpans(ctx: RuntimeContext): Promise<boolean>;
    pollBackground(ctx: RuntimeContext): Promise<{
      result: { outer: string; nested: string } | null;
      hasOuter: boolean;
      hasNested: boolean;
    }>;
    spamSpans(ctx: RuntimeContext, count: number): Promise<{ openedCount: number; firstError: string | null }>;
    normalSpan(ctx: RuntimeContext): Promise<string>;
  }
  const spans: SpanRecord[] = [];
  let fx: IsolateFixture;
  let probe: SpanLifetimeProbe;
  before(async () => {
    fx = await bootIsolatedProbe(PROBE_SOURCE, { spans });
    probe = fx.kernel.requirePort<SpanLifetimeProbe>('probe@1');
  });
  after(async () => {
    await fx.close();
  });

  it('automatically closes unclosed child and nested spans when the parent call finishes, revoking their call tokens', async () => {
    const ctx = fx.ctx();
    await probe.leakSpans(ctx);
    let polled = await probe.pollBackground(ctx);
    for (let i = 0; i < 40 && polled.result === null; i++) {
      await new Promise((r) => setTimeout(r, 15));
      polled = await probe.pollBackground(ctx);
    }
    assert.deepEqual(polled.result, { outer: 'CONTEXT_NOT_ISSUED', nested: 'CONTEXT_NOT_ISSUED' });
    assert.equal(polled.hasOuter, false);
    assert.equal(polled.hasNested, false);
    const names = spans.map((s) => s.name);
    assert.ok(names.includes('leaked-outer'), `expected leaked-outer span to be closed and recorded: ${JSON.stringify(names)}`);
    assert.ok(names.includes('leaked-nested'), `expected leaked-nested span to be closed and recorded: ${JSON.stringify(names)}`);
  });

  it('caps concurrent open spans per isolate and cleans them up when the call ends', async () => {
    const ctx = fx.ctx();
    const res = await probe.spamSpans(ctx, 270);
    assert.equal(res.openedCount, 256);
    assert.equal(res.firstError, 'ISOLATE_SPAN_LIMIT');
    // Once spamSpans returned, all 256 unclosed spans were closed automatically so new spans work.
    assert.equal(await probe.normalSpan(ctx), 'ok');
  });
});

describe('worker-isolated kits: handles.getPort reflects bound vs unbound optional ports', () => {
  const PROBE_SOURCE = `
export default {
  manifest,
  create(handles) {
    const atCreate = {
      missingDefined: handles.getPort('missing@1') !== undefined,
      lateDefined: handles.getPort('late@1') !== undefined,
      sinkDefined: handles.getPort('sink@1') !== undefined,
    };
    return {
      ports: {
        'probe@1': {
          async inspect(ctx) {
            const missing = handles.getPort('missing@1');
            const late = handles.getPort('late@1');
            let requireMissingCode = null;
            try {
              handles.requirePort('missing@1');
            } catch (err) {
              requireMissingCode = err.code ?? String(err);
            }
            return {
              atCreate,
              missingDefinedNow: missing !== undefined,
              lateDefinedNow: late !== undefined,
              lateReply: late ? await late.ping(ctx, 'hi') : null,
              requireMissingCode,
            };
          },
        },
      },
      guards: { 'probe-check': async () => ({ decision: 'allow' }) },
    };
  },
};
`;
  interface OptionalPortProbe {
    inspect(ctx: RuntimeContext): Promise<{
      atCreate: { missingDefined: boolean; lateDefined: boolean; sinkDefined: boolean };
      missingDefinedNow: boolean;
      lateDefinedNow: boolean;
      lateReply: string | null;
      requireMissingCode: string | null;
    }>;
  }
  const lateProvider: KitDefinition = {
    // Requiring `probe@1` forces `orderKitsByRequiredPorts` to instantiate `probe` before `late`.
    manifest: kitManifest({ id: 'late', provides: ['late@1'], requires: ['probe@1'] }),
    contracts: {
      ports: [
        { port: 'late@1', kind: 'kit', capabilities: [] },
        { port: 'missing@1', kind: 'kit', capabilities: [] },
      ],
    },
    create() {
      return {
        ports: {
          'late@1': {
            async ping(ctx: RuntimeContext, msg: string) {
              return `${ctx.tenantId}:${msg}`;
            },
          },
        },
      };
    },
  };
  let fx: IsolateFixture;
  let probe: OptionalPortProbe;
  before(async () => {
    fx = await bootIsolatedProbe(PROBE_SOURCE, {
      manifest: kitManifest({
        id: 'probe',
        provides: ['probe@1'],
        requires: ['sink@1'],
        optional: ['missing@1', 'late@1'],
        contributes: [{ point: 'probe.check', kind: 'guard', stage: 'probe-check', phase: 'verify' }],
      }),
      extraKits: [lateProvider],
    });
    probe = fx.kernel.requirePort<OptionalPortProbe>('probe@1');
  });
  after(async () => {
    await fx.close();
  });

  it('returns undefined for unbound optional ports and syncs late-bound optional ports at start even without a start() hook', async () => {
    const info = await probe.inspect(fx.ctx());
    assert.deepEqual(info.atCreate, {
      missingDefined: false,
      lateDefined: false,
      sinkDefined: true,
    });
    assert.equal(info.missingDefinedNow, false);
    assert.equal(info.lateDefinedNow, true);
    assert.equal(info.lateReply, 'tenant-a:hi');
    assert.equal(info.requireMissingCode, 'PORT_UNAVAILABLE');
  });
});

describe('worker-isolated kits: zero-arg and non-context-first port methods', () => {
  const PROBE_SOURCE = `
export default {
  manifest,
  create(handles) {
    const peer = handles.requirePort('peer@1');
    return {
      ports: {
        'probe@1': {
          async zeroArgs(...args) {
            return { argc: args.length, caller: handles.callerKitId() ?? null };
          },
          async register(def, tag) {
            return { def, tag, caller: handles.callerKitId() ?? null };
          },
          async withCtx(ctx, value) {
            return { tenantId: ctx.tenantId, value, caller: handles.callerKitId() ?? null };
          },
          async callPeerZeroArgs() {
            return peer.zeroArgCount();
          },
        },
      },
      guards: { 'probe-check': async () => ({ decision: 'allow' }) },
    };
  },
};
`;
  interface NonCtxProbe {
    zeroArgs(): Promise<{ argc: number; caller: string | null }>;
    register(def: { name: string; count: number }, tag: string): Promise<{ def: { name: string; count: number }; tag: string; caller: string | null }>;
    withCtx(ctx: RuntimeContext, value: string): Promise<{ tenantId: string; value: string; caller: string | null }>;
    callPeerZeroArgs(): Promise<number>;
  }
  let consumerHandles!: RuntimeHandles;
  const peerKit: KitDefinition = {
    manifest: kitManifest({ id: 'peer', provides: ['peer@1'] }),
    contracts: { ports: [{ port: 'peer@1', kind: 'kit', capabilities: [] }] },
    create() {
      return {
        ports: {
          'peer@1': {
            async zeroArgCount(...args: unknown[]) {
              return args.length;
            },
          },
        },
      };
    },
  };
  const consumerKit: KitDefinition = {
    manifest: kitManifest({ id: 'consumer', requires: ['probe@1'] }),
    create(handles) {
      consumerHandles = handles;
      return {};
    },
  };
  let fx: IsolateFixture;
  let probe: NonCtxProbe;
  before(async () => {
    fx = await bootIsolatedProbe(PROBE_SOURCE, {
      manifest: kitManifest({
        id: 'probe',
        provides: ['probe@1'],
        requires: ['sink@1', 'peer@1'],
        contributes: [{ point: 'probe.check', kind: 'guard', stage: 'probe-check', phase: 'verify' }],
      }),
      extraKits: [peerKit, consumerKit],
    });
    probe = fx.kernel.requirePort<NonCtxProbe>('probe@1');
  });
  after(async () => {
    await fx.close();
  });

  it('invokes zero-arg and non-context-first methods without hydrating or corrupting arguments', async () => {
    assert.deepEqual(await probe.zeroArgs(), { argc: 0, caller: null });
    assert.deepEqual(await probe.register({ name: 'my-tool', count: 3 }, 'v1'), {
      def: { name: 'my-tool', count: 3 },
      tag: 'v1',
      caller: null,
    });
    assert.deepEqual(await probe.withCtx(fx.ctx(), 'hello'), {
      tenantId: 'tenant-a',
      value: 'hello',
      caller: null,
    });
    // Also works when called through another kit's facade, preserving callerKitId.
    const consumerProbe = consumerHandles.requirePort<NonCtxProbe>('probe@1');
    assert.deepEqual(await consumerProbe.zeroArgs(), { argc: 0, caller: 'consumer' });
    assert.deepEqual(await consumerProbe.register({ name: 'kit-tool', count: 1 }, 'v2'), {
      def: { name: 'kit-tool', count: 1 },
      tag: 'v2',
      caller: 'consumer',
    });
    // Outbound zero-arg call from the isolated kit preserves 0 arguments (no trailing undefined).
    assert.equal(await probe.callPeerZeroArgs(), 0);
  });
});
