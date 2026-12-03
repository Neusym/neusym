import { A2A_PORT, type A2aPort } from '@neusym/contract-a2a';
import type { A2aMessage } from '@neusym/contract-a2a-transport';
import {
  EVENT_ROUTER_PORT,
  type EventRouteDefinition,
  type EventRouteMode,
  type EventRouterPort,
  type RoutingDecisionStatus,
} from '@neusym/contract-event-router';
import { INTAKE_PORT, type IntakePort } from '@neusym/contract-intake';
import type { Kernel } from '@neusym/kernel';
import type { StoredEvent } from '@neusym/sdk';
import {
  headerValue,
  HttpError,
  mapDomainError,
  parseJsonBody,
  readRawBody,
  RESPONSE_TAKEN,
  SECURITY_HEADERS,
  sendJson,
} from '../http.js';
import { EVENT_STREAM_FIELDS } from '../event-stream-fields.js';
import { apiSourceOf, type RouteHandler, type RouteHandlers, type RouteScope } from './scope.js';

/** Events one read of a stream takes; a full page is followed by another read at once. */
const EVENT_STREAM_PAGE = 200;
/** A stream reads when the kernel says its tenant's log changed; this poll only catches what no hint named. */
const DEFAULT_EVENT_STREAM_POLL_MS = 15_000;
const DEFAULT_MAX_EVENT_STREAMS = 64;
const DEFAULT_MAX_EVENT_STREAMS_PER_TENANT = 8;
const DEFAULT_MAX_EVENT_STREAM_SECONDS = 900;
const DEFAULT_EVENT_STREAM_KEEPALIVE_MS = 15_000;
const DEFAULT_EVENT_STREAM_DRAIN_TIMEOUT_MS = 30_000;
const EVENT_CURSOR_RE = /^\d{1,15}$/;

function projectStreamEvent(ev: StoredEvent): Record<string, unknown> {
  const out: Record<string, unknown> = {
    seq: ev.seq,
    id: ev.id,
    type: ev.type,
    source: ev.source,
    occurredAt: ev.occurredAt,
    ...(ev.taskId !== undefined ? { taskId: ev.taskId } : {}),
    ...(ev.runId !== undefined ? { runId: ev.runId } : {}),
    ...(ev.actorId !== undefined ? { actorId: ev.actorId } : {}),
    ...(ev.sessionId !== undefined ? { sessionId: ev.sessionId } : {}),
  };
  const allowedFields = EVENT_STREAM_FIELDS[ev.type];
  if (allowedFields && ev.payload !== null && typeof ev.payload === 'object' && !Array.isArray(ev.payload)) {
    const raw = ev.payload as Record<string, unknown>;
    const projected: Record<string, string | number | boolean> = {};
    for (const field of allowedFields) {
      if (!Object.hasOwn(raw, field)) continue;
      const val = raw[field];
      if (typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean') {
        projected[field] = val;
      }
    }
    out.payload = projected;
  }
  return out;
}

/** The server's open event streams (`GET /events/stream`). */
export interface EventStreams {
  /** Streams open now; one is counted until its socket closes. */
  readonly size: number;
  /** Answers `GET /events/stream`. */
  readonly handler: RouteHandler;
  /** Follows the current kernel's change hints, once a stream has listened (a reload swapped it). */
  followCurrentKernel(): void;
  /** Stops following the kernel and ends every stream: the server is closing. */
  closeAll(): void;
}

/**
 * Opens and tracks the server's event streams. A stream outlives the request that opened it, so it
 * reads whichever kernel is current (`server.currentKernel`), and none opens while the server closes.
 */
