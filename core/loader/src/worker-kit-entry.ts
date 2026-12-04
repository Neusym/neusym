import { AsyncLocalStorage } from 'node:async_hooks';
import Module, { register } from 'node:module';
import { sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parentPort, workerData } from 'node:worker_threads';
import { stableJson } from '@neusym/sdk';
import type {
  ContextItem,
  GuardVote,
  KitDefinition,
  KitInstance,
  KitManifest,
  QueryByIndex,
  RuntimeContext,
  RuntimeHandles,
  StoredEvent,
  TenantCommitRequest,
} from '@neusym/sdk';
import { errorForCrossing, errorFromCrossing } from './worker-kit-errors.js';

interface WorkerInitData {
  readonly entryPath: string;
  readonly manifest: KitManifest;
  readonly config: Record<string, unknown>;
  readonly deployment: RuntimeHandles['deployment'];
  /**
   * Real paths of the directories the kit may load files from: its own package and the packages it
   * depends on, transitively (computed by the host before the worker starts).
   */
  readonly packageRoots: readonly string[];
  /** Declared ports already bound on the host when the isolate starts; refreshed at `start()`. */
  readonly boundPorts: readonly string[];
  readonly idNonce: string;
}

const init = workerData as WorkerInitData;
let boundPorts = new Set<string>(init.boundPorts);

/**
 * Minimal allowlist of pure-data / utility Node built-in modules permitted inside a worker isolate.
 * Every other `node:` or bare built-in specifier — including underscore-prefixed internal modules
 * (`node:_http_client`, `node:_tls_wrap`, `node:_http_server`, ...), `node:domain`, `node:sea`,
 * and any future capability built-ins — is denied by default.
 */
const ALLOWED_BUILTIN_MODULES = [
  'assert',
  'assert/strict',
  'buffer',
  'events',
  'path',
  'path/posix',
  'path/win32',
  'querystring',
  'stream',
  'stream/consumers',
  'stream/promises',
  'stream/web',
  'string_decoder',
  'timers',
  'timers/promises',
  'url',
  'util',
  'util/types',
  'zlib',
] as const;
const ALLOWED_BUILTINS = new Set<string>(ALLOWED_BUILTIN_MODULES);

function normalizeBuiltinName(specifier: string): string {
  return specifier.startsWith('node:') ? specifier.slice(5) : specifier;
}

function isInsidePackageRoots(path: string): boolean {
  return init.packageRoots.some((root) => path === root || path.startsWith(root + sep));
}

function importForbidden(specifier: string, why: string): Error {
  return Object.assign(new Error(`Worker isolate forbids loading "${specifier}": ${why}.`), {
    code: 'ISOLATE_IMPORT_FORBIDDEN',
  });
}

// Register ESM module resolution firewall inside this Worker isolate BEFORE importing untrusted code.
// The specifier is checked, and so is what it resolves to: a `package.json` `imports` entry
// (`#fs` -> `node:fs`), a symlink, or an absolute path can lead anywhere, so only an allow-listed
// pure built-in or a file inside the kit's own package or a package it depends on loads (no `data:`
// code either).
const RESOLVE_HOOK_SOURCE = `
import { isBuiltin } from 'node:module';
import { sep } from 'node:path';
import { fileURLToPath } from 'node:url';
let ALLOWED = new Set();
let ROOTS = [];
export function initialize(data) {
  ALLOWED = new Set(data.allowed);
  ROOTS = data.roots;
}
function refuse(specifier, why) {
  const err = new Error('Worker isolate forbids loading "' + specifier + '": ' + why + '.');
  err.code = 'ISOLATE_IMPORT_FORBIDDEN';
  throw err;
}
function builtinName(specifier) {
  return specifier.startsWith('node:') ? specifier.slice(5) : specifier;
}
export async function resolve(specifier, context, nextResolve) {
  if (specifier.startsWith('node:') || isBuiltin(specifier)) {
    if (!ALLOWED.has(builtinName(specifier))) refuse(specifier, 'it is not an allow-listed built-in module');
  }
  const resolved = await nextResolve(specifier, context);
  const url = resolved.url;
  if (url.startsWith('node:')) {
    if (!ALLOWED.has(builtinName(url))) refuse(specifier, 'it resolves to the disallowed built-in module ' + url);
    return resolved;
  }
  if (!url.startsWith('file:')) refuse(specifier, 'only files and allow-listed built-in modules load in an isolate');
  const path = fileURLToPath(url);
  if (!ROOTS.some((root) => path === root || path.startsWith(root + sep))) {
    refuse(specifier, 'it resolves outside the kit and the packages it depends on');
  }
  return resolved;
}
`;
register(`data:text/javascript,${encodeURIComponent(RESOLVE_HOOK_SOURCE)}`, {
  data: { allowed: [...ALLOWED_BUILTIN_MODULES], roots: [...init.packageRoots] },
});

