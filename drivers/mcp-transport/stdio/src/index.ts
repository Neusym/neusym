import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { resolve } from 'node:path';
import {
  CODE_MCP_SERVER_UNKNOWN,
  CODE_MCP_TOOL_NOT_FOUND,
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

export const STDIO_MCP_TRANSPORT_MANIFEST: DriverManifest = driverJson as DriverManifest;

export const CODE_MCP_TIMEOUT = 'MCP_TIMEOUT' as const;
export const CODE_MCP_PROTOCOL_ERROR = 'MCP_PROTOCOL_ERROR' as const;
export const CODE_MCP_TRANSPORT_CLOSED = 'MCP_TRANSPORT_CLOSED' as const;
export const CODE_MCP_RESPONSE_TOO_LARGE = 'MCP_RESPONSE_TOO_LARGE' as const;
export const CODE_MCP_ABORTED = 'MCP_ABORTED' as const;
export const CODE_MCP_SECRET_MISSING = 'MCP_SECRET_MISSING' as const;
/** Every one of the `maxSessions` server processes is serving a call, so no new one is started. */
export const CODE_MCP_SESSION_LIMIT = 'MCP_SESSION_LIMIT' as const;

const DEFAULT_SAFE_ENV_KEYS = ['PATH', 'HOME', 'TMPDIR', 'TEMP', 'TMP', 'LANG', 'LC_ALL', 'SYSTEMROOT'] as const;
const MAX_LIST_PAGES = 50;
const MAX_STDERR_BYTES = 4096;
const DEFAULT_MAX_SESSIONS = 32;
const DEFAULT_SESSION_IDLE_MS = 600_000;
/** POSIX: the server starts its own process group, so stopping it also stops what it spawned. */
const GROUP_KILL = process.platform !== 'win32';

export interface StdioMcpServerConfig {
  readonly command: string;
  readonly args?: readonly string[];
  readonly cwd?: string;
  /** Host environment variable names explicitly forwarded into the child process. */
  readonly envAllowlist?: readonly string[];
  /** Static non-secret environment variables passed to the child process. */
  readonly staticEnv?: Readonly<Record<string, string>>;
  /** Maps child env var name -> key in leased `secrets` (from profile/vault). */
  readonly secretEnv?: Readonly<Record<string, string>>;
  readonly startupTimeoutMs?: number;
  readonly requestTimeoutMs?: number;
  readonly maxResponseBytes?: number;
  readonly protocolVersion?: string;
}

export interface StdioMcpTransportOptions {
  readonly servers?: Readonly<Record<string, StdioMcpServerConfig>>;
  readonly secrets?: Readonly<Record<string, string>>;
  readonly hostEnv?: Readonly<Record<string, string | undefined>>;
  readonly clientName?: string;
  readonly clientVersion?: string;
  /**
   * Server processes kept at once, one per tenant and server (default 32). A new one closes the
   * least recently used idle one; when all are serving a call, the call fails with MCP_SESSION_LIMIT.
   */
  readonly maxSessions?: number;
  /** A server process with no call for this long is closed (default 600 000 ms; 0 keeps it). */
  readonly sessionIdleMs?: number;
}

export interface StdioMcpTransportDriver extends McpTransportDriver {
  close(): Promise<void>;
  /**
   * Takes rotated secrets (the loader calls this when the vault hands out new values). A server
   * process got its `secretEnv` when it started, so each running one that uses a changed secret
   * is retired: new calls start a new process with the new values, and the old one is closed once
   * the calls on it have returned. The promise settles after that, so the loader revokes the old
   * values only when no process holds them. A secret that is set now but missing or empty in
   * `secrets` is refused, and nothing changes.
   */
  updateSecrets(secrets: Readonly<Record<string, string>>): Promise<void>;
}

interface PendingRpc {
  readonly resolve: (result: unknown) => void;
  readonly reject: (err: Error) => void;
  readonly timer?: ReturnType<typeof setTimeout>;
  readonly onAbort?: () => void;
  readonly signal?: AbortSignal;
}

interface JsonRpcMessage {
  readonly jsonrpc?: unknown;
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

class StdioMcpSession {
  private readonly proc: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<number, PendingRpc>();
  private nextId = 1;
  private buffer: Buffer = Buffer.alloc(0);
  private stderrTail = '';
  private closed = false;
  private readyPromise: Promise<void> | undefined;
  /** Calls holding the session (acquire/release); it counts as idle only at zero. */
  private users = 0;
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  /** Set by retire(): the session closes when its last call releases it. */
  private retirement: { readonly done: Promise<void>; readonly resolve: () => void } | undefined;

  constructor(
    readonly serverName: string,
    private readonly spec: StdioMcpServerConfig,
    private readonly clientName: string,
    private readonly clientVersion: string,
    childEnv: Record<string, string>,
    private readonly onClosed: () => void,
    private readonly idleMs: number = 0
  ) {
    const cwd = spec.cwd ? resolve(spec.cwd) : undefined;
    this.proc = spawn(spec.command, [...(spec.args ?? [])], {
      ...(cwd !== undefined ? { cwd } : {}),
      env: childEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
      // A launcher (npx, uvx, a shell script) runs the real server as its own child; in a group
      // of its own, terminateNow() reaches both.
      detached: GROUP_KILL,
    });

    const maxBytes = spec.maxResponseBytes ?? 4 * 1024 * 1024;
    this.proc.stdout.on('data', (chunk: Buffer) => {
      this.onStdout(chunk, maxBytes);
    });
    this.proc.stderr.on('data', (chunk: Buffer) => {
      const next = this.stderrTail + chunk.toString('utf8');
      this.stderrTail = next.length > MAX_STDERR_BYTES ? next.slice(-MAX_STDERR_BYTES) : next;
    });
    // A server that closed its stdin (or died) turns the next write into EPIPE, which the stream
    // emits as 'error'; unhandled, that would crash the host. The server cannot take requests any
    // more, so the session ends and the next call starts a new one.
    this.proc.stdin.on('error', (err) => {
      this.failAll(
        codedError(
          CODE_MCP_TRANSPORT_CLOSED,
          `MCP stdio server "${this.serverName}" stdin failed: ${err.message}`
        )
      );
      this.terminateNow();
    });
    this.proc.on('error', (err) => {
      this.failAll(
        codedError(CODE_MCP_TRANSPORT_CLOSED, `MCP stdio server "${this.serverName}" spawn error: ${err.message}`)
      );
    });
    this.proc.on('close', (code, signal) => {
      const suffix = this.stderrTail.trim() ? ` (stderr: ${this.stderrTail.trim()})` : '';
      this.failAll(
        codedError(
          CODE_MCP_TRANSPORT_CLOSED,
          `MCP stdio server "${this.serverName}" exited (code=${String(code)}, signal=${String(signal)})${suffix}`
        )
      );
    });
  }

  private onStdout(chunk: Buffer, maxBytes: number): void {
    if (this.closed) return;
    if (this.buffer.length + chunk.length > maxBytes) {
      const err = codedError(
        CODE_MCP_RESPONSE_TOO_LARGE,
        `MCP stdio server "${this.serverName}" exceeded maxResponseBytes (${maxBytes}).`
      );
      this.failAll(err);
      this.terminateNow();
      return;
    }
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);

    let nl = this.buffer.indexOf(0x0a);
    while (nl >= 0) {
      const lineBuf = this.buffer.subarray(0, nl);
      this.buffer = this.buffer.subarray(nl + 1);
      const line = lineBuf.toString('utf8').trim();
      if (line.length > 0) {
        this.handleLine(line);
      }
      nl = this.buffer.indexOf(0x0a);
    }
  }

  private handleLine(line: string): void {
    let parsed: JsonRpcMessage;
    try {
      parsed = JSON.parse(line) as JsonRpcMessage;
    } catch {
      return;
    }
    if (!isPlainObject(parsed) || typeof parsed.id !== 'number') return;
    const entry = this.pending.get(parsed.id);
    if (!entry) return;
    this.pending.delete(parsed.id);
    if (entry.timer) clearTimeout(entry.timer);
    if (entry.signal && entry.onAbort) entry.signal.removeEventListener('abort', entry.onAbort);
    if (parsed.error && isPlainObject(parsed.error)) {
      entry.reject(mapRpcError(this.serverName, 'rpc', parsed.error));
      return;
    }
    entry.resolve(parsed.result);
  }

  /** A call starts using the session: it is not idle until every such call has released it. */
  acquire(): void {
    this.users++;
    if (this.idleTimer !== undefined) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
  }

  /** A call is done with the session; the last one out starts the idle clock. */
  release(): void {
    this.users = Math.max(0, this.users - 1);
    if (this.users === 0 && this.retirement !== undefined) {
      const retirement = this.retirement;
      void this.close().then(() => retirement.resolve());
      return;
    }
    if (this.users > 0 || this.closed || this.idleMs <= 0) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined;
      if (this.users === 0) void this.close();
    }, this.idleMs);
    this.idleTimer.unref();
  }

  get inUse(): boolean {
    return this.users > 0;
  }

  /** Closes the session once no call holds it; settles when it is closed. */
  retire(): Promise<void> {
    if (this.users === 0 || this.closed) return this.close();
    if (this.retirement === undefined) {
      let resolve!: () => void;
      const done = new Promise<void>((r) => {
        resolve = r;
      });
      this.retirement = { done, resolve };
    }
    return this.retirement.done;
  }

  private failAll(err: Error): void {
    if (this.closed) return;
    this.closed = true;
    if (this.idleTimer !== undefined) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
    this.onClosed();
    for (const [id, entry] of this.pending.entries()) {
      this.pending.delete(id);
      if (entry.timer) clearTimeout(entry.timer);
      if (entry.signal && entry.onAbort) entry.signal.removeEventListener('abort', entry.onAbort);
      entry.reject(err);
    }
  }

  /** Signals the server's process group (POSIX), or the server alone where there are no groups. */
  private signal(sig: NodeJS.Signals): void {
    const pid = this.proc.pid;
    if (GROUP_KILL && pid !== undefined) {
      try {
        process.kill(-pid, sig);
        return;
      } catch {
        // the group is gone; fall back to the process itself
      }
    }
    try {
      this.proc.kill(sig);
    } catch {
      // already exited
    }
  }

  private terminateNow(): void {
    this.signal('SIGTERM');
    const force = setTimeout(() => {
      this.signal('SIGKILL');
    }, 500);
    force.unref();
  }

  /**
   * Starts the session once for every caller. The initialize request carries no caller's signal:
   * callers share it, so one caller aborting must not fail it (and close the server) for the
   * others. The startup timeout bounds it, and each caller stops waiting on its own signal.
   */
  ensureInitialized(signal?: AbortSignal): Promise<void> {
    if (!this.readyPromise) {
      const protocolVersion = this.spec.protocolVersion ?? '2025-03-26';
      const startupTimeoutMs = this.spec.startupTimeoutMs ?? 15_000;
      const ready = (async () => {
        await this.request(
          'initialize',
          {
            protocolVersion,
            capabilities: {},
            clientInfo: { name: this.clientName, version: this.clientVersion },
          },
          startupTimeoutMs
        );
        this.notify('notifications/initialized', {});
      })();
      this.readyPromise = ready;
      // A failed start closes the server; the next call starts a new session.
      ready.catch(() => {
        if (this.readyPromise === ready) this.readyPromise = undefined;
        void this.close();
      });
    }
    return untilAborted(this.readyPromise, signal, 'initialize');
  }

  private notify(method: string, params: Record<string, unknown>): void {
    if (this.closed) return;
    const payload = JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n';
    try {
      this.proc.stdin.write(payload);
    } catch {
      // ignore if pipe already closed
    }
  }

  request(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
    signal?: AbortSignal
  ): Promise<unknown> {
    if (this.closed) {
      return Promise.reject(
        codedError(CODE_MCP_TRANSPORT_CLOSED, `MCP stdio server "${this.serverName}" is closed.`)
      );
    }
    if (signal?.aborted) {
      return Promise.reject(codedError(CODE_MCP_ABORTED, `MCP request "${method}" aborted.`));
    }

    const id = this.nextId++;
    const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n';

    return new Promise<unknown>((resolvePromise, rejectPromise) => {
      const cleanup = (entry: PendingRpc) => {
        this.pending.delete(id);
        if (entry.timer) clearTimeout(entry.timer);
        if (entry.signal && entry.onAbort) entry.signal.removeEventListener('abort', entry.onAbort);
      };

      const onAbort = () => {
        const entry = this.pending.get(id);
        if (!entry) return;
        cleanup(entry);
        rejectPromise(codedError(CODE_MCP_ABORTED, `MCP request "${method}" aborted.`));
      };

      const timer = setTimeout(() => {
        const entry = this.pending.get(id);
        if (!entry) return;
        cleanup(entry);
        rejectPromise(
          codedError(
            CODE_MCP_TIMEOUT,
            `MCP stdio server "${this.serverName}" timed out on "${method}" after ${timeoutMs}ms.`
          )
        );
      }, timeoutMs);
      timer.unref();

      const entry: PendingRpc = {
        resolve: resolvePromise,
        reject: (err) => {
          // Re-tag rpc error with specific method context for unknown tools
          if (
            method === 'tools/call' &&
            (err as { code?: unknown }).code === CODE_MCP_PROTOCOL_ERROR &&
            /(-32601|unknown tool|tool.*not found|not found)/i.test(err.message)
          ) {
            rejectPromise(codedError(CODE_MCP_TOOL_NOT_FOUND, err.message));
            return;
          }
          rejectPromise(err);
        },
        timer,
        ...(signal ? { signal, onAbort } : {}),
      };

      if (signal) signal.addEventListener('abort', onAbort, { once: true });
      this.pending.set(id, entry);

      this.proc.stdin.write(payload, (writeErr) => {
        if (writeErr) {
          const cur = this.pending.get(id);
          if (!cur) return;
          cleanup(cur);
          rejectPromise(
            codedError(
              CODE_MCP_TRANSPORT_CLOSED,
              `Failed writing "${method}" to MCP stdio server "${this.serverName}": ${writeErr.message}`
            )
          );
        }
      });
    });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.failAll(codedError(CODE_MCP_TRANSPORT_CLOSED, `MCP stdio server "${this.serverName}" closed.`));
    await new Promise<void>((resolveDone) => {
      if (this.proc.exitCode !== null || this.proc.signalCode !== null) {
        resolveDone();
        return;
      }
      const done = () => resolveDone();
      this.proc.once('close', done);
      this.terminateNow();
      const guard = setTimeout(done, 1000);
      guard.unref();
    });
  }
}

