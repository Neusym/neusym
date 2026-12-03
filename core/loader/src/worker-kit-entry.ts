import { AsyncLocalStorage } from 'node:async_hooks';
import Module, { register } from 'node:module';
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

const FORBIDDEN_BARE_MODULES = [
  'fs',
  'child_process',
  'net',
  'http',
  'https',
  'http2',
  'tls',
  'dgram',
  'dns',
  'worker_threads',
  'cluster',
  'vm',
  'v8',
  'inspector',
  'undici',
] as const;
const FORBIDDEN_MODULE_ROOTS = new Set<string>(FORBIDDEN_BARE_MODULES);

function extractBuiltinRoot(specifier: string): string {
  const bare = specifier.startsWith('node:') ? specifier.slice(5) : specifier;
  return bare.split('/')[0] ?? bare;
}

// Register ESM module resolution firewall inside this Worker isolate BEFORE importing untrusted code
const RESOLVE_HOOK_SOURCE = `
const BLOCKED = new Set(${JSON.stringify(FORBIDDEN_BARE_MODULES)});
export async function resolve(specifier, context, nextResolve) {
  const bare = specifier.startsWith('node:') ? specifier.slice(5) : specifier;
  const root = bare.split('/')[0] || bare;
  if (BLOCKED.has(root)) {
    const err = new Error('Worker isolate forbids importing capability module "' + specifier + '".');
    err.code = 'ISOLATE_IMPORT_FORBIDDEN';
    throw err;
  }
  return nextResolve(specifier, context);
}
`;
register(`data:text/javascript,${encodeURIComponent(RESOLVE_HOOK_SOURCE)}`);

// Block CommonJS require() of forbidden capability modules as well
const origLoad = (Module as unknown as { _load: (req: string, parent: unknown, isMain: boolean) => unknown })._load;
(Module as unknown as { _load: (req: string, parent: unknown, isMain: boolean) => unknown })._load = function patchedLoad(
  request: string,
  parent: unknown,
  isMain: boolean
): unknown {
  if (FORBIDDEN_MODULE_ROOTS.has(extractBuiltinRoot(request))) {
    throw Object.assign(new Error(`Worker isolate forbids requiring capability module "${request}".`), {
      code: 'ISOLATE_IMPORT_FORBIDDEN',
    });
  }
  return origLoad.call(this, request, parent, isMain);
};

// Strip ambient environment secrets & network/process escape globals inside the isolate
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
(process as unknown as Record<string, unknown>).dlopen = denyCapability('process.dlopen');
(process as unknown as Record<string, unknown>).binding = denyCapability('process.binding');
(process as unknown as Record<string, unknown>).getBuiltinModule = denyCapability('process.getBuiltinModule');

interface WorkerInitData {
  readonly entryPath: string;
  readonly manifest: KitManifest;
  readonly config: Record<string, unknown>;
  readonly deployment: RuntimeHandles['deployment'];
}

interface SerializedCtxMeta {
  readonly callToken: string;
  readonly tenantId: string;
  readonly traceId: string;
  readonly actorId?: string;
  readonly taskId?: string;
  readonly runId?: string;
  readonly sessionId?: string;
  readonly mode?: RuntimeContext['mode'];
  readonly capture?: RuntimeContext['capture'];
  readonly level: RuntimeContext['level'];
  readonly nowMsVal: number;
  readonly nowIsoVal: string;
}