// Block CommonJS require() of any non-allow-listed built-in module as well, by name and by what the
// name resolves to, and confine the files CommonJS reads to the same package roots. The loader's own
// functions are pinned, so kit code cannot swap in a resolver that answers this check one way and
// the load another, register loader hooks of its own, or read a file through an extension handler.
interface CjsLoader {
  _load(request: string, parent: unknown, isMain: boolean): unknown;
  _resolveFilename(request: string, parent: unknown, isMain: boolean): string;
  _extensions: Record<string, (module: unknown, filename: string) => unknown>;
  isBuiltin(name: string): boolean;
}
const cjs = Module as unknown as CjsLoader;
const origLoad = cjs._load;
const origResolveFilename = cjs._resolveFilename;
const pin = (target: object, key: string, value: unknown): void => {
  Object.defineProperty(target, key, { value, writable: false, configurable: false, enumerable: true });
};
function assertRequireAllowed(request: string, parent: unknown, isMain: boolean): void {
  if (request.startsWith('node:') || cjs.isBuiltin(request)) {
    if (!ALLOWED_BUILTINS.has(normalizeBuiltinName(request))) {
      throw importForbidden(request, 'it is not an allow-listed built-in module');
    }
  }
  const filename = origResolveFilename.call(Module, request, parent, isMain);
  if (filename.startsWith('node:') || cjs.isBuiltin(filename)) {
    if (!ALLOWED_BUILTINS.has(normalizeBuiltinName(filename))) {
      throw importForbidden(request, `it resolves to the disallowed built-in module ${filename}`);
    }
    return;
  }
  if (!isInsidePackageRoots(filename)) {
    throw importForbidden(request, 'it resolves outside the kit and the packages it depends on');
  }
}
pin(Module, '_load', function patchedLoad(this: unknown, request: string, parent: unknown, isMain: boolean): unknown {
  assertRequireAllowed(request, parent, isMain);
  return origLoad.call(this, request, parent, isMain);
});
for (const key of ['_resolveFilename', '_findPath', '_nodeModulePaths', '_resolveLookupPaths']) {
  pin(Module, key, (Module as unknown as Record<string, unknown>)[key]);
}
const confinedExtensions: Record<string, (module: unknown, filename: string) => unknown> = Object.create(null);
for (const [ext, handler] of Object.entries(cjs._extensions)) {
  confinedExtensions[ext] = (module: unknown, filename: string) => {
    if (!isInsidePackageRoots(filename)) throw importForbidden(filename, 'it is outside the kit and the packages it depends on');
    return handler(module, filename);
  };
}
pin(Module, '_extensions', Object.freeze(confinedExtensions));
for (const key of ['register', 'registerHooks']) {
  if (key in Module) {
    pin(Module, key, () => {
      throw importForbidden('node:module', `${key}() would let kit code resolve modules before the isolate's checks`);
    });
  }
}