/** `promise`, or MCP_ABORTED as soon as `signal` aborts (the promise itself keeps running). */
function untilAborted<T>(promise: Promise<T>, signal: AbortSignal | undefined, method: string): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(codedError(CODE_MCP_ABORTED, `MCP request "${method}" aborted.`));
  return new Promise<T>((resolvePromise, rejectPromise) => {
    const onAbort = () => rejectPromise(codedError(CODE_MCP_ABORTED, `MCP request "${method}" aborted.`));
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

function buildChildEnv(
  serverName: string,
  spec: StdioMcpServerConfig,
  hostEnv: Readonly<Record<string, string | undefined>>,
  secrets: Readonly<Record<string, string>>
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of DEFAULT_SAFE_ENV_KEYS) {
    const val = hostEnv[key];
    if (typeof val === 'string') out[key] = val;
  }
  for (const key of spec.envAllowlist ?? []) {
    const val = hostEnv[key];
    if (typeof val === 'string') out[key] = val;
  }
  for (const [k, v] of Object.entries(spec.staticEnv ?? {})) {
    out[k] = v;
  }
  for (const [envVar, secretKey] of Object.entries(spec.secretEnv ?? {})) {
    const val = Object.hasOwn(secrets, secretKey) ? secrets[secretKey] : undefined;
    if (typeof val !== 'string' || val.length === 0) {
      throw codedError(
        CODE_MCP_SECRET_MISSING,
        `MCP stdio server "${serverName}" requires secret "${secretKey}" for env "${envVar}".`
      );
    }
    out[envVar] = val;
  }
  return out;
}

export function createStdioMcpTransportDriver(
  options: StdioMcpTransportOptions = {}
): StdioMcpTransportDriver {
  const servers = options.servers ?? {};
  let secrets: Readonly<Record<string, string>> = options.secrets ?? {};
  const hostEnv = options.hostEnv ?? process.env;
  const clientName = options.clientName ?? 'neusym';
  const clientVersion = options.clientVersion ?? '0.1.0';
  const maxSessions = Math.max(1, Math.floor(options.maxSessions ?? DEFAULT_MAX_SESSIONS));
  const sessionIdleMs = Math.max(0, options.sessionIdleMs ?? DEFAULT_SESSION_IDLE_MS);
  /** Least recently used first: a session used again moves to the end. */
  const sessions = new Map<string, StdioMcpSession>();

  /** Makes room for one more server process by closing the least recently used idle one. */
  const evictIdleSession = (): void => {
    for (const [key, candidate] of sessions) {
      if (candidate.inUse) continue;
      sessions.delete(key);
      void candidate.close();
      return;
    }
    throw codedError(
      CODE_MCP_SESSION_LIMIT,
      `MCP stdio transport already runs ${maxSessions} server sessions and every one is serving a call; raise maxSessions or retry.`
    );
  };

  const getServerSpec = (serverName: string): StdioMcpServerConfig => {
    if (!Object.hasOwn(servers, serverName)) {
      throw codedError(CODE_MCP_SERVER_UNKNOWN, `Unknown MCP server "${serverName}".`);
    }
    return servers[serverName]!;
  };

  const getSession = async (
    tenantId: string | undefined,
    serverName: string,
    signal?: AbortSignal
  ): Promise<{ session: StdioMcpSession; spec: StdioMcpServerConfig }> => {
    const spec = getServerSpec(serverName);
    const key = `${tenantId ?? 'default'}\u0000${serverName}`;
    let session = sessions.get(key);
    if (session) {
      sessions.delete(key);
      sessions.set(key, session);
    } else {
      const childEnv = buildChildEnv(serverName, spec, hostEnv, secrets);
      if (sessions.size >= maxSessions) evictIdleSession();
      session = new StdioMcpSession(
        serverName,
        spec,
        clientName,
        clientVersion,
        childEnv,
        () => {
          if (sessions.get(key) === session) sessions.delete(key);
        },
        sessionIdleMs
      );
      sessions.set(key, session);
    }
    // Held until the caller releases it, so the session is not closed as idle (or evicted) while
    // a call is starting or running on it.
    session.acquire();
    try {
      await session.ensureInitialized(signal);
    } catch (err) {
      session.release();
      throw err;
    }
    return { session, spec };
  };

  return {
    async listTools(request: McpListToolsRequest): Promise<readonly McpRemoteToolDescriptor[]> {
      const { session, spec } = await getSession(request.tenantId, request.server, request.signal);
      try {
        return await listToolsOn(session, spec, request);
      } finally {
        session.release();
      }
    },

    async callTool(request: McpCallToolRequest): Promise<McpCallToolResult> {
      const { session, spec } = await getSession(request.tenantId, request.server, request.signal);
      try {
        return await callToolOn(session, spec, request);
      } finally {
        session.release();
      }
    },

    async close(): Promise<void> {
      const active = [...sessions.values()];
      sessions.clear();
      await Promise.all(active.map((s) => s.close()));
    },

    async updateSecrets(next: Readonly<Record<string, string>>): Promise<void> {
      // Everything is checked before anything changes, so a refused update leaves the old values.
      const changedKeys = new Set<string>();
      for (const [serverName, spec] of Object.entries(servers)) {
        for (const [envVar, secretKey] of Object.entries(spec.secretEnv ?? {})) {
          const current = Object.hasOwn(secrets, secretKey) ? secrets[secretKey] : undefined;
          const value = Object.hasOwn(next, secretKey) ? next[secretKey] : undefined;
          if (typeof current === 'string' && current.length > 0 && (typeof value !== 'string' || value.length === 0)) {
            throw codedError(
              CODE_MCP_SECRET_MISSING,
              `MCP stdio server "${serverName}" was given no "${secretKey}" for env "${envVar}" to rotate to; it keeps the current value.`
            );
          }
          if (value !== current) changedKeys.add(secretKey);
        }
      }
      secrets = Object.freeze({ ...next });
      const retiring: Promise<void>[] = [];
      for (const [key, session] of [...sessions]) {
        const spec = Object.hasOwn(servers, session.serverName) ? servers[session.serverName] : undefined;
        if (!Object.values(spec?.secretEnv ?? {}).some((secretKey) => changedKeys.has(secretKey))) continue;
        sessions.delete(key);
        retiring.push(session.retire());
      }
      await Promise.all(retiring);
    },
  };
}

async function listToolsOn(
  session: StdioMcpSession,
  spec: StdioMcpServerConfig,
  request: McpListToolsRequest
): Promise<readonly McpRemoteToolDescriptor[]> {
  const timeoutMs = spec.requestTimeoutMs ?? 30_000;
  const descriptors: McpRemoteToolDescriptor[] = [];
  let cursor: string | undefined;

  for (let page = 0; page < MAX_LIST_PAGES; page++) {
    const result = await session.request(
      'tools/list',
      cursor !== undefined ? { cursor } : {},
      timeoutMs,
      request.signal
    );
    if (!isPlainObject(result) || !Array.isArray(result.tools)) {
      throw codedError(
        CODE_MCP_PROTOCOL_ERROR,
        `MCP stdio server "${request.server}" returned invalid tools/list payload.`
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
    const nextCursor = typeof result.nextCursor === 'string' && result.nextCursor.length > 0 ? result.nextCursor : undefined;
    if (!nextCursor) break;
    cursor = nextCursor;
  }

  return descriptors;
}

async function callToolOn(
  session: StdioMcpSession,
  spec: StdioMcpServerConfig,
  request: McpCallToolRequest
): Promise<McpCallToolResult> {
  const timeoutMs = request.timeoutMs ?? spec.requestTimeoutMs ?? 30_000;
  const result = await session.request(
    'tools/call',
    { name: request.name, arguments: request.args },
    timeoutMs,
    request.signal
  );
  if (!isPlainObject(result)) {
    throw codedError(
      CODE_MCP_PROTOCOL_ERROR,
      `MCP stdio server "${request.server}" returned invalid tools/call payload.`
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
}

export const stdioMcpTransportDriver: DriverDefinition<StdioMcpTransportDriver> = {
  manifest: STDIO_MCP_TRANSPORT_MANIFEST,
  contract: MCP_TRANSPORT_CONTRACT,
  create(env, config) {
    const servers = (config.servers as Readonly<Record<string, StdioMcpServerConfig>> | undefined) ?? {};
    const clientName = typeof config.clientName === 'string' ? config.clientName : 'neusym';
    const clientVersion = typeof config.clientVersion === 'string' ? config.clientVersion : '0.1.0';
    return createStdioMcpTransportDriver({
      servers,
      secrets: env.secrets,
      clientName,
      clientVersion,
      ...(typeof config.maxSessions === 'number' ? { maxSessions: config.maxSessions } : {}),
      ...(typeof config.sessionIdleMs === 'number' ? { sessionIdleMs: config.sessionIdleMs } : {}),
    });
  },
};

export default stdioMcpTransportDriver;