export function createEventStreams(
  scope: RouteScope,
  server: { currentKernel(): Kernel; isClosing(): boolean }
): EventStreams {
  const { options, kernel } = scope;
  const eventStreamPollMs = Math.max(10, options.eventStreamPollMs ?? DEFAULT_EVENT_STREAM_POLL_MS);
  const maxEventStreams = Math.max(1, options.maxEventStreams ?? DEFAULT_MAX_EVENT_STREAMS);
  const maxEventStreamsPerTenant = Math.max(
    1,
    options.maxEventStreamsPerTenant ?? DEFAULT_MAX_EVENT_STREAMS_PER_TENANT
  );
  const maxEventStreamMs = Math.max(1, options.maxEventStreamSeconds ?? DEFAULT_MAX_EVENT_STREAM_SECONDS) * 1_000;
  const eventStreamKeepAliveMs = Math.max(100, options.eventStreamKeepAliveMs ?? DEFAULT_EVENT_STREAM_KEEPALIVE_MS);
  const eventStreamDrainTimeoutMs = Math.max(
    100,
    options.eventStreamDrainTimeoutMs ?? DEFAULT_EVENT_STREAM_DRAIN_TIMEOUT_MS
  );
  interface ActiveEventStream {
    readonly tenantId: string;
    close(destroySocket?: boolean): void;
  }
  const activeStreams = new Set<ActiveEventStream>();
  const activeStreamsByTenant = new Map<string, Set<ActiveEventStream>>();
  // Streams to wake when the kernel says their tenant's log changed, by tenant. The kernel can be
  // swapped by a reload, so the hint is followed on whichever kernel is current.
  const streamWakers = new Map<string, Set<() => void>>();
  let watchedKernel: Kernel | undefined;
  let unwatchKernel: (() => void) | undefined;
  const followKernel = (): void => {
    const activeKernel = server.currentKernel();
    if (watchedKernel === activeKernel) return;
    unwatchKernel?.();
    const watched = activeKernel;
    watchedKernel = watched;
    unwatchKernel =
      typeof watched.watchEvents === 'function'
        ? watched.watchEvents((tenantId) => {
            for (const wake of [...(streamWakers.get(tenantId) ?? [])]) wake();
          })
        : undefined;
  };

  const handler: RouteHandler = async ({ principal, req, res, parsedUrl }) => {
      if (server.isClosing()) {
        throw new HttpError(503, 'SERVER_OVERLOADED', 'Server is shutting down.');
      }

      const lastEventIdHeader = headerValue(req, 'last-event-id');
      const afterSeqParam = parsedUrl.searchParams.get('afterSeq');
      const rawCursor =
        lastEventIdHeader !== undefined
          ? lastEventIdHeader.trim()
          : afterSeqParam !== null
            ? afterSeqParam.trim()
            : undefined;

      let cursor: number;
      if (rawCursor !== undefined) {
        if (!EVENT_CURSOR_RE.test(rawCursor)) {
          throw new HttpError(400, 'INVALID_CURSOR', 'Event stream cursor must be a 1 to 15 digit non-negative integer.');
        }
        cursor = Number(rawCursor);
      } else {
        const latest = await kernel.readEvents(principal.tenantId, { order: 'desc', limit: 1 });
        cursor = latest[0]?.seq ?? 0;
      }

      // Re-check shutdown and stream concurrency limits after async tail read.
      if (server.isClosing()) {
        throw new HttpError(503, 'SERVER_OVERLOADED', 'Server is shutting down.');
      }
      const tenantSet = activeStreamsByTenant.get(principal.tenantId);
      if (activeStreams.size >= maxEventStreams || (tenantSet?.size ?? 0) >= maxEventStreamsPerTenant) {
        throw new HttpError(
          429,
          'STREAM_LIMIT_REACHED',
          'Maximum concurrent event stream connections reached.'
        );
      }

      req.setTimeout(0);
      res.setTimeout(0);
      res.writeHead(200, {
        ...SECURITY_HEADERS,
        'content-type': 'text/event-stream; charset=utf-8',
        'x-accel-buffering': 'no',
        connection: 'close',
      });
      res.flushHeaders?.();

      // `streamClosed`: no more polls or writes. `released`: no longer counted against
      // `maxEventStreams` / `maxEventStreamsPerTenant`, which waits for the socket to close.
      let streamClosed = false;
      let released = false;
      let polling = false;
      // A hint (or a full page) came while a read was running: read again when it ends.
      let readAgain = false;
      let waitingForDrain = false;
      let pollTimer: ReturnType<typeof setInterval> | undefined;
      let keepAliveTimer: ReturnType<typeof setInterval> | undefined;
      let maxAgeTimer: ReturnType<typeof setTimeout> | undefined;
      let drainTimer: ReturnType<typeof setTimeout> | undefined;

      const onDrain = () => {
        waitingForDrain = false;
        if (drainTimer !== undefined) {
          clearTimeout(drainTimer);
          drainTimer = undefined;
        }
        // Reads stopped while the client caught up; what came meanwhile goes now.
        void runPoll();
      };

      const stop = () => {
        if (streamClosed) return;
        streamClosed = true;
        if (pollTimer !== undefined) {
          clearInterval(pollTimer);
          pollTimer = undefined;
        }
        if (keepAliveTimer !== undefined) {
          clearInterval(keepAliveTimer);
          keepAliveTimer = undefined;
        }
        if (maxAgeTimer !== undefined) {
          clearTimeout(maxAgeTimer);
          maxAgeTimer = undefined;
        }
        res.removeListener('drain', onDrain);
        const wakers = streamWakers.get(principal.tenantId);
        if (wakers) {
          wakers.delete(wake);
          if (wakers.size === 0) streamWakers.delete(principal.tenantId);
        }
      };

      const release = () => {
        if (released) return;
        released = true;
        if (drainTimer !== undefined) {
          clearTimeout(drainTimer);
          drainTimer = undefined;
        }
        activeStreams.delete(streamHandle);
        const perTenant = activeStreamsByTenant.get(principal.tenantId);
        if (perTenant) {
          perTenant.delete(streamHandle);
          if (perTenant.size === 0) activeStreamsByTenant.delete(principal.tenantId);
        }
      };

      const streamHandle: ActiveEventStream = {
        tenantId: principal.tenantId,
        close(destroySocket = false) {
          stop();
          if (destroySocket || res.destroyed) {
            res.destroy();
            release();
            return;
          }
          if (!res.writableEnded) res.end();
          // `end()` flushes what is buffered first, which a client that stopped reading never lets
          // finish. Until the socket closes the stream keeps its place under the limits, or a
          // stalled client could open stream after stream; and the socket is destroyed when the
          // drain deadline passes (the one already running if the stream was waiting for `drain`).
          if (!released && drainTimer === undefined) {
            drainTimer = setTimeout(() => {
              streamHandle.close(true);
            }, eventStreamDrainTimeoutMs);
            drainTimer.unref?.();
          }
        },
      };

      const writeChunk = (chunk: string): boolean => {
        if (streamClosed || res.destroyed || res.writableEnded) {
          streamHandle.close(false);
          return false;
        }
        const ok = res.write(chunk);
        if (!ok && !waitingForDrain) {
          waitingForDrain = true;
          drainTimer = setTimeout(() => {
            streamHandle.close(true);
          }, eventStreamDrainTimeoutMs);
          drainTimer.unref?.();
          res.once('drain', onDrain);
        }
        return ok;
      };

      const runPoll = async (): Promise<void> => {
        if (streamClosed || waitingForDrain) return;
        if (polling) {
          readAgain = true;
          return;
        }
        polling = true;
        try {
          do {
            readAgain = false;
            // The stream outlives the request that opened it: it reads whichever kernel is current.
            const events = await server.currentKernel().readEvents(principal.tenantId, {
              afterSeq: cursor,
              limit: EVENT_STREAM_PAGE,
            });
            for (const ev of events) {
              if (streamClosed) break;
              cursor = ev.seq;
              const projected = projectStreamEvent(ev);
              const frame = `id: ${ev.seq}\nevent: ${ev.type}\ndata: ${JSON.stringify(projected)}\n\n`;
              if (!writeChunk(frame)) break;
            }
            // A full page means more may be waiting.
            if (events.length === EVENT_STREAM_PAGE) readAgain = true;
          } while (readAgain && !streamClosed && !waitingForDrain);
        } catch {
          streamHandle.close(true);
        } finally {
          polling = false;
        }
      };
      const wake = (): void => {
        void runPoll();
      };

      activeStreams.add(streamHandle);
      followKernel();
      let wakers = streamWakers.get(principal.tenantId);
      if (!wakers) {
        wakers = new Set<() => void>();
        streamWakers.set(principal.tenantId, wakers);
      }
      wakers.add(wake);
      let bucket = activeStreamsByTenant.get(principal.tenantId);
      if (!bucket) {
        bucket = new Set<ActiveEventStream>();
        activeStreamsByTenant.set(principal.tenantId, bucket);
      }
      bucket.add(streamHandle);

      req.on('close', () => streamHandle.close(false));
      // The response closes once its socket is done with it (flushed, or the connection is gone).
      res.on('close', () => {
        stop();
        release();
      });
      res.on('error', () => streamHandle.close(true));

      writeChunk(': connected\n\n');

      pollTimer = setInterval(() => {
        void runPoll();
      }, eventStreamPollMs);
      pollTimer.unref?.();

      keepAliveTimer = setInterval(() => {
        if (!streamClosed && !waitingForDrain) {
          writeChunk(': keepalive\n\n');
        }
      }, eventStreamKeepAliveMs);
      keepAliveTimer.unref?.();

      maxAgeTimer = setTimeout(() => {
        streamHandle.close(false);
      }, maxEventStreamMs);
      maxAgeTimer.unref?.();

      // The first read runs only now that the stream listens for its tenant's hints. Without a
      // cursor it starts from the tail read above, and an event committed between that read and
      // the waker going in had its hint go to no one: it would wait for the fallback poll.
      void runPoll();
      return RESPONSE_TAKEN;
  };

  return {
    get size() {
      return activeStreams.size;
    },
    handler,
    followCurrentKernel: () => {
      if (watchedKernel !== undefined) followKernel();
    },
    closeAll: () => {
      unwatchKernel?.();
      unwatchKernel = undefined;
      for (const stream of [...activeStreams]) {
        stream.close(false);
      }
    },
  };
}

