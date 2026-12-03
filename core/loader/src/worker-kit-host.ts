import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Worker, type ResourceLimits } from 'node:worker_threads';
import {
  currentDeliveryDepth,
  currentGuardPhase,
  runInDelivery,
  runInGuardPhase,
  type GuardPhaseFrame,
} from '@neusym/kernel';
import {
  captureAllows,
  captureOf,
  CAPTURE_LEVELS,
  isCaptureLevel,
  StoreError,
  type ActiveSpan,
  type ContextItem,
  type ContractBundle,
  type ExecutionMode,
  type GuardEvalContext,
  type GuardVote,
  type KitDefinition,
  type KitInstance,
  type KitManifest,
  type QueryByIndex,
  type ReadOnlyTenantStoreView,
  type RuntimeContext,
  type RuntimeHandles,
  type SpanAttributes,
  type StoredEvent,
  type TenantCommitRequest,
} from '@neusym/sdk';
import { errorForCrossing, errorFromCrossing } from './worker-kit-errors.js';

export const CODE_ISOLATE_CRASHED = 'ISOLATE_CRASHED' as const;
export const CODE_ISOLATE_TIMEOUT = 'ISOLATE_TIMEOUT' as const;

export interface WorkerKitIsolateOptions {
  readonly contracts?: ContractBundle;
  readonly resourceLimits?: ResourceLimits;
  readonly callTimeoutMs?: number;
}

interface ActiveCallFrame {
  readonly ctx: RuntimeContext;
  readonly guardStore?: ReadOnlyTenantStoreView;
  /**
   * The guard being evaluated when the call went out to the isolate, and the delivery depth it went
   * out at. The isolate's calls back arrive on worker messages, outside the async chain those live
   * on, so the host re-enters them for each call back: a guard's Phase 1 stays read-only through
   * every handle, and what an event handler commits stays at least as deep as its delivery.
   */
  readonly guard?: GuardPhaseFrame;
  readonly depth: number;
}

/** Runs `fn` in the guard phase and delivery depth `frames` were called in (the most restrictive of them). */
function withinCallFrames<T>(frames: readonly (ActiveCallFrame | undefined)[], fn: () => Promise<T>): Promise<T> {
  let guard: GuardPhaseFrame | undefined;
  let depth = 0;
  for (const frame of frames) {
    if (!frame) continue;
    guard ??= frame.guard;
    depth = Math.max(depth, frame.depth);
  }
  const inDelivery = depth > 0 ? () => runInDelivery(depth, fn) : fn;
  return guard ? runInGuardPhase(guard, inDelivery) : inDelivery();
}

/**
 * The fields of a context a kit passes back, as the isolate read them off the copy it was handed (see
 * `passedContext` in worker-kit-entry.ts): the ids kits set, and the mode and capture the host checks.
 * Nothing else a kit sets on a copy (tenant, actor, level, clock, cause, depth) is sent or taken.
 */
interface PassedContextFields {
  readonly traceId?: unknown;
  readonly runId?: unknown;
  readonly taskId?: unknown;
  readonly sessionId?: unknown;
  readonly spanId?: unknown;
  readonly parentSpanId?: unknown;
  readonly mode?: unknown;
  readonly capture?: unknown;
}

/** The context ids a kit may set on a copy, as the kernel keeps them from the copy it checks. */
const KIT_SET_CONTEXT_IDS = ['traceId', 'runId', 'taskId', 'sessionId', 'spanId', 'parentSpanId'] as const;

const EXECUTION_MODES: ReadonlySet<string> = new Set<ExecutionMode>(['live', 'shadow', 'simulation']);

/**
 * The context a call back from the isolate works in: the one the host issued for the call, changed as
 * the kit changed the copy it passed, by the kernel's rules for a copy. The ids kits set (run, task,
 * trace, session, span) are the copy's. The mode and capture may only narrow: live work may move to
 * shadow or simulation and its capture may go down, never back (`CONTEXT_MODE_WIDENED`,
 * `CONTEXT_CAPTURE_WIDENED`), so a call the kit meant as shadow is not run live. The tenant and actor
 * are the issued ones whatever the copy says (the isolate does not send them). The result keeps the
 * issued context's binding, so the kernel checks it again (and latches the narrowing) wherever it
 * checks a context; the checks here hold for the driver members that take a context unchecked too.
 */
