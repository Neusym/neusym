import {
  CODE_MCP_INVALID_IDEMPOTENCY_KEY,
  CODE_MCP_SERVER_UNKNOWN,
  CODE_MCP_TOOL_NOT_FOUND,
  MCP_IDEMPOTENCY_KEY_HEADER,
  computeMcpSchemaSha256,
  MCP_TRANSPORT_CONTRACT,
  type McpCallToolRequest,
  type McpCallToolResult,
  type McpListToolsRequest,
  type McpRemoteToolDescriptor,
  type McpTransportDriver,
} from '@neusym/contract-mcp-transport';
import type { DriverDefinition, DriverManifest } from '@neusym/sdk';
import driverJson from '../driver.json' with { type: 'json' };

export const HTTP_MCP_TRANSPORT_MANIFEST: DriverManifest = driverJson as DriverManifest;

export const CODE_MCP_HTTP_ERROR = 'MCP_HTTP_ERROR' as const;
export const CODE_MCP_TIMEOUT = 'MCP_TIMEOUT' as const;
export const CODE_MCP_PROTOCOL_ERROR = 'MCP_PROTOCOL_ERROR' as const;
export const CODE_MCP_RESPONSE_TOO_LARGE = 'MCP_RESPONSE_TOO_LARGE' as const;
export const CODE_MCP_INSECURE_URL = 'MCP_INSECURE_URL' as const;
export const CODE_MCP_SECRET_MISSING = 'MCP_SECRET_MISSING' as const;
export const CODE_MCP_ABORTED = 'MCP_ABORTED' as const;

const MAX_LIST_PAGES = 50;
const DEFAULT_MAX_STREAM_MS = 600_000;
const DEFAULT_MAX_SESSIONS = 1_000;
const DEFAULT_SESSION_IDLE_MS = 600_000;
/** The most close() waits for one server to answer its session DELETE. */
const CLOSE_TIMEOUT_MS = 5_000;
const MAX_REDIRECTS = 5;
/** Redirects after which the same request (method, headers, body) is sent to the new location. */
const RESEND_REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 307, 308]);

export interface HttpMcpServerConfig {
  readonly url: string;
  readonly headers?: Readonly<Record<string, string>>;
  /** Optional key in leased `secrets` sent in `authHeader` (default `Authorization: Bearer <secret>`). */
  readonly authSecret?: string;
  readonly authHeader?: string;
  readonly authScheme?: string;
  readonly allowInsecureHttp?: boolean;
  readonly requestTimeoutMs?: number;
  readonly maxResponseBytes?: number;
  readonly protocolVersion?: string;
  /**
   * The longest an SSE response may stream (default 600 000 ms). While it streams, the call's
   * timeout applies to the gaps between chunks instead of to the whole call.
   */
  readonly maxStreamMs?: number;
}

export interface HttpMcpTransportOptions {
  readonly servers?: Readonly<Record<string, HttpMcpServerConfig>>;
  readonly secrets?: Readonly<Record<string, string>>;
  readonly clientName?: string;
  readonly clientVersion?: string;
  readonly fetchImpl?: typeof fetch;
  /**
   * Sessions kept at once, one per tenant and server (default 1000). A new one ends the least
   * recently used idle one (its DELETE is sent); sessions serving a call are never ended for it.
   */
  readonly maxSessions?: number;
  /** A session with no call for this long is ended and its DELETE sent (default 600 000 ms; 0 keeps it). */
  readonly sessionIdleMs?: number;
}

export interface HttpMcpTransportDriver extends McpTransportDriver {
  close(): Promise<void>;
  /**
   * Takes rotated secrets (the loader calls this when the vault hands out new values): every
   * request from now on sends the new `authSecret` value, and a request already sent finishes
   * with the one it went out with. A secret that is set now but missing or empty in `secrets`
   * would make later requests unauthenticated, so it is refused and nothing changes.
   */
  updateSecrets(secrets: Readonly<Record<string, string>>): void;
}

interface HttpSessionState {
  readonly serverName: string;
  sessionId?: string;
  initialized: boolean;
  initPromise?: Promise<void>;
  /** Calls using the session; it can be ended as idle only at zero. */
  users: number;
  idleTimer?: ReturnType<typeof setTimeout>;
}