/**
 * The event routes: the live event stream (`GET /events/stream`, see `createEventStreams`),
 * ingesting outside events through intake@1, the event router's routes and decisions, and agent-to-
 * agent exchanges (a2a@1).
 */
export function createEventRoutes(scope: RouteScope, streams: EventStreams) {
  const { kernel, maxBodyBytes, apiProducers, makeContext } = scope;
  return {
    'events.stream': streams.handler,

    // a2a@1
    'a2a.agent_card': async ({ principal, req, res }) => {
      const a2a = kernel.getPort<A2aPort>(A2A_PORT);
      if (!a2a) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${A2A_PORT}" is not loaded.`);
      const card = await a2a.getAgentCard(makeContext(principal, req));
      sendJson(res, 200, card);
      return;
    },

    'a2a.rpc': async ({ principal, req, res, params, method }) => {
      const a2a = kernel.getPort<A2aPort>(A2A_PORT);
      if (!a2a) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${A2A_PORT}" is not loaded.`);
      const body = parseJsonBody(await readRawBody(req, maxBodyBytes));
      const rpcId = body.id ?? null;
      if (body.jsonrpc !== '2.0' || typeof body.method !== 'string') {
        sendJson(res, 200, {
          jsonrpc: '2.0',
          id: rpcId,
          error: { code: -32600, message: 'Invalid JSON-RPC 2.0 request.' },
        });
        return;
      }
      const rpcParams =
        body.params && typeof body.params === 'object' && !Array.isArray(body.params)
          ? (body.params as Record<string, unknown>)
          : {};
      const ctx = makeContext(principal, req);
      try {
        if (body.method === 'message/send') {
          const externalTaskId =
            typeof rpcParams.id === 'string' && rpcParams.id.trim().length > 0
              ? rpcParams.id.trim()
              : ctx.nextId('a2a');
          const message = rpcParams.message as A2aMessage | undefined;
          if (!message || typeof message !== 'object' || !Array.isArray(message.parts)) {
            sendJson(res, 200, {
              jsonrpc: '2.0',
              id: rpcId,
              error: { code: -32602, message: 'message/send requires params.message.parts.' },
            });
            return;
          }
          const task = await a2a.admitInboundTask(ctx, {
            externalTaskId,
            ...(typeof rpcParams.contextId === 'string' ? { contextId: rpcParams.contextId } : {}),
            peerId: principal.actorId,
            message,
            ...(rpcParams.metadata && typeof rpcParams.metadata === 'object' && !Array.isArray(rpcParams.metadata)
              ? { metadata: rpcParams.metadata as Readonly<Record<string, unknown>> }
              : {}),
          });
          await kernel.settleEvents();
          sendJson(res, 200, { jsonrpc: '2.0', id: rpcId, result: task });
          return;
        }
        if (body.method === 'tasks/get') {
          const taskId = typeof rpcParams.id === 'string' ? rpcParams.id.trim() : '';
          if (!taskId) {
            sendJson(res, 200, {
              jsonrpc: '2.0',
              id: rpcId,
              error: { code: -32602, message: 'tasks/get requires params.id.' },
            });
            return;
          }
          const task = await a2a.getInboundTaskStatus(ctx, taskId);
          if (!task) {
            sendJson(res, 200, {
              jsonrpc: '2.0',
              id: rpcId,
              error: { code: -32001, message: `Task "${taskId}" not found.` },
            });
            return;
          }
          sendJson(res, 200, { jsonrpc: '2.0', id: rpcId, result: task });
          return;
        }
        if (body.method === 'tasks/cancel') {
          const taskId = typeof rpcParams.id === 'string' ? rpcParams.id.trim() : '';
          if (!taskId) {
            sendJson(res, 200, {
              jsonrpc: '2.0',
              id: rpcId,
              error: { code: -32602, message: 'tasks/cancel requires params.id.' },
            });
            return;
          }
          const task = await a2a.cancelInboundTask(ctx, taskId);
          await kernel.settleEvents();
          if (!task) {
            sendJson(res, 200, {
              jsonrpc: '2.0',
              id: rpcId,
              error: { code: -32001, message: `Task "${taskId}" not found.` },
            });
            return;
          }
          sendJson(res, 200, { jsonrpc: '2.0', id: rpcId, result: task });
          return;
        }
        sendJson(res, 200, {
          jsonrpc: '2.0',
          id: rpcId,
          error: { code: -32601, message: `Unsupported A2A method "${body.method}".` },
        });
      } catch (err) {
        const httpErr = mapDomainError(err);
        sendJson(res, 200, {
          jsonrpc: '2.0',
          id: rpcId,
          error: { code: -32000, message: httpErr.message, data: { code: httpErr.code } },
        });
      }
      return;
    },

    'events.ingest': async ({ principal, req, res }) => {
      const intake = kernel.getPort<IntakePort>(INTAKE_PORT);
      if (!intake) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${INTAKE_PORT}" is not loaded.`);
      const body = parseJsonBody(await readRawBody(req, maxBodyBytes));
      const eventType = typeof body.eventType === 'string' ? body.eventType.trim() : '';
      const eventId = typeof body.eventId === 'string' ? body.eventId.trim() : '';
      if (!eventType || !eventId) {
        throw new HttpError(400, 'INVALID_EVENT', 'Fields "eventId" and "eventType" must be non-empty strings.');
      }
      const defaultApiSource = apiSourceOf(principal);
      const source =
        typeof body.source === 'string' && body.source.trim().length > 0 ? body.source.trim() : defaultApiSource;
      const givenToken = typeof body.producerToken === 'string' ? body.producerToken : undefined;
      // Authenticated operator ingesting under their own `api:<tenant>:<actorId>` source uses a
      // server-bound token, registered for their tenant only.
      const ownProducer =
        givenToken === undefined && source === defaultApiSource ? apiProducers.producer(source) : undefined;
      const intentKey =
        typeof body.intentKey === 'string' && body.intentKey.trim().length > 0 ? body.intentKey.trim() : undefined;
      const subjectId =
        typeof body.subjectId === 'string' && body.subjectId.trim().length > 0 ? body.subjectId.trim() : undefined;
      let eventTimestampMs: number | undefined;
      if (body.eventTimestampMs !== undefined) {
        if (typeof body.eventTimestampMs !== 'number' || !Number.isFinite(body.eventTimestampMs)) {
          throw new HttpError(400, 'INVALID_EVENT', 'Field "eventTimestampMs" must be a finite number.');
        }
        eventTimestampMs = body.eventTimestampMs;
      }
      const ctx = makeContext(principal, req);
      const ingest = async () => {
        const producerToken = ownProducer !== undefined ? await ownProducer.token(intake, ctx) : givenToken;
        return intake.ingestEvent(ctx, {
          source,
          eventId,
          eventType,
          declaredTenantId: principal.tenantId,
          ...(producerToken !== undefined ? { producerToken } : {}),
          ...(intentKey !== undefined ? { intentKey } : {}),
          ...(eventTimestampMs !== undefined ? { eventTimestampMs } : {}),
          ...(subjectId !== undefined ? { subjectId } : {}),
          ...(body.payload !== undefined ? { payload: body.payload } : {}),
        });
      };
      let decision = await ingest();
      // Intake no longer knows the token this process registered for the caller (its live set
      // moved past it): register it again and ingest once more. A refused event claimed nothing.
      if (
        ownProducer !== undefined &&
        (decision.code === 'UNKNOWN_PRODUCER' || decision.code === 'SPOOFED_PRODUCER')
      ) {
        ownProducer.forget(intake, ctx);
        decision = await ingest();
      }
      await kernel.settleEvents();
      if (decision.status === 'deduplicated') {
        sendJson(res, 200, { accepted: false, status: 'deduplicated', storedEventId: decision.storedEventId, eventId, source });
        return;
      }
      if (decision.status !== 'accepted') {
        throw new HttpError(403, decision.code ?? 'INTAKE_REJECTED', decision.reason ?? 'External event rejected.');
      }
      sendJson(res, 202, {
        accepted: true,
        status: 'accepted',
        storedEventId: decision.storedEventId,
        eventId,
        eventType,
        source,
      });
      return;
    },

    'event_routes.list': async ({ principal, req, res, parsedUrl }) => {
      const router = kernel.getPort<EventRouterPort>(EVENT_ROUTER_PORT);
      if (!router) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${EVENT_ROUTER_PORT}" is not loaded.`);
      const modeParam = parsedUrl.searchParams.get('mode') ?? undefined;
      if (modeParam !== undefined && modeParam !== 'rule' && modeParam !== 'semantic_llm' && modeParam !== 'hybrid') {
        throw new HttpError(400, 'INVALID_EVENT_ROUTE', 'Query "mode" must be rule, semantic_llm, or hybrid.');
      }
      const enabledOnly = parsedUrl.searchParams.get('enabledOnly') === 'true';
      const ctx = makeContext(principal, req);
      const routes = await router.listRoutes(ctx, {
        ...(modeParam !== undefined ? { mode: modeParam as EventRouteMode } : {}),
        ...(enabledOnly ? { enabledOnly: true } : {}),
      });
      sendJson(res, 200, { routes });
      return;
    },

    'event_routes.register': async ({ principal, req, res }) => {
      const router = kernel.getPort<EventRouterPort>(EVENT_ROUTER_PORT);
      if (!router) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${EVENT_ROUTER_PORT}" is not loaded.`);
      const body = parseJsonBody(await readRawBody(req, maxBodyBytes));
      if (
        typeof body.id !== 'string' ||
        typeof body.description !== 'string' ||
        (body.mode !== 'rule' && body.mode !== 'semantic_llm' && body.mode !== 'hybrid') ||
        body.target === null ||
        typeof body.target !== 'object' ||
        Array.isArray(body.target)
      ) {
        throw new HttpError(
          400,
          'INVALID_EVENT_ROUTE',
          'Event route requires id, description, mode (rule|semantic_llm|hybrid), and target object.'
        );
      }
      const ctx = makeContext(principal, req);
      // A route the kit refuses is `400 INVALID_EVENT_ROUTE` with its reason (mapDomainError); any
      // other failure, such as the store's, is a 500 whose message the client never sees.
      const route = await router.registerRoute(ctx, body as unknown as EventRouteDefinition);
      sendJson(res, 201, { route });
      return;
    },

    'event_routes.remove': async ({ principal, req, res, params }) => {
      const router = kernel.getPort<EventRouterPort>(EVENT_ROUTER_PORT);
      if (!router) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${EVENT_ROUTER_PORT}" is not loaded.`);
      const routeId = params.id!;
      const ctx = makeContext(principal, req);
      const removed = await router.removeRoute(ctx, routeId);
      if (!removed) {
        throw new HttpError(404, 'EVENT_ROUTE_NOT_FOUND', `Event route "${routeId}" not found.`);
      }
      sendJson(res, 200, { removed: true, id: routeId });
      return;
    },

    'event_routes.decisions.list': async ({ principal, req, res, parsedUrl }) => {
      const router = kernel.getPort<EventRouterPort>(EVENT_ROUTER_PORT);
      if (!router) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${EVENT_ROUTER_PORT}" is not loaded.`);
      const statusParam = parsedUrl.searchParams.get('status') ?? undefined;
      const validStatuses: ReadonlySet<string> = new Set([
        'pending_llm_check',
        'routed',
        'ignored',
        'escalated',
        'failed',
      ]);
      if (statusParam !== undefined && !validStatuses.has(statusParam)) {
        throw new HttpError(400, 'INVALID_EVENT_ROUTE', `Unknown routing decision status "${statusParam}".`);
      }
      const sourceEventId = parsedUrl.searchParams.get('sourceEventId') ?? undefined;
      const limitRaw = parsedUrl.searchParams.get('limit');
      const limit = limitRaw !== null && /^\d+$/.test(limitRaw) ? Math.min(200, Math.max(1, Number(limitRaw))) : undefined;
      const ctx = makeContext(principal, req);
      const decisions = await router.listDecisions(ctx, {
        ...(statusParam !== undefined ? { status: statusParam as RoutingDecisionStatus } : {}),
        ...(sourceEventId !== undefined ? { sourceEventId } : {}),
        ...(limit !== undefined ? { limit } : {}),
      });
      sendJson(res, 200, { decisions });
      return;
    },
  } satisfies RouteHandlers;
}