function narrowedContext(issued: RuntimeContext, passed: PassedContextFields | undefined, kitId: string): RuntimeContext {
  if (passed === undefined || passed === null || typeof passed !== 'object') return issued;
  const issuedMode = issued.mode ?? 'live';
  const mode = passed.mode ?? 'live';
  if (typeof mode !== 'string' || !EXECUTION_MODES.has(mode) || (mode !== issuedMode && issuedMode !== 'live')) {
    throw new StoreError(
      'CONTEXT_MODE_WIDENED',
      `Kit "${kitId}" used a context in mode "${String(mode)}" that was issued in mode "${issuedMode}". A copy of live work may move to shadow or simulation, never back to live or to another mode.`,
      { kitId, mode, issuedWith: issuedMode }
    );
  }
  if (passed.capture !== undefined && !isCaptureLevel(passed.capture)) {
    throw new StoreError(
      'CONTEXT_CAPTURE_INVALID',
      `Kit "${kitId}" used a context whose capture ${JSON.stringify(passed.capture)} is not one of ${CAPTURE_LEVELS.join(', ')}.`,
      { kitId, capture: passed.capture }
    );
  }
  const issuedCapture = captureOf(issued);
  const capture = passed.capture ?? 'content';
  if (!captureAllows(issuedCapture, capture)) {
    throw new StoreError(
      'CONTEXT_CAPTURE_WIDENED',
      `Kit "${kitId}" used a context that captures "${capture}", above the "${issuedCapture}" it was issued with. A copy may lower its capture, never raise it.`,
      { kitId, capture, issuedWith: issuedCapture }
    );
  }
  // A copy of the issued context: its binding (a symbol the kit never sees) and everything the kit
  // cannot set stay as issued.
  const out: Record<string | symbol, unknown> = { ...issued, mode, capture };
  for (const key of KIT_SET_CONTEXT_IDS) {
    if (typeof passed[key] === 'string') out[key] = passed[key];
    else delete out[key];
  }
  return out as unknown as RuntimeContext;
}

function contextNotIssued(message: string): Error {
  return Object.assign(new Error(message), { code: 'CONTEXT_NOT_ISSUED' });
}

interface WorkerInitShape {
  readonly portMethods: Readonly<Record<string, readonly string[]>>;
  readonly guards: readonly string[];
  readonly collectors: readonly string[];
  readonly filters: readonly string[];
  readonly events: readonly string[];
  readonly hasStart: boolean;
  readonly hasStop: boolean;
}

/** What the worker rebuilds a context from: the fields kits read, and the token of the call it is for. */
function contextMeta(ctx: RuntimeContext, callToken: string): Record<string, unknown> {
  return {
    callToken,
    tenantId: ctx.tenantId,
    traceId: ctx.traceId,
    ...(ctx.actorId !== undefined ? { actorId: ctx.actorId } : {}),
    ...(ctx.taskId !== undefined ? { taskId: ctx.taskId } : {}),
    ...(ctx.runId !== undefined ? { runId: ctx.runId } : {}),
    ...(ctx.sessionId !== undefined ? { sessionId: ctx.sessionId } : {}),
    ...(ctx.spanId !== undefined ? { spanId: ctx.spanId } : {}),
    ...(ctx.parentSpanId !== undefined ? { parentSpanId: ctx.parentSpanId } : {}),
    ...(ctx.causationId !== undefined ? { causationId: ctx.causationId } : {}),
    ...(ctx.eventDepth !== undefined ? { eventDepth: ctx.eventDepth } : {}),
    mode: ctx.mode,
    capture: ctx.capture,
    level: ctx.level,
  };
}