interface JsonRpcResponse {
  readonly id?: unknown;
  readonly result?: unknown;
  readonly error?: { readonly code?: unknown; readonly message?: unknown; readonly data?: unknown };
}

function codedError(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validateServerUrl(serverName: string, spec: HttpMcpServerConfig): URL {
  let parsed: URL;
  try {
    parsed = new URL(spec.url);
  } catch {
    throw codedError(CODE_MCP_INSECURE_URL, `MCP HTTP server "${serverName}" has invalid URL "${spec.url}".`);
  }
  if (parsed.protocol === 'https:') return parsed;
  if (parsed.protocol === 'http:' && spec.allowInsecureHttp === true) return parsed;
  throw codedError(
    CODE_MCP_INSECURE_URL,
    `MCP HTTP server "${serverName}" must use https:// (got "${parsed.protocol}"); set allowInsecureHttp: true only for local testing.`
  );
}

/**
 * One request's time limit. It runs from before the request is sent until its body has been read,
 * not only until the headers arrive. For a streamed (SSE) body, `streaming()` turns it into an idle
 * limit: each chunk restarts it, and `maxStreamMs` caps the whole stream. The caller's signal
 * aborts it at any point.
 */
interface RequestDeadline {
  readonly signal: AbortSignal;
  /** Why the request was stopped, once it was. */
  readonly stoppedBy: () => 'timeout' | 'idle' | 'max-stream' | 'caller' | undefined;
  streaming(idleMs: number, maxStreamMs: number): void;
  /** A chunk arrived: restarts the idle limit while streaming. */
  touch(): void;
  done(): void;
}

function startDeadline(timeoutMs: number, external?: AbortSignal): RequestDeadline {
  const controller = new AbortController();
  let stoppedBy: 'timeout' | 'idle' | 'max-stream' | 'caller' | undefined;
  let idle = false;
  const stop = (why: 'timeout' | 'idle' | 'max-stream' | 'caller'): void => {
    if (stoppedBy !== undefined) return;
    stoppedBy = why;
    controller.abort();
  };
  let timer = setTimeout(() => stop('timeout'), timeoutMs);
  timer.unref();
  let maxTimer: ReturnType<typeof setTimeout> | undefined;
  const onExternalAbort = (): void => stop('caller');
  if (external) {
    if (external.aborted) stop('caller');
    else external.addEventListener('abort', onExternalAbort, { once: true });
  }
  return {
    signal: controller.signal,
    stoppedBy: () => stoppedBy,
    streaming(idleMs, maxStreamMs) {
      if (stoppedBy !== undefined || idle) return;
      idle = true;
      clearTimeout(timer);
      timer = setTimeout(() => stop('idle'), idleMs);
      timer.unref();
      maxTimer = setTimeout(() => stop('max-stream'), Math.max(idleMs, maxStreamMs));
      maxTimer.unref();
    },
    touch() {
      if (idle && stoppedBy === undefined) timer.refresh();
    },
    done() {
      clearTimeout(timer);
      clearTimeout(maxTimer);
      external?.removeEventListener('abort', onExternalAbort);
    },
  };
}

async function readBoundedText(
  response: Response,
  maxBytes: number,
  serverName: string,
  onChunk?: () => void
): Promise<string> {
  const contentLength = response.headers.get('content-length');
  if (contentLength && /^\d+$/.test(contentLength) && Number(contentLength) > maxBytes) {
    try {
      await response.body?.cancel();
    } catch {
      // ignore cancel errors
    }
    throw codedError(
      CODE_MCP_RESPONSE_TOO_LARGE,
      `MCP HTTP server "${serverName}" response Content-Length ${contentLength} exceeds maxResponseBytes (${maxBytes}).`
    );
  }

  if (!response.body) {
    const text = await response.text();
    if (new TextEncoder().encode(text).byteLength > maxBytes) {
      throw codedError(
        CODE_MCP_RESPONSE_TOO_LARGE,
        `MCP HTTP server "${serverName}" response exceeded maxResponseBytes (${maxBytes}).`
      );
    }
    return text;
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      onChunk?.();
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw codedError(
          CODE_MCP_RESPONSE_TOO_LARGE,
          `MCP HTTP server "${serverName}" response exceeded maxResponseBytes (${maxBytes}).`
        );
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder('utf-8').decode(merged);
}

/**
 * Sends a request without letting fetch follow redirects on its own: fetch would send the auth
 * header (a custom one such as `X-Api-Key` is not stripped) to any host, and over plain http.
 * A redirect to the same origin as the configured URL (scheme, host and port) is followed, up to
 * MAX_REDIRECTS, by sending the same request again; any other redirect fails with MCP_HTTP_ERROR.
 */
async function fetchSameOriginRedirects(
  fetchFn: typeof fetch,
  serverName: string,
  url: URL,
  init: RequestInit
): Promise<Response> {
  let target = url;
  for (let hop = 0; ; hop++) {
    const response = await fetchFn(target, { ...init, redirect: 'manual' });
    const isRedirect = response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400);
    if (!isRedirect) return response;
    const location = response.headers.get('location');
    try {
      await response.body?.cancel();
    } catch {
      // ignore cancel errors
    }
    let next: URL | undefined;
    try {
      next = location ? new URL(location, target) : undefined;
    } catch {
      next = undefined;
    }
    if (next !== undefined && next.origin === url.origin && RESEND_REDIRECT_STATUSES.has(response.status) && hop < MAX_REDIRECTS) {
      target = next;
      continue;
    }
    const where = next !== undefined ? `${next.origin}${next.pathname}` : 'an unreadable location';
    throw codedError(
      CODE_MCP_HTTP_ERROR,
      `MCP HTTP server "${serverName}" redirected (HTTP ${response.status}) to ${where}; only up to ${MAX_REDIRECTS} redirects (301, 302, 307, 308) to ${url.origin} are followed, so configure the URL it redirects to.`
    );
  }
}

/**
 * Whether `msg` is the answer to the request sent with `id`: a result or error under that id (a
 * server that echoes it as a string included), or an error under a null id, which JSON-RPC uses
 * when the server could not read the request's id.
 */
function answersRequest(msg: Record<string, unknown>, id: number): boolean {
  if (msg.id === id || msg.id === String(id)) return 'result' in msg || 'error' in msg;
  return msg.id === null && isPlainObject(msg.error);
}

/** `promise`, or MCP_ABORTED as soon as `signal` aborts (the promise itself keeps running). */
function untilAborted<T>(promise: Promise<T>, signal: AbortSignal | undefined, serverName: string): Promise<T> {
  if (!signal) return promise;
  const aborted = () => codedError(CODE_MCP_ABORTED, `MCP HTTP request to "${serverName}" was aborted.`);
  if (signal.aborted) return Promise.reject(aborted());
  return new Promise<T>((resolvePromise, rejectPromise) => {
    const onAbort = () => rejectPromise(aborted());
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolvePromise(value);
      },
      (err: unknown) => {
        signal.removeEventListener('abort', onAbort);
        rejectPromise(err);
      }
    );
  });
}