const port = parentPort!;
const init = workerData as WorkerInitData;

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
  let localSeq = 0;
  const handle = Object.freeze(Object.create(null) as object);
  weakMapSet(tokensByHandle, handle, meta.callToken);
  return {
    tenantId: meta.tenantId,
    traceId: meta.traceId,
    ...(meta.actorId !== undefined ? { actorId: meta.actorId } : {}),
    ...(meta.taskId !== undefined ? { taskId: meta.taskId } : {}),
    ...(meta.runId !== undefined ? { runId: meta.runId } : {}),
    ...(meta.sessionId !== undefined ? { sessionId: meta.sessionId } : {}),
    mode: meta.mode ?? 'live',
    capture: meta.capture ?? 'content',
    level: meta.level,
    nowMs: () => meta.nowMsVal,
    nowIso: () => meta.nowIsoVal,
    nextId: (prefix = 'wk') => `${prefix}_${meta.traceId}_${++localSeq}`,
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

function createPortProxy(portSpec: string): unknown {
  return new Proxy(Object.create(null) as Record<string, unknown>, {
    get(_target, prop) {
      if (typeof prop !== 'string' || prop === 'then') return undefined;
      return async (firstArg: unknown, ...restArgs: unknown[]) => {
        // A first argument that claims to be an issued context must be one; anything else is passed
        // on as it is (the host's port facade still refuses a made-up context).
        if (firstArg !== null && typeof firstArg === 'object' && ISSUED in firstArg) {
          return callHost('port.call', {
            port: portSpec,
            member: prop,
            callToken: tokenOf(firstArg as unknown as RuntimeContext),
            hasCtxFirst: true,
            args: restArgs,
          });
        }
        return callHost('port.call', {
          port: portSpec,
          member: prop,
          hasCtxFirst: false,
          args: [firstArg, ...restArgs],
        });
      };
    },
  });
}

let kitInstance: KitInstance | undefined;
let localIdCounter = 0;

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
      const callToken = tokenOf(ctx);
      return {
        tenantId: ctx.tenantId,
        get: (collection: string, id: string) =>
          callHost('store.get', { callToken, collection, id }) as Promise<never>,
        query: (collection: string, filter: QueryByIndex) =>
          callHost('store.query', { callToken, collection, filter }) as Promise<never>,
        getFenceEpoch: (scope: string) =>
          callHost('store.getFenceEpoch', { callToken, scope }) as Promise<number>,
        getRecoveryMode: () =>
          callHost('store.getRecoveryMode', { callToken }) as Promise<'normal' | 'restore'>,
        commit: (request: TenantCommitRequest) =>
          callHost('store.commit', { callToken, request }) as Promise<never>,
        acquireFence: (scope: string) =>
          callHost('store.acquireFence', { callToken, scope }) as Promise<number>,
      };
    },
    systemStore: undefined,
    clock: {
      nowMs: () => 0,
      nowIso: () => '1970-01-01T00:00:00.000Z',
    },
    deployment: init.deployment,
    ids: {
      next: (prefix = 'id') => `${prefix}_iso_${++localIdCounter}`,
    },
    getPort<T = unknown>(portSpec: string): T | undefined {
      if (!declaredPorts.has(portSpec)) {
        throw new Error(`Kit "${init.manifest.id}" asked for undeclared port "${portSpec}".`);
      }
      return createPortProxy(portSpec) as T;
    },
    requirePort<T = unknown>(portSpec: string): T {
      if (!declaredPorts.has(portSpec)) {
        throw new Error(`Kit "${init.manifest.id}" asked for undeclared port "${portSpec}".`);
      }
      return createPortProxy(portSpec) as T;
    },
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
    withSpan: async (ctx, _name, fn) =>
      fn({
        ctx,
        spanId: `span_iso_${++localIdCounter}`,
        setAttributes: () => undefined,
        setError: () => undefined,
      }),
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
  if (msg.dir === 'w2h_reply') {
    const entry = pendingW2h.get(msg.rpcId as number);
    if (!entry) return;
    pendingW2h.delete(msg.rpcId as number);
    if (msg.ok) {
      entry.resolve(msg.result);
    } else {
      const err = Object.assign(new Error(String(msg.message ?? 'Host RPC error')), {
        ...(typeof msg.code === 'string' ? { code: msg.code } : {}),
      });
      entry.reject(err);
    }
    return;
  }

  if (msg.dir !== 'h2w') return;
  const rpcId = msg.rpcId as number;
  const callToken = (msg.ctxMeta as SerializedCtxMeta | undefined)?.callToken;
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
      await kitInstance?.start?.();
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
      const ctx = hydrateWorkerContext(msg.ctxMeta as SerializedCtxMeta);
      result = await fn.call(portImpl, ctx, ...(msg.args as unknown[]));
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
    }
    port.postMessage({ dir: 'h2w_reply', rpcId, ok: true, result });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const code = (err as { code?: unknown } | null)?.code;
    port.postMessage({
      dir: 'h2w_reply',
      rpcId,
      ok: false,
      message,
      ...(typeof code === 'string' ? { code } : {}),
    });
  }
}