function readPackageJson(dir: string): { name?: unknown; dependencies?: unknown; optionalDependencies?: unknown; peerDependencies?: unknown } | undefined {
  const file = join(dir, 'package.json');
  if (!existsSync(file)) return undefined;
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

/** The directory of the nearest `package.json` above `file` that names its package. */
function namedPackageRoot(file: string): string | undefined {
  for (let dir = dirname(file); ; dir = dirname(dir)) {
    if (typeof readPackageJson(dir)?.name === 'string') return dir;
    if (dirname(dir) === dir) return undefined;
  }
}

/** Where Node's resolver finds package `name` from `fromDir`: the first `node_modules/<name>` up the tree. */
function dependencyDir(name: string, fromDir: string): string | undefined {
  for (let dir = fromDir; ; dir = dirname(dir)) {
    const candidate = join(dir, 'node_modules', name);
    if (existsSync(join(candidate, 'package.json'))) return realpathSync(candidate);
    if (dirname(dir) === dir) return undefined;
  }
}

/**
 * The directories an isolated kit may load files from (real paths): its own package and, transitively,
 * every package its `package.json` depends on (`dependencies`, `optionalDependencies`,
 * `peerDependencies`), each found as Node's resolver finds it.
 */
function isolatePackageRoots(entryPath: string, kitId: string): readonly string[] {
  const kitRoot = namedPackageRoot(realpathSync(entryPath));
  if (kitRoot === undefined) {
    throw new Error(`Isolated kit "${kitId}" entry "${entryPath}" is not inside a package with a named package.json.`);
  }
  const roots = new Set<string>();
  const queue = [kitRoot];
  while (queue.length > 0) {
    const dir = queue.pop()!;
    if (roots.has(dir)) continue;
    roots.add(dir);
    const pkg = readPackageJson(dir);
    const names = new Set<string>();
    for (const field of [pkg?.dependencies, pkg?.optionalDependencies, pkg?.peerDependencies]) {
      if (field !== null && typeof field === 'object') for (const name of Object.keys(field)) names.add(name);
    }
    for (const name of names) {
      const found = dependencyDir(name, dir);
      if (found !== undefined) queue.push(found);
    }
  }
  return [...roots];
}

/**
 * Wraps an untrusted 3rd-party kit entrypoint in a dedicated `node:worker_threads` isolate with:
 * - ESM + CJS module resolution firewall (`fs`, `net`, `http`, `child_process`, `vm`, `module`, `os` and
 *   other capability modules blocked, by name and by what a name resolves to), loading files only from
 *   the kit's own package and the packages it depends on,
 * - an empty `process.env`, disabled `fetch`/`WebSocket` globals, and no `process.kill`/`abort`/`chdir`/`exit`/
 *   `report`/`loadEnvFile`/bindings,
 * - V8 heap `resourceLimits`, and a per-call timeout that stops the worker (a call that never yields
 *   would hold it for good),
 * - host-side `RuntimeContext` & Phase-1 read-only guard store enforcement (never trusting worker-echoed tenant/actor IDs);
 *   what the kit changes on a context's copy is applied to the issued context by the kernel's rules for a
 *   copy (`narrowedContext`): the ids kits set, and the mode and capture narrowed only.
 */
export function createWorkerIsolatedKitDefinition(
  entryPath: string,
  manifest: KitManifest,
  options: WorkerKitIsolateOptions = {}
): KitDefinition {
  const callTimeoutMs = options.callTimeoutMs ?? 15_000;
  const resourceLimits: ResourceLimits = options.resourceLimits ?? {
    maxOldGenerationSizeMb: 128,
    maxYoungGenerationSizeMb: 32,
  };

  return {
    manifest,
    ...(options.contracts !== undefined ? { contracts: options.contracts } : {}),
    async create(handles: RuntimeHandles, config: Record<string, unknown>): Promise<KitInstance> {
      const workerEntryUrl = new URL('./worker-kit-entry.js', import.meta.url);
      const worker = new Worker(workerEntryUrl, {
        workerData: {
          entryPath,
          manifest,
          config,
          deployment: handles.deployment,
          packageRoots: isolatePackageRoots(entryPath, manifest.id),
          // The worker cannot ask the host for an id synchronously (`ids.next`, `ctx.nextId`), so it
          // makes its own, unique to this worker: this nonce, then a counter.
          idNonce: randomBytes(6).toString('hex'),
        },
        resourceLimits,
        // Not a copy of the host's environment (the default): the worker never holds its secrets.
        env: {},
      });

      let nextRpcId = 1;
      let terminated = false;

      const activeCalls = new Map<string, ActiveCallFrame>();
      /** Spans the kit opened with `withSpan` and has not closed, by the token the worker names them by. */
      const openSpans = new Map<string, { readonly span: ActiveSpan; close(err?: Error): void }>();
      /** The host clock, sent with every message to the worker: its `clock` and contexts read the latest. */
      const clockReading = () => ({ nowMs: handles.clock.nowMs(), nowIso: handles.clock.nowIso() });
      const pendingH2w = new Map<
        number,
        { resolve: (val: unknown) => void; reject: (err: Error) => void; timer?: ReturnType<typeof setTimeout> }
      >();

      const failAllPending = (err: Error) => {
        for (const [, pending] of pendingH2w) {
          if (pending.timer !== undefined) clearTimeout(pending.timer);
          pending.reject(err);
        }
        pendingH2w.clear();
      };

      /**
       * The isolate is gone (it crashed or exited) or is being stopped (a call ran past its timeout):
       * every call waiting on it fails now, later calls fail at once (`callWorker`), and the tokens
       * of the calls it had in flight are void, so nothing the worker still sends is acted on.
       */
      const endIsolate = (err: Error): void => {
        terminated = true;
        failAllPending(err);
        activeCalls.clear();
        for (const entry of [...openSpans.values()]) entry.close(err);
      };

      worker.on('error', (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        endIsolate(
          Object.assign(new Error(`Isolated worker kit "${manifest.id}" crashed: ${msg}`), {
            code: CODE_ISOLATE_CRASHED,
          })
        );
      });

      worker.on('exit', (code) => {
        // Any exit the host did not ask for is a crash, code 0 included: the worker answers no more.
        if (!terminated) {
          endIsolate(
            Object.assign(new Error(`Isolated worker kit "${manifest.id}" exited unexpectedly with code ${code}.`), {
              code: CODE_ISOLATE_CRASHED,
            })
          );
        }
      });

      worker.on('message', async (msg: Record<string, unknown>) => {
        if (msg.dir === 'h2w_reply') {
          const entry = pendingH2w.get(msg.rpcId as number);
          if (!entry) return;
          pendingH2w.delete(msg.rpcId as number);
          if (entry.timer !== undefined) clearTimeout(entry.timer);
          if (msg.ok) {
            entry.resolve(msg.result);
          } else {
            entry.reject(errorFromCrossing(msg, 'Worker kit error'));
          }
          return;
        }

        // Nothing a stopped isolate still had queued is acted on.
        if (msg.dir !== 'w2h' || terminated) return;
        const rpcId = msg.rpcId as number;
        try {
          const op = msg.op as string;
          // The call the isolate was handling when it called back (`scopeToken`, absent for work outside
          // any call: create, start, stop, or a timer they set), and the call whose context the work
          // names (`callToken`). Either one, when named, must still be in flight.
          let scope: ActiveCallFrame | undefined;
          if (msg.scopeToken !== undefined) {
            scope = activeCalls.get(String(msg.scopeToken));
            if (!scope) throw contextNotIssued('Invalid or expired isolate call token: the call this work belongs to has ended.');
          }
          const issuedFrame = (): ActiveCallFrame => {
            const frame = activeCalls.get(String(msg.callToken ?? ''));
            if (!frame) throw contextNotIssued('Invalid or expired isolate call token.');
            return frame;
          };
          let result: unknown;

          if (op.startsWith('store.')) {
            const frame = issuedFrame();
            result = await withinCallFrames([scope, frame], async () => {
              if (frame.guardStore) {
                // Phase 1 guard evaluation: strictly read-only store view!
                if (op === 'store.commit' || op === 'store.acquireFence') {
                  throw Object.assign(
                    new Error(`Guard Phase 1 is read-only inside isolated kit "${manifest.id}".`),
                    { code: 'PHASE1_WRITE_FORBIDDEN' }
                  );
                }
                if (op === 'store.get') return frame.guardStore.get(msg.collection as string, msg.id as string);
                if (op === 'store.query') return frame.guardStore.query(msg.collection as string, msg.filter as QueryByIndex);
                if (op === 'store.getFenceEpoch') return frame.guardStore.getFenceEpoch(msg.scope as string);
                if (op === 'store.getRecoveryMode') return frame.guardStore.getRecoveryMode();
              } else {
                const store = handles.storeFor(narrowedContext(frame.ctx, msg.ctxFields as PassedContextFields | undefined, manifest.id));
                if (op === 'store.get') return store.get(msg.collection as string, msg.id as string);
                if (op === 'store.query') return store.query(msg.collection as string, msg.filter as QueryByIndex);
                if (op === 'store.commit') return store.commit(msg.request as TenantCommitRequest);
                if (op === 'store.acquireFence') return store.acquireFence(msg.scope as string);
                if (op === 'store.getFenceEpoch') return store.getFenceEpoch(msg.scope as string);
                if (op === 'store.getRecoveryMode') return store.getRecoveryMode();
              }
              throw new Error(`Isolated kit "${manifest.id}" asked for unknown store operation "${op}".`);
            });
          } else if (op === 'port.call') {
            const targetPort = handles.getPort<Record<string, (...a: unknown[]) => unknown>>(msg.port as string);
            if (!targetPort) {
              throw Object.assign(new Error(`Port "${String(msg.port)}" is not bound.`), {
                code: 'PORT_UNAVAILABLE',
              });
            }
            const fn = targetPort[msg.member as string];
            if (typeof fn !== 'function') {
              throw new Error(`Port "${String(msg.port)}" has no method "${String(msg.member)}".`);
            }
            // The port facades refuse a non-read member while a guard is evaluated (Phase 1); they see
            // the guard only when the call runs inside it, as it would for an in-process kit.
            if (msg.hasCtxFirst) {
              const frame = issuedFrame();
              const ctx = narrowedContext(frame.ctx, msg.ctxFields as PassedContextFields | undefined, manifest.id);
              result = await withinCallFrames([scope, frame], async () => fn.call(targetPort, ctx, ...(msg.args as unknown[])));
            } else {
              result = await withinCallFrames([scope], async () => fn.call(targetPort, ...(msg.args as unknown[])));
            }
          } else if (op === 'span.open') {
            // `withSpan` runs the kit's work in the worker: the host opens the span and holds it open
            // until the worker closes it, and the span's context is issued to the worker as a call of
            // its own (in the guard phase and delivery depth of the call that opened it).
            const frame = issuedFrame();
            const spanParent = narrowedContext(frame.ctx, msg.ctxFields as PassedContextFields | undefined, manifest.id);
            result = await new Promise((resolveOpen, rejectOpen) => {
              const spanToken = randomBytes(16).toString('hex');
              const attributes = msg.attributes as SpanAttributes | undefined;
              handles
                .withSpan(
                  spanParent,
                  String(msg.name),
                  (span) =>
                    new Promise<void>((resolveSpan, rejectSpan) => {
                      const spanCallToken = randomBytes(16).toString('hex');
                      activeCalls.set(spanCallToken, { ...frame, ctx: span.ctx });
                      openSpans.set(spanToken, {
                        span,
                        close(err) {
                          openSpans.delete(spanToken);
                          activeCalls.delete(spanCallToken);
                          if (err) rejectSpan(err);
                          else resolveSpan();
                        },
                      });
                      resolveOpen({ spanToken, spanId: span.spanId, ctxMeta: contextMeta(span.ctx, spanCallToken) });
                    }),
                  attributes
                )
                // The span's outcome is the worker's to report (`span.close`); a span that could not
                // be opened fails the open.
                .catch((err: unknown) => rejectOpen(err));
            });
          } else if (op === 'span.attrs' || op === 'span.error' || op === 'span.close') {
            const entry = openSpans.get(String(msg.spanToken ?? ''));
            if (!entry) throw contextNotIssued('Invalid or ended isolate span.');
            if (op === 'span.attrs') entry.span.setAttributes(msg.attributes as SpanAttributes);
            else if (op === 'span.error') entry.span.setError(String(msg.code));
            else if (msg.ok === true) entry.close();
            else {
              entry.close(
                Object.assign(new Error(String(msg.message ?? 'Isolated span failed')), {
                  ...(typeof msg.code === 'string' ? { code: msg.code } : {}),
                })
              );
            }
            result = true;
          } else {
            throw new Error(`Isolated kit "${manifest.id}" asked for unknown host operation "${op}".`);
          }

          if (!terminated) worker.postMessage({ dir: 'w2h_reply', rpcId, ok: true, result, clock: clockReading() });
        } catch (err) {
          if (terminated) return;
          worker.postMessage({ dir: 'w2h_reply', rpcId, ok: false, ...errorForCrossing(err), clock: clockReading() });
        }
      });

      const callWorker = <T>(
        payload: Record<string, unknown>,
        frame?: Pick<ActiveCallFrame, 'ctx' | 'guardStore'>
      ): Promise<T> => {
        if (terminated) {
          return Promise.reject(
            Object.assign(new Error(`Isolated kit "${manifest.id}" is stopped.`), { code: CODE_ISOLATE_CRASHED })
          );
        }
        const rpcId = nextRpcId++;
        // Unguessable, so a token stands only for the call it was issued for.
        const callToken = frame ? randomBytes(16).toString('hex') : undefined;
        if (callToken && frame) {
          // What the call goes out inside of, re-entered for each of its calls back (see ActiveCallFrame).
          const guard = currentGuardPhase();
          activeCalls.set(callToken, { ...frame, ...(guard !== undefined ? { guard } : {}), depth: currentDeliveryDepth() });
        }
        const ctxMeta = callToken && frame ? contextMeta(frame.ctx, callToken) : undefined;

        return new Promise<T>((resolvePromise, rejectPromise) => {
          const timer =
            callTimeoutMs > 0
              ? setTimeout(() => {
                  pendingH2w.delete(rpcId);
                  if (callToken) activeCalls.delete(callToken);
                  rejectPromise(
                    Object.assign(
                      new Error(`Isolated kit "${manifest.id}" timed out after ${callTimeoutMs}ms.`),
                      { code: CODE_ISOLATE_TIMEOUT }
                    )
                  );
                  // A call still running may be a loop that never yields, which would hold the worker
                  // (and a CPU) for good and leave every later call to time out behind it: the isolate
                  // is stopped, and the kit fails at once from now on.
                  endIsolate(
                    Object.assign(
                      new Error(`Isolated kit "${manifest.id}" was stopped after a call ran past ${callTimeoutMs}ms.`),
                      { code: CODE_ISOLATE_CRASHED }
                    )
                  );
                  void worker.terminate().catch(() => undefined);
                }, callTimeoutMs)
              : undefined;

          pendingH2w.set(rpcId, {
            timer,
            resolve: (val) => {
              if (callToken) activeCalls.delete(callToken);
              resolvePromise(val as T);
            },
            reject: (err) => {
              if (callToken) activeCalls.delete(callToken);
              rejectPromise(err);
            },
          });

          worker.postMessage({
            dir: 'h2w',
            rpcId,
            ...(ctxMeta !== undefined ? { ctxMeta } : {}),
            clock: clockReading(),
            ...payload,
          });
        });
      };

      try {
        const shape = await callWorker<WorkerInitShape>({ kind: 'init' });

        const ports: Record<string, unknown> = {};
        for (const [portSpec, methodNames] of Object.entries(shape.portMethods)) {
          const facade: Record<string, unknown> = {};
          for (const methodName of methodNames) {
            facade[methodName] = (ctx: RuntimeContext, ...args: unknown[]) => {
              // The kit calling, read now: the kernel's facade runs this method inside its frame for
              // the call, and the worker cannot read that frame. Nothing the isolate sends sets it.
              const callerKitId = handles.callerKitId?.();
              return callWorker(
                { kind: 'port', port: portSpec, member: methodName, args, ...(callerKitId !== undefined ? { callerKitId } : {}) },
                { ctx }
              );
            };
          }
          ports[portSpec] = facade;
        }

        const guards: NonNullable<KitInstance['guards']> = {};
        for (const stage of shape.guards) {
          guards[stage] = (evalCtx: GuardEvalContext, input: unknown) =>
            callWorker<GuardVote>(
              { kind: 'guard', stage, input },
              { ctx: evalCtx.ctx, guardStore: evalCtx.store }
            );
        }

        const collectors: NonNullable<KitInstance['collectors']> = {};
        for (const stage of shape.collectors) {
          collectors[stage] = (ctx: RuntimeContext, input: unknown) =>
            callWorker<readonly ContextItem[]>({ kind: 'collect', stage, input }, { ctx });
        }

        const filters: NonNullable<KitInstance['filters']> = {};
        for (const stage of shape.filters) {
          filters[stage] = (ctx: RuntimeContext, input: unknown, items: readonly ContextItem[]) =>
            callWorker<readonly ContextItem[]>({ kind: 'filter', stage, input, items }, { ctx });
        }

        const events: NonNullable<KitInstance['events']> = {};
        for (const eventType of shape.events) {
          events[eventType] = async (ev: StoredEvent, ctx: RuntimeContext) => {
            await callWorker({ kind: 'event', eventType, event: ev }, { ctx });
          };
        }

        return {
          ...(Object.keys(ports).length > 0 ? { ports } : {}),
          ...(Object.keys(guards).length > 0 ? { guards } : {}),
          ...(Object.keys(collectors).length > 0 ? { collectors } : {}),
          ...(Object.keys(filters).length > 0 ? { filters } : {}),
          ...(Object.keys(events).length > 0 ? { events } : {}),
          async start() {
            if (shape.hasStart) {
              await callWorker({ kind: 'start' });
            }
          },
          async stop() {
            if (shape.hasStop && !terminated) {
              await callWorker({ kind: 'stop' }).catch(() => undefined);
            }
            // Calls still waiting on the kit fail now, rather than at their timeouts (whose timers would
            // otherwise keep a stopped host's process alive that long).
            if (!terminated) {
              endIsolate(
                Object.assign(new Error(`Isolated kit "${manifest.id}" is stopped.`), { code: CODE_ISOLATE_CRASHED })
              );
            }
            await worker.terminate();
          },
        };
      } catch (err) {
        terminated = true;
        await worker.terminate().catch(() => undefined);
        throw err;
      }
    },
  };
}