// Strip ambient environment secrets & network/process escape globals inside the isolate (the host
// starts the worker with an empty environment too)
for (const key of Object.keys(process.env)) {
  delete process.env[key];
}
const denyCapability = (cap: string) => () => {
  throw Object.assign(new Error(`Worker isolate forbids ambient capability "${cap}".`), {
    code: 'ISOLATE_CAPABILITY_DENIED',
  });
};
for (const capName of ['fetch', 'WebSocket', 'EventSource', 'XMLHttpRequest']) {
  Reflect.set(globalThis, capName, denyCapability(capName));
}
// The isolate may not signal or stop the host process (`kill` takes any pid; `abort` ends the whole
// process), load native code or internal bindings, read a file into its environment (`loadEnvFile`),
// inspect live worker handles (such as `parentPort` via `_getActiveHandles`), intercept uncaught
// exceptions, or read the process's real environment and command line (`report`, which an empty
// `process.env` does not cover).
for (const key of [
  'dlopen',
  'binding',
  '_linkedBinding',
  'getBuiltinModule',
  'kill',
  '_kill',
  'abort',
  'chdir',
  'loadEnvFile',
  'execve',
  '_debugProcess',
  '_debugEnd',
  '_startProfilerIdleNotifier',
  '_stopProfilerIdleNotifier',
  '_getActiveHandles',
  '_getActiveRequests',
  'getActiveResourcesInfo',
  'setUncaughtExceptionCaptureCallback',
  'hasUncaughtExceptionCaptureCallback',
  'openStdin',
  '_rawDebug',
]) {
  if (key in process) pin(process, key, denyCapability(`process.${key}`));
}
for (const key of ['report', 'moduleLoadList']) {
  if (key in process) {
    Object.defineProperty(process, key, { get: denyCapability(`process.${key}`), configurable: false, enumerable: true });
  }
}
// Node's PromiseRejectCallback reads `process.domain` internally, so pin it to `null` (immutable)
// rather than a throwing getter; `node:domain` itself is already excluded from the built-in allowlist.
if ('domain' in process) pin(process, 'domain', null);
// Kit code may not end its thread either (`exit` with code 0 would look like a clean stop). The thread's
// own fatal-error path still may: an uncaught error ends the worker, which the host sees as a crash.
let failingFatally = false;
const fatalException = (process as unknown as { _fatalException: (...args: unknown[]) => unknown })._fatalException;
pin(process, '_fatalException', function onFatalException(...args: unknown[]): unknown {
  failingFatally = true;
  return fatalException.apply(process, args);
});
for (const key of ['exit', 'reallyExit'] as const) {
  const original = (process as unknown as Record<string, (...args: unknown[]) => unknown>)[key]!;
  pin(process, key, function exitOnlyWhenFailing(...args: unknown[]): unknown {
    if (failingFatally) return original.apply(process, args);
    return denyCapability(`process.${key}`)();
  });
}

interface SerializedCtxMeta {
  readonly callToken: string;
  readonly tenantId: string;
  readonly traceId: string;
  readonly actorId?: string;
  readonly taskId?: string;
  readonly runId?: string;
  readonly sessionId?: string;
  readonly spanId?: string;
  readonly parentSpanId?: string;
  readonly causationId?: string;
  readonly eventDepth?: number;
  readonly mode?: RuntimeContext['mode'];
  readonly capture?: RuntimeContext['capture'];
  readonly level: RuntimeContext['level'];
}

const port = parentPort!;

/** The host clock as of the last message from the host (each one carries a reading). */
let hostClock: { nowMs: number; nowIso: string } = { nowMs: 0, nowIso: '1970-01-01T00:00:00.000Z' };
function takeClock(msg: Record<string, unknown>): void {
  const reading = msg.clock as { nowMs?: unknown; nowIso?: unknown } | undefined;
  if (typeof reading?.nowMs === 'number' && typeof reading.nowIso === 'string') {
    hostClock = { nowMs: reading.nowMs, nowIso: reading.nowIso };
  }
}

/** Ids made in this worker (`ids.next`, `ctx.nextId`): a nonce the host chose for it, then a counter. */
let nextIdSeq = 0;
function nextIsolateId(prefix: string): string {
  return `${prefix}_${init.idNonce}${(++nextIdSeq).toString(36)}`;
}

let nextW2hId = 1;
const pendingW2h = new Map<
  number,
  { resolve: (val: unknown) => void; reject: (err: Error) => void }
>();

/**
 * The token of the host call being handled, across awaits. Every call back to the host names it
 * (`scopeToken`), so the host runs the call back in the guard phase and delivery depth that call came
 * from, whichever context the kit passes. Work outside any call (create, start, stop, and timers they
 * set) names none.
 */
const callScope = new AsyncLocalStorage<string>();

/**
 * The kit whose call to one of this kit's ports is being handled, across awaits (`handles.callerKitId`).
 * Only a port call from the host enters it, with the id the host read from the kernel's frame for that
 * call. It is private to this module, and kit code cannot load `node:async_hooks`, so the kit cannot
 * enter it with an id of its choosing.
 */