function parseSseJsonRpc(body: string, expectedId: number, serverName: string): JsonRpcResponse {
  const blocks = body.replace(/\r\n/g, '\n').split('\n\n');
  for (const block of blocks) {
    const dataLines: string[] = [];
    for (const rawLine of block.split('\n')) {
      if (rawLine.startsWith('data:')) {
        dataLines.push(rawLine.slice(5).trimStart());
      }
    }
    if (dataLines.length === 0) continue;
    const payload = dataLines.join('\n').trim();
    if (!payload || payload === '[DONE]') continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(payload);
    } catch {
      continue;
    }
    const candidates = Array.isArray(parsed) ? parsed : [parsed];
    for (const msg of candidates) {
      // Requests and notifications from the server, and answers to other requests, are skipped.
      if (isPlainObject(msg) && answersRequest(msg, expectedId)) return msg as JsonRpcResponse;
    }
  }
  throw codedError(
    CODE_MCP_PROTOCOL_ERROR,
    `MCP HTTP server "${serverName}" SSE stream did not contain a JSON-RPC response for id ${expectedId}.`
  );
}

function mapRpcError(
  serverName: string,
  method: string,
  error: { readonly code?: unknown; readonly message?: unknown }
): Error {
  const rpcCode = typeof error.code === 'number' ? error.code : undefined;
  const msg = typeof error.message === 'string' && error.message.length > 0 ? error.message : 'MCP JSON-RPC error';
  if (
    method === 'tools/call' &&
    (rpcCode === -32601 || (rpcCode === -32602 && /unknown tool|tool.*not found|not found/i.test(msg)))
  ) {
    return codedError(CODE_MCP_TOOL_NOT_FOUND, `MCP server "${serverName}": ${msg}`);
  }
  return codedError(
    CODE_MCP_PROTOCOL_ERROR,
    `MCP server "${serverName}" ${method} failed${rpcCode !== undefined ? ` (${rpcCode})` : ''}: ${msg}`
  );
}

