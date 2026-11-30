import { Worker, type ResourceLimits } from 'node:worker_threads';
import type {
  ContextItem,
  ContractBundle,
  GuardEvalContext,
  GuardVote,
  KitDefinition,
  KitInstance,
  KitManifest,
  QueryByIndex,
  ReadOnlyTenantStoreView,
  RuntimeContext,
  RuntimeHandles,
  StoredEvent,
  TenantCommitRequest,
} from '@neusym/sdk';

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

/**
 * Wraps an untrusted 3rd-party kit entrypoint in a dedicated `node:worker_threads` isolate with:
 * - ESM + CJS module resolution firewall (`fs`, `net`, `http`, `child_process`, `vm` blocked),
 * - stripped `process.env` and disabled `fetch`/`WebSocket` globals,
 * - V8 heap `resourceLimits`, and
 * - host-side `RuntimeContext` & Phase-1 read-only guard store enforcement (never trusting worker-echoed tenant/actor IDs).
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
        },
        resourceLimits,
      });

      let nextRpcId = 1;
      let nextCallSeq = 1;
      let terminated = false;

      const activeCalls = new Map<string, ActiveCallFrame>();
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

      worker.on('error', (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        failAllPending(
          Object.assign(new Error(`Isolated worker kit "${manifest.id}" crashed: ${msg}`), {
            code: CODE_ISOLATE_CRASHED,
          })
        );
      });

      worker.on('exit', (code) => {
        if (!terminated && code !== 0) {
          failAllPending(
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
            entry.reject(
              Object.assign(new Error(String(msg.message ?? 'Worker kit error')), {
                ...(typeof msg.code === 'string' ? { code: msg.code } : {}),
              })
            );
          }
          return;
        }

        if (msg.dir !== 'w2h') return;
        const rpcId = msg.rpcId as number;
        try {
          const op = msg.op as string;
          let result: unknown;

          if (op.startsWith('store.')) {
            const frame = activeCalls.get(String(msg.callToken ?? ''));
            if (!frame) {
              throw Object.assign(new Error('Invalid or expired isolate call token.'), {
                code: 'CONTEXT_NOT_ISSUED',
              });
            }
            if (frame.guardStore) {
              // Phase 1 guard evaluation: strictly read-only store view!
              if (op === 'store.commit' || op === 'store.acquireFence') {
                throw Object.assign(
                  new Error(`Guard Phase 1 is read-only inside isolated kit "${manifest.id}".`),
                  { code: 'PHASE1_WRITE_FORBIDDEN' }
                );
              }
              if (op === 'store.get') {
                result = await frame.guardStore.get(msg.collection as string, msg.id as string);
              } else if (op === 'store.query') {
                result = await frame.guardStore.query(msg.collection as string, msg.filter as QueryByIndex);
              } else if (op === 'store.getFenceEpoch') {
                result = await frame.guardStore.getFenceEpoch(msg.scope as string);
              } else if (op === 'store.getRecoveryMode') {
                result = await frame.guardStore.getRecoveryMode();
              }
            } else {
              const store = handles.storeFor(frame.ctx);
              if (op === 'store.get') {
                result = await store.get(msg.collection as string, msg.id as string);
              } else if (op === 'store.query') {
                result = await store.query(msg.collection as string, msg.filter as QueryByIndex);
              } else if (op === 'store.commit') {
                result = await store.commit(msg.request as TenantCommitRequest);
              } else if (op === 'store.acquireFence') {
                result = await store.acquireFence(msg.scope as string);
              } else if (op === 'store.getFenceEpoch') {
                result = await store.getFenceEpoch(msg.scope as string);
              } else if (op === 'store.getRecoveryMode') {
                result = await store.getRecoveryMode();
              }
            }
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
            if (msg.hasCtxFirst) {
              const frame = activeCalls.get(String(msg.callToken ?? ''));
              if (!frame) {
                throw Object.assign(new Error('Invalid or expired isolate call token.'), {
                  code: 'CONTEXT_NOT_ISSUED',
                });
              }
              if (frame.guardStore) {
                // Ensure host-side Phase 1 guard engine checks apply if called outside guard AsyncLocalStorage!
              }
              result = await fn.call(targetPort, frame.ctx, ...(msg.args as unknown[]));
            } else {
              result = await fn.call(targetPort, ...(msg.args as unknown[]));
            }
          }

          worker.postMessage({ dir: 'w2h_reply', rpcId, ok: true, result });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          const code = (err as { code?: unknown } | null)?.code;
          worker.postMessage({
            dir: 'w2h_reply',
            rpcId,
            ok: false,
            message,
            ...(typeof code === 'string' ? { code } : {}),
          });
        }
      });

      const callWorker = <T>(payload: Record<string, unknown>, frame?: ActiveCallFrame): Promise<T> => {
        if (terminated) {
          return Promise.reject(
            Object.assign(new Error(`Isolated kit "${manifest.id}" is stopped.`), { code: CODE_ISOLATE_CRASHED })
          );
        }
        const rpcId = nextRpcId++;
        const callToken = frame ? `tok_${manifest.id}_${nextCallSeq++}` : undefined;
        if (callToken && frame) {
          activeCalls.set(callToken, frame);
        }
        const ctxMeta =
          callToken && frame
            ? {
                callToken,
                tenantId: frame.ctx.tenantId,
                traceId: frame.ctx.traceId,
                ...(frame.ctx.actorId !== undefined ? { actorId: frame.ctx.actorId } : {}),
                ...(frame.ctx.taskId !== undefined ? { taskId: frame.ctx.taskId } : {}),
                ...(frame.ctx.runId !== undefined ? { runId: frame.ctx.runId } : {}),
                ...(frame.ctx.sessionId !== undefined ? { sessionId: frame.ctx.sessionId } : {}),
                mode: frame.ctx.mode,
                capture: frame.ctx.capture,
                level: frame.ctx.level,
                nowMsVal: frame.ctx.nowMs(),
                nowIsoVal: frame.ctx.nowIso(),
              }
            : undefined;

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
            facade[methodName] = (ctx: RuntimeContext, ...args: unknown[]) =>
              callWorker({ kind: 'port', port: portSpec, member: methodName, args }, { ctx });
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
            terminated = true;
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