const portCaller = new AsyncLocalStorage<string>();

function callHost(op: string, payload: Record<string, unknown>): Promise<unknown> {
  const rpcId = nextW2hId++;
  const scopeToken = callScope.getStore();
  return new Promise((resolvePromise, rejectPromise) => {
    pendingW2h.set(rpcId, { resolve: resolvePromise, reject: rejectPromise });
    port.postMessage({ dir: 'w2h', rpcId, op, ...(scopeToken !== undefined ? { scopeToken } : {}), ...payload });
  });
}

/**
 * A context the host issued for a call carries an opaque, empty handle under this symbol, so a copy of
 * it (`{ ...ctx, runId }`) still names its call. The call token the handle stands for is kept in a
 * WeakMap only this module holds (read through methods taken before kit code loads), never on the
 * context: a kit cannot read a token off a context or make up a handle. What a token allows is
 * decided on the host, which accepts it only from this isolate and only while its call is in flight.
 */
const ISSUED: unique symbol = Symbol('neusym.worker.issued');
type WorkerBoundCtx = RuntimeContext & { readonly [ISSUED]: object };
const tokensByHandle = new WeakMap<object, string>();
const weakMapGet = Function.prototype.call.bind(WeakMap.prototype.get) as (map: WeakMap<object, string>, key: object) => string | undefined;
const weakMapSet = Function.prototype.call.bind(WeakMap.prototype.set) as (map: WeakMap<object, string>, key: object, value: string) => void;

function hydrateWorkerContext(meta: SerializedCtxMeta): WorkerBoundCtx {
  const handle = Object.freeze(Object.create(null) as object);
  weakMapSet(tokensByHandle, handle, meta.callToken);
  return {
    tenantId: meta.tenantId,
    traceId: meta.traceId,
    ...(meta.actorId !== undefined ? { actorId: meta.actorId } : {}),
    ...(meta.taskId !== undefined ? { taskId: meta.taskId } : {}),
    ...(meta.runId !== undefined ? { runId: meta.runId } : {}),
    ...(meta.sessionId !== undefined ? { sessionId: meta.sessionId } : {}),
    ...(meta.spanId !== undefined ? { spanId: meta.spanId } : {}),
    ...(meta.parentSpanId !== undefined ? { parentSpanId: meta.parentSpanId } : {}),
    ...(meta.causationId !== undefined ? { causationId: meta.causationId } : {}),
    ...(meta.eventDepth !== undefined ? { eventDepth: meta.eventDepth } : {}),
    mode: meta.mode ?? 'live',
    capture: meta.capture ?? 'content',
    level: meta.level,
    nowMs: () => hostClock.nowMs,
    nowIso: () => hostClock.nowIso,
    nextId: (prefix = 'wk') => nextIsolateId(prefix),
    sleep: (ms: number) => new Promise((r) => setTimeout(r, ms)),
    [ISSUED]: handle,
  };
}

/** The call token of a context the host issued (or a copy of one); `undefined` for anything else. */
function issuedToken(ctx: unknown): string | undefined {
  if (ctx === null || typeof ctx !== 'object') return undefined;
  const handle = (ctx as Partial<WorkerBoundCtx>)[ISSUED];
  return handle !== null && typeof handle === 'object' ? weakMapGet(tokensByHandle, handle) : undefined;
}

function tokenOf(ctx: RuntimeContext): string {
  const tok = issuedToken(ctx);
  if (!tok) {
    throw Object.assign(new Error('Worker kit passed an unissued context.'), { code: 'CONTEXT_NOT_ISSUED' });
  }
  return tok;
}

/** The context fields a call back carries from the copy the kit passed (see `narrowedContext` on the host). */
const PASSED_CONTEXT_FIELDS = [
  'traceId',
  'runId',
  'taskId',
  'sessionId',
  'spanId',
  'parentSpanId',
  'mode',
  'capture',
] as const;

/**
 * What a call back sends for the context the kit passed (an issued one or a copy): the token of the call
 * it names, and the fields the kit may change on its copy, read once as plain values. The host applies
 * them to the context it issued by the kernel's rules for a copy: a narrowing of the mode or capture
 * (live work moved to shadow) holds there too, a widening is refused. The tenant and actor are not
 * sent: the host keeps the issued ones, whatever the copy says.
 */