export function createHttpMcpTransportDriver(
  options: HttpMcpTransportOptions = {}
): HttpMcpTransportDriver {
  const servers = options.servers ?? {};
  let secrets: Readonly<Record<string, string>> = options.secrets ?? {};
  const clientName = options.clientName ?? 'neusym';
  const clientVersion = options.clientVersion ?? '0.1.0';
  const fetchFn = options.fetchImpl ?? fetch;

  const validatedUrls = new Map<string, URL>();
  for (const [name, spec] of Object.entries(servers)) {
    validatedUrls.set(name, validateServerUrl(name, spec));
  }

  const maxSessions = Math.max(1, Math.floor(options.maxSessions ?? DEFAULT_MAX_SESSIONS));
  const sessionIdleMs = Math.max(0, options.sessionIdleMs ?? DEFAULT_SESSION_IDLE_MS);
  /** Least recently used first: a session used again moves to the end. */
  const sessions = new Map<string, HttpSessionState>();
  let nextRpcId = 1;

  const getServerSpec = (serverName: string): { spec: HttpMcpServerConfig; url: URL } => {
    if (!Object.hasOwn(servers, serverName)) {
      throw codedError(CODE_MCP_SERVER_UNKNOWN, `Unknown MCP server "${serverName}".`);
    }
    return { spec: servers[serverName]!, url: validatedUrls.get(serverName)! };
  };

  const buildHeaders = (
    serverName: string,
    spec: HttpMcpServerConfig,
    sessionId: string | undefined,
    extra?: Readonly<Record<string, string>>
  ): Record<string, string> => {
    const headers: Record<string, string> = {
      Accept: 'application/json, text/event-stream',
      'Content-Type': 'application/json',
      'MCP-Protocol-Version': spec.protocolVersion ?? '2025-03-26',
      ...(spec.headers ?? {}),
      ...(extra ?? {}),
    };
    if (sessionId) {
      headers['Mcp-Session-Id'] = sessionId;
    }
    if (spec.authSecret) {
      const secretVal = Object.hasOwn(secrets, spec.authSecret) ? secrets[spec.authSecret] : undefined;
      if (typeof secretVal !== 'string' || secretVal.length === 0) {
        throw codedError(
          CODE_MCP_SECRET_MISSING,
          `MCP HTTP server "${serverName}" requires secret "${spec.authSecret}".`
        );
      }
      const headerName = spec.authHeader ?? 'Authorization';
      const scheme = spec.authScheme ?? 'Bearer';
      headers[headerName] = scheme.length > 0 ? `${scheme} ${secretVal}` : secretVal;
    }
    return headers;
  };

  /** The error a request stopped by its deadline (or failing on its own) ends with. */
  const requestError = (
    serverName: string,
    deadline: RequestDeadline,
    timeoutMs: number,
    maxStreamMs: number,
    err: unknown
  ): Error => {
    switch (deadline.stoppedBy()) {
      case 'timeout':
        return codedError(CODE_MCP_TIMEOUT, `MCP HTTP server "${serverName}" timed out after ${timeoutMs}ms.`);
      case 'idle':
        return codedError(
          CODE_MCP_TIMEOUT,
          `MCP HTTP server "${serverName}" sent nothing on its event stream for ${timeoutMs}ms.`
        );
      case 'max-stream':
        return codedError(
          CODE_MCP_TIMEOUT,
          `MCP HTTP server "${serverName}" event stream ran past maxStreamMs (${maxStreamMs}ms).`
        );
      case 'caller':
        return codedError(CODE_MCP_ABORTED, `MCP HTTP request to "${serverName}" was aborted.`);
      default:
        break;
    }
    // This driver's own errors (a refused redirect, a missing secret, an oversized body) keep their code.
    const code = (err as { code?: unknown })?.code;
    if (err instanceof Error && typeof code === 'string' && code.startsWith('MCP_')) return err;
    const msg = err instanceof Error ? err.message : String(err);
    return codedError(CODE_MCP_HTTP_ERROR, `MCP HTTP request to "${serverName}" failed: ${msg}`);
  };

  /** Sends one request under `deadline`, which the caller ends (`done()`) after reading the body. */
  const sendRaw = async (
    serverName: string,
    spec: HttpMcpServerConfig,
    url: URL,
    session: HttpSessionState,
    body: Record<string, unknown>,
    deadline: RequestDeadline,
    extraHeaders?: Readonly<Record<string, string>>
  ): Promise<Response> => {
    const headers = buildHeaders(serverName, spec, session.sessionId, extraHeaders);
    const response = await fetchSameOriginRedirects(fetchFn, serverName, url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: deadline.signal,
    });
    const returnedSessionId = response.headers.get('mcp-session-id');
    if (returnedSessionId && returnedSessionId.trim().length > 0) {
      session.sessionId = returnedSessionId.trim();
    }
    return response;
  };

  /** Sends a notification and drops whatever body comes back. */
  const notify = async (
    serverName: string,
    spec: HttpMcpServerConfig,
    url: URL,
    session: HttpSessionState,
    body: Record<string, unknown>,
    timeoutMs: number,
    signal?: AbortSignal
  ): Promise<void> => {
    const deadline = startDeadline(timeoutMs, signal);
    try {
      const res = await sendRaw(serverName, spec, url, session, body, deadline);
      try {
        await res.body?.cancel();
      } catch {
        // ignore
      }
    } catch (err) {
      throw requestError(serverName, deadline, timeoutMs, spec.maxStreamMs ?? DEFAULT_MAX_STREAM_MS, err);
    } finally {
      deadline.done();
    }
  };

  const rpcCall = async (
    serverName: string,
    spec: HttpMcpServerConfig,
    url: URL,
    session: HttpSessionState,
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
    signal?: AbortSignal,
    extraHeaders?: Readonly<Record<string, string>>
  ): Promise<{ status: number; result?: unknown; expiredSession?: boolean }> => {
    const id = nextRpcId++;
    const maxStreamMs = spec.maxStreamMs ?? DEFAULT_MAX_STREAM_MS;
    const deadline = startDeadline(timeoutMs, signal);
    let response: Response;
    let text: string;
    try {
      response = await sendRaw(
        serverName,
        spec,
        url,
        session,
        { jsonrpc: '2.0', id, method, params },
        deadline,
        extraHeaders
      );

      if (response.status === 404 && session.sessionId) {
        try {
          await response.body?.cancel();
        } catch {
          // ignore
        }
        return { status: 404, expiredSession: true };
      }

      // A JSON body is read under the call's timeout. An event stream may carry progress for a
      // long call: the timeout then limits the silence between chunks, and maxStreamMs the stream.
      if ((response.headers.get('content-type') ?? '').toLowerCase().includes('text/event-stream')) {
        deadline.streaming(timeoutMs, maxStreamMs);
      }
      const maxBytes = spec.maxResponseBytes ?? 4 * 1024 * 1024;
      text = await readBoundedText(response, maxBytes, serverName, () => deadline.touch());
    } catch (err) {
      throw requestError(serverName, deadline, timeoutMs, maxStreamMs, err);
    } finally {
      deadline.done();
    }

    if (!response.ok) {
      throw codedError(
        CODE_MCP_HTTP_ERROR,
        `MCP HTTP server "${serverName}" returned HTTP ${response.status} on "${method}".`
      );
    }

    const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
    let parsed: JsonRpcResponse;
    if (contentType.includes('text/event-stream')) {
      parsed = parseSseJsonRpc(text, id, serverName);
    } else {
      let raw: unknown;
      try {
        raw = JSON.parse(text);
      } catch {
        throw codedError(
          CODE_MCP_PROTOCOL_ERROR,
          `MCP HTTP server "${serverName}" returned non-JSON body on "${method}".`
        );
      }
      if (Array.isArray(raw)) {
        const match = raw.find((m) => isPlainObject(m) && answersRequest(m, id));
        if (!isPlainObject(match)) {
          throw codedError(
            CODE_MCP_PROTOCOL_ERROR,
            `MCP HTTP server "${serverName}" batch response missing id ${id}.`
          );
        }
        parsed = match as JsonRpcResponse;
      } else if (isPlainObject(raw)) {
        if (!answersRequest(raw, id)) {
          throw codedError(
            CODE_MCP_PROTOCOL_ERROR,
            `MCP HTTP server "${serverName}" answered "${method}" (id ${id}) with a response for id ${JSON.stringify(raw.id ?? null)}.`
          );
        }
        parsed = raw as JsonRpcResponse;
      } else {
        throw codedError(
          CODE_MCP_PROTOCOL_ERROR,
          `MCP HTTP server "${serverName}" returned invalid JSON-RPC payload on "${method}".`
        );
      }
    }

    if (parsed.error && isPlainObject(parsed.error)) {
      throw mapRpcError(serverName, method, parsed.error);
    }
    return { status: response.status, result: parsed.result };
  };

  /** Ends a session on the server (best effort, bounded so a silent server holds nothing up). */
  const deleteRemoteSession = async (session: HttpSessionState): Promise<void> => {
    if (!session.sessionId || !Object.hasOwn(servers, session.serverName)) return;
    const spec = servers[session.serverName]!;
    const url = validatedUrls.get(session.serverName)!;
    const deadline = startDeadline(Math.min(spec.requestTimeoutMs ?? 30_000, CLOSE_TIMEOUT_MS));
    try {
      const res = await fetchSameOriginRedirects(fetchFn, session.serverName, url, {
        method: 'DELETE',
        headers: buildHeaders(session.serverName, spec, session.sessionId),
        signal: deadline.signal,
      });
      await res.body?.cancel();
    } catch {
      // Best-effort session teardown
    } finally {
      deadline.done();
    }
  };

  /** Drops a session from the map and ends it on the server. */
  const endSession = (key: string, session: HttpSessionState): void => {
    if (session.idleTimer !== undefined) clearTimeout(session.idleTimer);
    session.idleTimer = undefined;
    if (sessions.get(key) === session) sessions.delete(key);
    void deleteRemoteSession(session);
  };

  /** A call is done with the session; the last one out starts its idle clock. */
  const releaseSession = (key: string, session: HttpSessionState): void => {
    session.users = Math.max(0, session.users - 1);
    if (session.users > 0 || sessionIdleMs <= 0 || sessions.get(key) !== session) return;
    session.idleTimer = setTimeout(() => {
      session.idleTimer = undefined;
      if (session.users === 0) endSession(key, session);
    }, sessionIdleMs);
    session.idleTimer.unref();
  };

  /**
   * The session for a tenant and server, held for the caller (`users`) until releaseSession, so it
   * is not ended as idle or evicted while a call is starting or running on it.
   */
  const ensureSession = async (
    tenantId: string | undefined,
    serverName: string,
    signal?: AbortSignal
  ): Promise<{ spec: HttpMcpServerConfig; url: URL; session: HttpSessionState; key: string }> => {
    const { spec, url } = getServerSpec(serverName);
    const key = `${tenantId ?? 'default'}\u0000${serverName}`;
    let session = sessions.get(key);
    if (session) {
      sessions.delete(key);
      sessions.set(key, session);
    } else {
      // Past the cap, idle sessions are ended least recently used first. Sessions serving a call
      // are left alone, so the map may run over the cap by the calls in flight.
      for (const [oldKey, old] of sessions) {
        if (sessions.size < maxSessions) break;
        if (old.users === 0) endSession(oldKey, old);
      }
      session = { serverName, initialized: false, users: 0 };
      sessions.set(key, session);
    }
    session.users++;
    if (session.idleTimer !== undefined) {
      clearTimeout(session.idleTimer);
      session.idleTimer = undefined;
    }
    try {
      await startSession(session, spec, url, signal);
    } catch (err) {
      releaseSession(key, session);
      throw err;
    }
    return { spec, url, session, key };
  };

  const startSession = async (
    session: HttpSessionState,
    spec: HttpMcpServerConfig,
    url: URL,
    signal?: AbortSignal
  ): Promise<void> => {
    const serverName = session.serverName;
    if (!session.initialized) {
      let started = session.initPromise;
      if (!started) {
        // Every caller waits on this one start, so it carries no caller's signal: one caller
        // aborting must not fail it for the others. The request timeout bounds it, and each
        // caller stops waiting on its own signal below.
        const currentSession = session;
        const init = (async () => {
          const timeoutMs = spec.requestTimeoutMs ?? 30_000;
          await rpcCall(
            serverName,
            spec,
            url,
            currentSession,
            'initialize',
            {
              protocolVersion: spec.protocolVersion ?? '2025-03-26',
              capabilities: {},
              clientInfo: { name: clientName, version: clientVersion },
            },
            timeoutMs
          );
          await notify(
            serverName,
            spec,
            url,
            currentSession,
            { jsonrpc: '2.0', method: 'notifications/initialized', params: {} },
            timeoutMs
          );
          currentSession.initialized = true;
        })();
        currentSession.initPromise = init;
        started = init;
        // A failed start leaves the session to be started again by the next call.
        init.catch(() => {
          if (currentSession.initPromise !== init) return;
          currentSession.initPromise = undefined;
          currentSession.initialized = false;
          currentSession.sessionId = undefined;
        });
      }
      await untilAborted(started, signal, serverName);
    }
  };

  const callWithSessionRetry = async (
    tenantId: string | undefined,
    serverName: string,
    method: string,
    params: Record<string, unknown>,
    timeoutMsOverride?: number,
    signal?: AbortSignal,
    extraHeaders?: Readonly<Record<string, string>>
  ): Promise<unknown> => {
    for (let attempt = 0; attempt < 2; attempt++) {
      const { spec, url, session, key } = await ensureSession(tenantId, serverName, signal);
      const timeoutMs = timeoutMsOverride ?? spec.requestTimeoutMs ?? 30_000;
      let res: Awaited<ReturnType<typeof rpcCall>>;
      try {
        res = await rpcCall(serverName, spec, url, session, method, params, timeoutMs, signal, extraHeaders);
      } finally {
        releaseSession(key, session);
      }
      if (res.expiredSession && attempt === 0) {
        session.initialized = false;
        session.initPromise = undefined;
        session.sessionId = undefined;
        continue;
      }
      if (res.expiredSession) {
        throw codedError(
          CODE_MCP_HTTP_ERROR,
          `MCP HTTP server "${serverName}" rejected session with HTTP 404 after re-initialization.`
        );
      }
      return res.result;
    }
    throw codedError(CODE_MCP_HTTP_ERROR, `MCP HTTP server "${serverName}" failed session negotiation.`);
  };

  return {
    async listTools(request: McpListToolsRequest): Promise<readonly McpRemoteToolDescriptor[]> {
      const descriptors: McpRemoteToolDescriptor[] = [];
      let cursor: string | undefined;

      for (let page = 0; page < MAX_LIST_PAGES; page++) {
        const result = await callWithSessionRetry(
          request.tenantId,
          request.server,
          'tools/list',
          cursor !== undefined ? { cursor } : {},
          undefined,
          request.signal
        );
        if (!isPlainObject(result) || !Array.isArray(result.tools)) {
          throw codedError(
            CODE_MCP_PROTOCOL_ERROR,
            `MCP HTTP server "${request.server}" returned invalid tools/list payload.`
          );
        }
        for (const rawTool of result.tools) {
          if (!isPlainObject(rawTool) || typeof rawTool.name !== 'string' || rawTool.name.length === 0) {
            continue;
          }
          const inputSchema = isPlainObject(rawTool.inputSchema)
            ? rawTool.inputSchema
            : { type: 'object', properties: {} };
          descriptors.push({
            name: rawTool.name,
            ...(typeof rawTool.description === 'string' ? { description: rawTool.description } : {}),
            inputSchema,
            schemaSha256: computeMcpSchemaSha256(inputSchema),
          });
        }
        const nextCursor =
          typeof result.nextCursor === 'string' && result.nextCursor.length > 0 ? result.nextCursor : undefined;
        if (!nextCursor) break;
        cursor = nextCursor;
      }

      return descriptors;
    },

    async callTool(request: McpCallToolRequest): Promise<McpCallToolResult> {
      // The operation key travels as a header, so a server (or a gateway in front of it) that
      // deduplicates writes recognizes a retry of the same call.
      if (request.idempotencyKey !== undefined && !/^[\x21-\x7e]{1,255}$/.test(request.idempotencyKey)) {
        throw codedError(
          CODE_MCP_INVALID_IDEMPOTENCY_KEY,
          `MCP HTTP call to "${request.server}" has an idempotency key that is not 1-255 visible ASCII characters.`
        );
      }
      const result = await callWithSessionRetry(
        request.tenantId,
        request.server,
        'tools/call',
        { name: request.name, arguments: request.args },
        request.timeoutMs,
        request.signal,
        request.idempotencyKey !== undefined ? { [MCP_IDEMPOTENCY_KEY_HEADER]: request.idempotencyKey } : undefined
      );
      if (!isPlainObject(result)) {
        throw codedError(
          CODE_MCP_PROTOCOL_ERROR,
          `MCP HTTP server "${request.server}" returned invalid tools/call payload.`
        );
      }
      const content = Array.isArray(result.content)
        ? result.content
        : result.structuredContent !== undefined
          ? [{ type: 'json', data: result.structuredContent }]
          : [];
      return {
        content,
        isError: result.isError === true,
      };
    },

    async close(): Promise<void> {
      const active = [...sessions.values()];
      sessions.clear();
      for (const session of active) {
        if (session.idleTimer !== undefined) clearTimeout(session.idleTimer);
        session.idleTimer = undefined;
      }
      // A server that does not answer must not hold close() up: each DELETE is bounded.
      await Promise.all(active.map((session) => deleteRemoteSession(session)));
    },

    updateSecrets(next: Readonly<Record<string, string>>): void {
      // Everything is checked before anything changes, so a refused update leaves the old values.
      for (const [serverName, spec] of Object.entries(servers)) {
        if (!spec.authSecret) continue;
        const current = Object.hasOwn(secrets, spec.authSecret) ? secrets[spec.authSecret] : undefined;
        const value = Object.hasOwn(next, spec.authSecret) ? next[spec.authSecret] : undefined;
        if (typeof current === 'string' && current.length > 0 && (typeof value !== 'string' || value.length === 0)) {
          throw codedError(
            CODE_MCP_SECRET_MISSING,
            `MCP HTTP server "${serverName}" was given no "${spec.authSecret}" to rotate to; it keeps the current value.`
          );
        }
      }
      secrets = Object.freeze({ ...next });
    },
  };
}

export const httpMcpTransportDriver: DriverDefinition<HttpMcpTransportDriver> = {
  manifest: HTTP_MCP_TRANSPORT_MANIFEST,
  contract: MCP_TRANSPORT_CONTRACT,
  create(env, config) {
    const servers = (config.servers as Readonly<Record<string, HttpMcpServerConfig>> | undefined) ?? {};
    const clientName = typeof config.clientName === 'string' ? config.clientName : 'neusym';
    const clientVersion = typeof config.clientVersion === 'string' ? config.clientVersion : '0.1.0';
    return createHttpMcpTransportDriver({
      servers,
      secrets: env.secrets,
      clientName,
      clientVersion,
      ...(typeof config.maxSessions === 'number' ? { maxSessions: config.maxSessions } : {}),
      ...(typeof config.sessionIdleMs === 'number' ? { sessionIdleMs: config.sessionIdleMs } : {}),
    });
  },
};

export default httpMcpTransportDriver;