function passedContext(ctx: RuntimeContext): { readonly callToken: string; readonly ctxFields: Record<string, unknown> } {
  const callToken = tokenOf(ctx);
  const ctxFields: Record<string, unknown> = {};
  for (const key of PASSED_CONTEXT_FIELDS) {
    const value: unknown = (ctx as unknown as Record<string, unknown>)[key];
    if (typeof value === 'string') ctxFields[key] = value;
    else if (value !== undefined) ctxFields[key] = String(value);
  }
  return { callToken, ctxFields };
}

/**
 * Functions the kit passed to the ports it calls, by id. A function cannot be copied to the host, so
 * it crosses as `null` and a reference to its place in the arguments (`withCallbacks`), and the host
 * gives the provider a stand-in that calls it back here (`kind: 'callback'`). An entry is dropped
 * when the host no longer holds that stand-in (`h2w_release`).
 */
const callbacks = new Map<number, (...args: unknown[]) => unknown>();
let nextCallbackId = 1;

/** How many levels of plain objects or arrays inside an argument a function is looked for (the host checks the same). */
const MAX_CALLBACK_DEPTH = 8;

interface CallbackRef {
  /** The argument's index, then the keys down to the function. */
  readonly path: readonly (string | number)[];
  readonly id: number;
}

/**
 * `value` as it crosses to the host: each function in it (the value itself, or one inside a plain
 * object or an array, up to `MAX_CALLBACK_DEPTH` levels down) kept in `callbacks` under a fresh id
 * and replaced by `null`, with its place added to `refs`. What holds a function is copied; the kit's
 * own objects are left as they are. Anything else (a class instance, a function further down) is
 * left to the structured clone, which refuses a function.
 */
function stripFunctions(
  value: unknown,
  path: readonly (string | number)[],
  refs: CallbackRef[],
  onPath: Set<object>,
  depth: number
): unknown {
  if (typeof value === 'function') {
    const id = nextCallbackId++;
    callbacks.set(id, value as (...args: unknown[]) => unknown);
    refs.push({ path, id });
    return null;
  }
  if (value === null || typeof value !== 'object' || onPath.has(value) || depth >= MAX_CALLBACK_DEPTH) return value;
  const array = Array.isArray(value);
  const proto: unknown = Object.getPrototypeOf(value);
  if (!array && proto !== Object.prototype && proto !== null) return value;
  onPath.add(value);
  let copy: Record<string, unknown> | unknown[] | undefined;
  for (const key of Object.keys(value)) {
    const item: unknown = (value as Record<string, unknown>)[key];
    const crossed = stripFunctions(item, [...path, array ? Number(key) : key], refs, onPath, depth + 1);
    if (crossed !== item) {
      copy ??= array ? [...(value as unknown[])] : { ...(value as Record<string, unknown>) };
      (copy as Record<string, unknown>)[key] = crossed;
    }
  }
  onPath.delete(value);
  return copy ?? value;
}

/** A port call's arguments as they cross to the host, with a reference to each function in them. */
function withCallbacks(args: readonly unknown[]): { readonly args: unknown[]; readonly callbacks?: readonly CallbackRef[] } {
  const refs: CallbackRef[] = [];
  const crossed = args.map((arg, index) => stripFunctions(arg, [index], refs, new Set(), 0));
  return refs.length > 0 ? { args: crossed, callbacks: refs } : { args: [...args] };
}

function createPortProxy(portSpec: string): unknown {
  return new Proxy(Object.create(null) as Record<string, unknown>, {
    get(_target, prop) {
      if (typeof prop !== 'string' || prop === 'then') return undefined;
      return async (...allArgs: unknown[]) => {
        // A first argument that claims to be an issued context must be one; anything else is passed
        // on as it is (the host's port facade still refuses a made-up context).
        const firstArg = allArgs[0];
        if (allArgs.length > 0 && firstArg !== null && typeof firstArg === 'object' && ISSUED in firstArg) {
          return callHost('port.call', {
            port: portSpec,
            member: prop,
            ...passedContext(firstArg as unknown as RuntimeContext),
            hasCtxFirst: true,
            ...withCallbacks(allArgs.slice(1)),
          });
        }
        return callHost('port.call', {
          port: portSpec,
          member: prop,
          hasCtxFirst: false,
          ...withCallbacks(allArgs),
        });
      };
    },
  });
}

let kitInstance: KitInstance | undefined;

async function bootstrapWorkerKit(): Promise<{
  readonly portMethods: Readonly<Record<string, readonly string[]>>;
  readonly guards: readonly string[];
  readonly collectors: readonly string[];
  readonly filters: readonly string[];
  readonly events: readonly string[];
  readonly hasStart: boolean;
  readonly hasStop: boolean;
}> {
  const mod = (await import(pathToFileURL(init.entryPath).href)) as { default?: KitDefinition };
  const def = mod.default;
  if (!def || typeof def.create !== 'function') {
    throw new Error(`Isolated kit module "${init.entryPath}" must default-export a KitDefinition.`);
  }
  if (stableJson(def.manifest) !== stableJson(init.manifest)) {
    throw Object.assign(
      new Error(`Isolated kit "${init.manifest.id}" exported manifest does not match its kit.json on disk.`),
      { code: 'PACKAGE_MANIFEST_MISMATCH' }
    );
  }

  const declaredPorts = new Set([
    ...init.manifest.requires,
    ...init.manifest.optional,
    ...init.manifest.provides,
  ]);

  const handles: RuntimeHandles = {
    storeFor(ctx: RuntimeContext) {
      // The context as passed now: a store handle keeps working in the mode it was made in.
      const passed = passedContext(ctx);
      return {
        tenantId: ctx.tenantId,
        get: (collection: string, id: string) =>
          callHost('store.get', { ...passed, collection, id }) as Promise<never>,
        query: (collection: string, filter: QueryByIndex) =>
          callHost('store.query', { ...passed, collection, filter }) as Promise<never>,
        getFenceEpoch: (scope: string) =>
          callHost('store.getFenceEpoch', { ...passed, scope }) as Promise<number>,
        getRecoveryMode: () =>
          callHost('store.getRecoveryMode', { ...passed }) as Promise<'normal' | 'restore'>,
        commit: (request: TenantCommitRequest) =>
          callHost('store.commit', { ...passed, request }) as Promise<never>,
        acquireFence: (scope: string) =>
          callHost('store.acquireFence', { ...passed, scope }) as Promise<number>,
      };
    },
    systemStore: undefined,
    clock: {
      nowMs: () => hostClock.nowMs,
      nowIso: () => hostClock.nowIso,
    },
    deployment: init.deployment,
    ids: {
      next: (prefix = 'id') => nextIsolateId(prefix),
    },
    getPort<T = unknown>(portSpec: string): T | undefined {
      if (!declaredPorts.has(portSpec)) {
        throw new Error(`Kit "${init.manifest.id}" asked for undeclared port "${portSpec}".`);
      }
      if (!boundPorts.has(portSpec)) return undefined;
      return createPortProxy(portSpec) as T;
    },
    requirePort<T = unknown>(portSpec: string): T {
      if (!declaredPorts.has(portSpec)) {
        throw new Error(`Kit "${init.manifest.id}" asked for undeclared port "${portSpec}".`);
      }
      if (!boundPorts.has(portSpec)) {
        throw Object.assign(new Error(`Port "${portSpec}" is not bound.`), { code: 'PORT_UNAVAILABLE' });
      }
      return createPortProxy(portSpec) as T;
    },
    callerKitId: () => portCaller.getStore(),
    runGuards: async () => {
      throw new Error('Worker isolate kits cannot run host guard points directly.');
    },
    runIntercepts: async () => {
      throw new Error('Worker isolate kits cannot run host intercept points directly.');
    },
    runContextPipeline: async () => {
      throw new Error('Worker isolate kits cannot run host context pipelines directly.');
    },
    runContextFilters: async () => {
      throw new Error('Worker isolate kits cannot run host context filters directly.');
    },
    // The host opens and records the span; the work runs here, with the span's context issued to it.
    withSpan: async (ctx, name, fn, attributes) => {
      const opened = (await callHost('span.open', {
        ...passedContext(ctx),
        name,
        ...(attributes !== undefined ? { attributes } : {}),
      })) as { readonly spanToken: string; readonly spanId: string; readonly ctxMeta: SerializedCtxMeta };
      const tell = (op: string, payload: Record<string, unknown>): void => {
        callHost(op, { spanToken: opened.spanToken, ...payload }).catch(() => undefined);
      };
      let outcome: Record<string, unknown> = { ok: true };
      try {
        return await fn({
          ctx: hydrateWorkerContext(opened.ctxMeta),
          spanId: opened.spanId,
          setAttributes: (attrs) => tell('span.attrs', { attributes: attrs }),
          setError: (code) => tell('span.error', { code }),
        });
      } catch (err) {
        const code = (err as { code?: unknown } | null)?.code;
        outcome = {
          ok: false,
          message: err instanceof Error ? err.message : String(err),
          ...(typeof code === 'string' ? { code } : {}),
        };
        throw err;
      } finally {
        await callHost('span.close', { spanToken: opened.spanToken, ...outcome }).catch(() => undefined);
      }
    },
  };

  kitInstance = await def.create(handles, init.config);

  const portMethods: Record<string, string[]> = {};
  for (const [portSpec, impl] of Object.entries(kitInstance.ports ?? {})) {
    if (impl && typeof impl === 'object') {
      const names: string[] = [];
      for (let proto: object | null = impl; proto && proto !== Object.prototype; proto = Object.getPrototypeOf(proto)) {
        for (const k of Object.getOwnPropertyNames(proto)) {
          if (k !== 'constructor' && typeof (impl as Record<string, unknown>)[k] === 'function' && !names.includes(k)) {
            names.push(k);
          }
        }
      }
      portMethods[portSpec] = names;
    }
  }

  return {
    portMethods,
    guards: Object.keys(kitInstance.guards ?? {}),
    collectors: Object.keys(kitInstance.collectors ?? {}),
    filters: Object.keys(kitInstance.filters ?? {}),
    events: Object.keys(kitInstance.events ?? {}),
    hasStart: typeof kitInstance.start === 'function',
    hasStop: typeof kitInstance.stop === 'function',
  };
}

port.on('message', async (msg: Record<string, unknown>) => {
  takeClock(msg);
  if (msg.dir === 'w2h_reply') {
    const entry = pendingW2h.get(msg.rpcId as number);
    if (!entry) return;
    pendingW2h.delete(msg.rpcId as number);
    if (msg.ok) {
      entry.resolve(msg.result);
    } else {
      // Rebuilt as the SDK's class where it is one: a kit's `err instanceof StoreError` holds here too.
      entry.reject(errorFromCrossing(msg, 'Host RPC error'));
    }
    return;
  }

  if (msg.dir === 'h2w_release') {
    callbacks.delete(msg.callbackId as number);
    return;
  }

  if (msg.dir !== 'h2w') return;
  const rpcId = msg.rpcId as number;
  // The token of the call: the one its context carries, or, for a call that hands the kit no context
  // (a function it passed, called back without one), the one that names the call's frame only.
  const callToken =
    (msg.ctxMeta as SerializedCtxMeta | undefined)?.callToken ?? (typeof msg.scopeToken === 'string' ? msg.scopeToken : undefined);
  if (callToken !== undefined) {
    await callScope.run(callToken, () => handleHostCall(msg, rpcId));
  } else {
    await handleHostCall(msg, rpcId);
  }
});

async function handleHostCall(msg: Record<string, unknown>, rpcId: number): Promise<void> {
  try {
    let result: unknown;
    const kind = msg.kind as string;
    if (kind === 'init') {
      result = await bootstrapWorkerKit();
    } else if (kind === 'start') {
      if (Array.isArray(msg.boundPorts)) {
        boundPorts = new Set((msg.boundPorts as unknown[]).filter((p): p is string => typeof p === 'string'));
      }
      if (msg.runStart !== false) {
        await kitInstance?.start?.();
      }
      result = true;
    } else if (kind === 'stop') {
      await kitInstance?.stop?.();
      result = true;
    } else if (kind === 'port') {
      const portImpl = kitInstance?.ports?.[msg.port as string] as Record<string, (...a: unknown[]) => unknown> | undefined;
      const fn = portImpl?.[msg.member as string];
      if (typeof fn !== 'function') {
        throw new Error(`Unknown isolated port method "${String(msg.port)}.${String(msg.member)}".`);
      }
      const args = msg.args as unknown[];
      const ctxMeta = msg.ctxMeta as SerializedCtxMeta | undefined;
      const call = () =>
        ctxMeta !== undefined ? fn.call(portImpl, hydrateWorkerContext(ctxMeta), ...args) : fn.call(portImpl, ...args);
      // The host sends the caller only when the kernel named one (a kit's facade); a host's own call
      // to the port carries none, and the kit reads `undefined`.
      result = await (typeof msg.callerKitId === 'string' ? portCaller.run(msg.callerKitId, call) : portCaller.exit(call));
    } else if (kind === 'guard') {
      const fn = kitInstance?.guards?.[msg.stage as string];
      if (typeof fn !== 'function') throw new Error(`Unknown isolated guard "${String(msg.stage)}".`);
      const ctx = hydrateWorkerContext(msg.ctxMeta as SerializedCtxMeta);
      const readOnlyStore = {
        tenantId: ctx.tenantId,
        get: (collection: string, id: string) =>
          callHost('store.get', { callToken: (msg.ctxMeta as SerializedCtxMeta).callToken, collection, id }) as Promise<never>,
        query: (collection: string, filter: QueryByIndex) =>
          callHost('store.query', { callToken: (msg.ctxMeta as SerializedCtxMeta).callToken, collection, filter }) as Promise<never>,
        getFenceEpoch: (scope: string) =>
          callHost('store.getFenceEpoch', { callToken: (msg.ctxMeta as SerializedCtxMeta).callToken, scope }) as Promise<number>,
        getRecoveryMode: () =>
          callHost('store.getRecoveryMode', { callToken: (msg.ctxMeta as SerializedCtxMeta).callToken }) as Promise<'normal' | 'restore'>,
      };
      result = (await fn({ ctx, store: readOnlyStore }, msg.input)) satisfies GuardVote;
    } else if (kind === 'collect') {
      const fn = kitInstance?.collectors?.[msg.stage as string];
      if (typeof fn !== 'function') throw new Error(`Unknown isolated collector "${String(msg.stage)}".`);
      const ctx = hydrateWorkerContext(msg.ctxMeta as SerializedCtxMeta);
      result = (await fn(ctx, msg.input)) satisfies readonly ContextItem[];
    } else if (kind === 'filter') {
      const fn = kitInstance?.filters?.[msg.stage as string];
      if (typeof fn !== 'function') throw new Error(`Unknown isolated filter "${String(msg.stage)}".`);
      const ctx = hydrateWorkerContext(msg.ctxMeta as SerializedCtxMeta);
      result = (await fn(ctx, msg.input, msg.items as readonly ContextItem[])) satisfies readonly ContextItem[];
    } else if (kind === 'event') {
      const fn = kitInstance?.events?.[msg.eventType as string];
      if (typeof fn === 'function') {
        const ctx = hydrateWorkerContext(msg.ctxMeta as SerializedCtxMeta);
        await fn(msg.event as StoredEvent, ctx);
      }
      result = true;
    } else if (kind === 'callback') {
      // A provider calling a function this kit passed to its port.
      const fn = callbacks.get(msg.callbackId as number);
      if (typeof fn !== 'function') {
        throw new Error(`Isolated kit "${init.manifest.id}" holds no function ${String(msg.callbackId)}: it was released.`);
      }
      const args = msg.args as unknown[];
      const ctxMeta = msg.ctxMeta as SerializedCtxMeta | undefined;
      const holder = typeof msg.ctxAt === 'number' ? args[msg.ctxAt] : undefined;
      if (ctxMeta !== undefined && holder !== null && typeof holder === 'object') {
        // The context was an argument's `ctx` (a tool's `env.ctx`): it goes back in its place, issued.
        (holder as Record<string, unknown>).ctx = hydrateWorkerContext(ctxMeta);
        result = await fn(...args);
      } else {
        result = await (ctxMeta !== undefined ? fn(hydrateWorkerContext(ctxMeta), ...args) : fn(...args));
      }
    }
    port.postMessage({ dir: 'h2w_reply', rpcId, ok: true, result });
  } catch (err) {
    port.postMessage({ dir: 'h2w_reply', rpcId, ok: false, ...errorForCrossing(err) });
  }
}
