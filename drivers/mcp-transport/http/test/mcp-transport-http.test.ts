import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { describe, it } from 'node:test';
import {
  buildMcpTransportContractCases,
  CODE_MCP_INVALID_IDEMPOTENCY_KEY,
  CODE_MCP_TOOL_NOT_FOUND,
  computeMcpSchemaSha256,
} from '@neusym/contract-mcp-transport';
import {
  CODE_MCP_ABORTED,
  CODE_MCP_HTTP_ERROR,
  CODE_MCP_INSECURE_URL,
  CODE_MCP_RESPONSE_TOO_LARGE,
  CODE_MCP_SECRET_MISSING,
  CODE_MCP_TIMEOUT,
  createHttpMcpTransportDriver,
} from '../src/index.js';

/**
 * A minimal MCP server: initialize and notifications are answered, and every tools/call goes to
 * `onCall` with the JSON-RPC id to answer under.
 */
async function startScriptedMcp(
  onCall: (name: string, id: unknown, res: ServerResponse) => void,
  onDelete?: (res: ServerResponse) => void
): Promise<RawServer> {
  return startRawServer((req, res) => {
    if (req.method === 'DELETE') {
      if (onDelete) onDelete(res);
      else {
        res.writeHead(204);
        res.end();
      }
      return;
    }
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const msg = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { id?: unknown; method?: string; params?: { name?: string } };
      if (msg.method === 'initialize') {
        res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'ses-1' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-03-26', capabilities: {} } }));
        return;
      }
      if (msg.id === undefined) {
        res.writeHead(202);
        res.end();
        return;
      }
      onCall(String(msg.params?.name ?? msg.method), msg.id, res);
    });
  });
}

/** Rejects when `promise` has not settled after `ms`, so a hang fails the test instead of stalling it. */
function within<T>(promise: Promise<T>, ms: number): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_, reject) => setTimeout(() => reject(new Error(`still pending after ${ms}ms`)), ms).unref()),
  ]);
}

interface RawServer {
  readonly url: string;
  readonly origin: string;
  close(): Promise<void>;
}

/** A local HTTP server with a hand-written handler, for redirects, stalls and odd replies. */
async function startRawServer(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<RawServer> {
  const server = createServer(handler);
  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', () => resolveListen()));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    origin: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolveClose) => {
        server.closeAllConnections();
        server.close(() => resolveClose());
      }),
  };
}

interface TestMcpHttpServer {
  readonly url: string;
  readonly deletedSessions: string[];
  readonly authHeaders: string[];
  readonly idempotencyKeys: string[];
  close(): Promise<void>;
}

async function startFakeMcpHttpServer(options: { sseForCall?: boolean } = {}): Promise<TestMcpHttpServer> {
  const deletedSessions: string[] = [];
  const authHeaders: string[] = [];
  const idempotencyKeys: string[] = [];
  let sessionSeq = 0;

  const readJson = (req: IncomingMessage): Promise<Record<string, unknown>> =>
    new Promise((resolveBody, rejectBody) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        try {
          resolveBody(JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>);
        } catch (err) {
          rejectBody(err);
        }
      });
      req.on('error', rejectBody);
    });

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    if (req.headers.authorization) authHeaders.push(req.headers.authorization);
    const idem = req.headers['idempotency-key'];
    if (typeof idem === 'string') idempotencyKeys.push(idem);
    if (req.method === 'DELETE') {
      const sid = req.headers['mcp-session-id'];
      if (typeof sid === 'string') deletedSessions.push(sid);
      res.writeHead(204);
      res.end();
      return;
    }

    const msg = await readJson(req);
    const id = msg.id;
    const method = String(msg.method ?? '');
    const params = (msg.params as Record<string, unknown> | undefined) ?? {};

    if (method === 'notifications/initialized') {
      res.writeHead(202);
      res.end();
      return;
    }

    if (method === 'initialize') {
      const sid = `mcp-ses-${++sessionSeq}`;
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Mcp-Session-Id': sid,
      });
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: params.protocolVersion ?? '2025-03-26',
            capabilities: { tools: {} },
            serverInfo: { name: 'fake-http-mcp', version: '1.0.0' },
          },
        })
      );
      return;
    }

    if (method === 'tools/list') {
      const body = !params.cursor
        ? {
            jsonrpc: '2.0',
            id,
            result: {
              tools: [
                {
                  name: 'billing.invoice',
                  description: 'Read invoice details',
                  inputSchema: {
                    type: 'object',
                    required: ['invoiceId'],
                    properties: { invoiceId: { type: 'string' } },
                    additionalProperties: false,
                  },
                },
              ],
              nextCursor: 'p2',
            },
          }
        : {
            jsonrpc: '2.0',
            id,
            result: {
              tools: [
                {
                  name: 'billing.huge',
                  description: 'Returns oversized response',
                  inputSchema: { type: 'object', properties: {} },
                },
              ],
            },
          };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
      return;
    }

    if (method === 'tools/call') {
      const name = String(params.name ?? '');
      const args = (params.arguments as Record<string, unknown> | undefined) ?? {};
      if (name === 'billing.invoice') {
        const rpcPayload = {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify({ invoiceId: args.invoiceId, amountEur: 4200 }) }],
            isError: false,
          },
        };
        if (options.sseForCall) {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          res.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress', params: { progress: 50 } })}\n\n`);
          res.write(`event: message\ndata: ${JSON.stringify(rpcPayload)}\n\n`);
          res.end();
        } else {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(rpcPayload));
        }
        return;
      }
      if (name === 'billing.huge') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id,
            result: { content: [{ type: 'text', text: 'y'.repeat(16_000) }], isError: false },
          })
        );
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id,
          error: { code: -32602, message: `Unknown tool: ${name}` },
        })
      );
      return;
    }

    res.writeHead(400);
    res.end();
  });

  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', () => resolveListen()));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    deletedSessions,
    authHeaders,
    idempotencyKeys,
    close: () => new Promise<void>((resolveClose) => server.close(() => resolveClose())),
  };
}

describe('@neusym/driver-mcp-transport-http (mcp-transport@1 contract & Streamable HTTP)', () => {
  for (const tc of buildMcpTransportContractCases(async () => {
    const srv = await startFakeMcpHttpServer();
    const transport = createHttpMcpTransportDriver({
      servers: {
        billing: { url: srv.url, allowInsecureHttp: true },
      },
    });
    return {
      transport,
      tenantId: 't1',
      server: 'billing',
      knownToolName: 'billing.invoice',
      sampleArgs: { invoiceId: 'INV-100' },
      cleanup: async () => {
        await transport.close();
        await srv.close();
      },
    };
  })) {
    it(tc.name, () => tc.run());
  }

  it('supports SSE responses, leased Bearer auth, pagination, session DELETE, HTTPS enforcement, and maxResponseBytes', async () => {
    // Rejects http:// unless allowInsecureHttp: true
    assert.throws(
      () =>
        createHttpMcpTransportDriver({
          servers: { insecure: { url: 'http://example.com/mcp' } },
        }),
      (err: unknown) => (err as { code?: unknown })?.code === CODE_MCP_INSECURE_URL
    );

    const srv = await startFakeMcpHttpServer({ sseForCall: true });
    try {
      // Missing authSecret fails closed
      const missingAuth = createHttpMcpTransportDriver({
        servers: { billing: { url: srv.url, allowInsecureHttp: true, authSecret: 'billingToken' } },
      });
      await assert.rejects(
        () => missingAuth.listTools({ tenantId: 't1', server: 'billing' }),
        (err: unknown) => (err as { code?: unknown })?.code === CODE_MCP_SECRET_MISSING
      );

      const transport = createHttpMcpTransportDriver({
        secrets: { billingToken: 'tok-live-999' },
        servers: {
          billing: {
            url: srv.url,
            allowInsecureHttp: true,
            authSecret: 'billingToken',
            maxResponseBytes: 4096,
          },
        },
      });

      const tools = await transport.listTools({ tenantId: 't1', server: 'billing' });
      assert.deepEqual(
        tools.map((t) => t.name),
        ['billing.invoice', 'billing.huge']
      );
      assert.equal(tools[0]!.schemaSha256, computeMcpSchemaSha256(tools[0]!.inputSchema));

      // Streamable HTTP SSE response parsed cleanly
      const callRes = await transport.callTool({
        tenantId: 't1',
        server: 'billing',
        name: 'billing.invoice',
        args: { invoiceId: 'INV-777' },
      });
      assert.equal(callRes.isError, false);
      assert.match((callRes.content[0] as { text: string }).text, /INV-777/);
      assert.ok(srv.authHeaders.every((h) => h === 'Bearer tok-live-999'));

      // Oversized payload refused
      await assert.rejects(
        () => transport.callTool({ tenantId: 't1', server: 'billing', name: 'billing.huge', args: {} }),
        (err: unknown) => (err as { code?: unknown })?.code === CODE_MCP_RESPONSE_TOO_LARGE
      );

      // Unknown tool maps to CODE_MCP_TOOL_NOT_FOUND
      await assert.rejects(
        () => transport.callTool({ tenantId: 't1', server: 'billing', name: 'billing.missing', args: {} }),
        (err: unknown) => (err as { code?: unknown })?.code === CODE_MCP_TOOL_NOT_FOUND
      );

      await transport.close();
      assert.deepEqual(srv.deletedSessions, ['mcp-ses-1']);
    } finally {
      await srv.close();
    }
  });
  it('sends a call\'s idempotency key as the Idempotency-Key header, and refuses one that could not be a header', async () => {
    const srv = await startFakeMcpHttpServer();
    try {
      const transport = createHttpMcpTransportDriver({ servers: { billing: { url: srv.url, allowInsecureHttp: true } } });
      await transport.callTool({ tenantId: 't1', server: 'billing', name: 'billing.invoice', args: { invoiceId: 'INV-1' }, idempotencyKey: 'pay:abc123' });
      await transport.callTool({ tenantId: 't1', server: 'billing', name: 'billing.invoice', args: { invoiceId: 'INV-2' } });
      assert.deepEqual(srv.idempotencyKeys, ['pay:abc123'], 'only the call that has a key sends one');
      await assert.rejects(
        () => transport.callTool({ tenantId: 't1', server: 'billing', name: 'billing.invoice', args: {}, idempotencyKey: 'bad\r\nX-Evil: 1' }),
        { code: CODE_MCP_INVALID_IDEMPOTENCY_KEY }
      );
      await transport.close?.();
    } finally {
      await srv.close();
    }
  });

  it('follows a same-origin redirect with the same request, and refuses one to another origin without sending the key there', async () => {
    const target = await startFakeMcpHttpServer();
    const elsewhereHits: string[] = [];
    const elsewhere = await startRawServer((req, res) => {
      elsewhereHits.push(String(req.headers['x-api-key'] ?? ''));
      res.writeHead(500);
      res.end();
    });
    // /mcp -> /mcp/ on the same server (as a framework adding a trailing slash does); /away -> elsewhere.
    const front = await startRawServer((req, res) => {
      if (req.url === '/mcp') {
        res.writeHead(307, { Location: '/mcp/' });
        res.end();
        return;
      }
      if (req.url === '/away') {
        res.writeHead(307, { Location: elsewhere.url });
        res.end();
        return;
      }
      // /mcp/: hand the request on to the fake MCP server.
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', async () => {
        const upstream = await fetch(target.url, {
          method: req.method ?? 'POST',
          headers: { 'content-type': 'application/json', ...(req.headers['mcp-session-id'] ? { 'mcp-session-id': String(req.headers['mcp-session-id']) } : {}) },
          ...(req.method === 'POST' ? { body: Buffer.concat(chunks).toString('utf8') } : {}),
        });
        const headers: Record<string, string> = { 'content-type': upstream.headers.get('content-type') ?? 'application/json' };
        const sid = upstream.headers.get('mcp-session-id');
        if (sid) headers['mcp-session-id'] = sid;
        res.writeHead(upstream.status, headers);
        res.end(Buffer.from(await upstream.arrayBuffer()));
      });
    });
    try {
      const transport = createHttpMcpTransportDriver({
        secrets: { key: 'k-123' },
        servers: {
          slash: { url: front.url, allowInsecureHttp: true, authSecret: 'key', authHeader: 'X-Api-Key', authScheme: '' },
          away: { url: `${front.origin}/away`, allowInsecureHttp: true, authSecret: 'key', authHeader: 'X-Api-Key', authScheme: '' },
        },
      });
      const res = await transport.callTool({ tenantId: 't1', server: 'slash', name: 'billing.invoice', args: { invoiceId: 'INV-5' } });
      assert.match((res.content[0] as { text: string }).text, /INV-5/);

      await assert.rejects(
        () => transport.listTools({ tenantId: 't1', server: 'away' }),
        (err: unknown) => (err as { code?: unknown })?.code === CODE_MCP_HTTP_ERROR && /redirected \(HTTP 307\)/.test((err as Error).message)
      );
      assert.deepEqual(elsewhereHits, [], 'the auth key went to another origin');
      await transport.close();
    } finally {
      await front.close();
      await elsewhere.close();
      await target.close();
    }
  });

  it('times a call out while its body is still coming, limits SSE gaps rather than SSE length, and caps a stream at maxStreamMs', async () => {
    const timers: ReturnType<typeof setInterval>[] = [];
    const sse = (id: unknown, res: ServerResponse, progressEveryMs: number, progressCount: number, thenAnswer: boolean): void => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      let sent = 0;
      const timer = setInterval(() => {
        if (sent < progressCount) {
          sent++;
          res.write(`data: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress', params: { progress: sent } })}\n\n`);
          return;
        }
        clearInterval(timer);
        if (thenAnswer) {
          res.end(`data: ${JSON.stringify({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: 'done' }] } })}\n\n`);
        }
      }, progressEveryMs);
      timers.push(timer);
    };
    const srv = await startScriptedMcp((name, id, res) => {
      if (name === 'json.stall') {
        // Headers and half a body, then nothing.
        res.writeHead(200, { 'content-type': 'application/json' });
        res.write('{"jsonrpc":"2.0",');
        return;
      }
      if (name === 'sse.long') return sse(id, res, 250, 8, true); // over 2 s in all, never 1.5 s silent
      if (name === 'sse.stall') return sse(id, res, 50, 1, false); // one progress event, then silence
      if (name === 'sse.forever') return sse(id, res, 50, Number.MAX_SAFE_INTEGER, false);
      res.writeHead(500);
      res.end();
    });
    const transport = createHttpMcpTransportDriver({
      servers: { s: { url: srv.url, allowInsecureHttp: true, maxStreamMs: 2_500 } },
    });
    const call = (name: string, timeoutMs: number, signal?: AbortSignal) =>
      transport.callTool({ tenantId: 't1', server: 's', name, args: {}, timeoutMs, ...(signal ? { signal } : {}) });
    const isTimeout = (pattern: RegExp) => (err: unknown) =>
      (err as { code?: unknown })?.code === CODE_MCP_TIMEOUT && pattern.test((err as Error).message);
    try {
      await assert.rejects(within(call('json.stall', 200), 3_000), isTimeout(/timed out after 200ms/));

      // Timings leave room for a loaded machine: the long stream outlasts the call's timeout, its
      // gaps never near it.
      const long = await within(call('sse.long', 1_500), 8_000);
      assert.deepEqual(long.content, [{ type: 'text', text: 'done' }]);

      await assert.rejects(within(call('sse.stall', 1_000), 5_000), isTimeout(/sent nothing on its event stream for 1000ms/));
      await assert.rejects(within(call('sse.forever', 1_000), 8_000), isTimeout(/ran past maxStreamMs \(2500ms\)/));

      // The caller's signal still stops the call once the headers are in.
      const caller = new AbortController();
      const aborted = call('sse.forever', 5_000, caller.signal);
      setTimeout(() => caller.abort(), 150);
      await assert.rejects(within(aborted, 3_000), (err: unknown) => (err as { code?: unknown })?.code === CODE_MCP_ABORTED);
    } finally {
      for (const timer of timers) clearInterval(timer);
      await srv.close();
    }
  });

  it('does not let a server that never answers its session DELETE hold close() up', async () => {
    const srv = await startScriptedMcp(
      (_name, id, res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id, result: { tools: [] } }));
      },
      () => {
        // never answers
      }
    );
    try {
      const transport = createHttpMcpTransportDriver({
        servers: { s: { url: srv.url, allowInsecureHttp: true, requestTimeoutMs: 200 } },
      });
      await transport.listTools({ tenantId: 't1', server: 's' });
      const started = Date.now();
      await within(transport.close(), 3_000);
      assert.ok(Date.now() - started < 2_000);
    } finally {
      await srv.close();
    }
  });

  it('refuses a JSON-RPC response whose id is not the one the call sent', async () => {
    const srv = await startScriptedMcp((name, id, res) => {
      const wrongId = typeof id === 'number' ? id + 1000 : 'other';
      const payload = { jsonrpc: '2.0', id: wrongId, result: { content: [{ type: 'text', text: 'not yours' }] } };
      if (name === 'json.wrong') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(payload));
        return;
      }
      if (name === 'sse.wrong') {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end(`data: ${JSON.stringify(payload)}\n\n`);
        return;
      }
      if (name === 'json.nullerror') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }));
        return;
      }
      // A server that echoes the id as a string is still answering this call.
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: String(id), result: { content: [{ type: 'text', text: 'mine' }] } }));
    });
    try {
      const transport = createHttpMcpTransportDriver({ servers: { s: { url: srv.url, allowInsecureHttp: true } } });
      const call = (name: string) => transport.callTool({ tenantId: 't1', server: 's', name, args: {} });
      const isProtocolError = (err: unknown) => (err as { code?: unknown })?.code === 'MCP_PROTOCOL_ERROR';
      await assert.rejects(call('json.wrong'), isProtocolError);
      await assert.rejects(call('sse.wrong'), isProtocolError);
      await assert.rejects(call('json.nullerror'), (err: unknown) => isProtocolError(err) && /Parse error/.test((err as Error).message));
      const ok = await call('echo.string');
      assert.deepEqual(ok.content, [{ type: 'text', text: 'mine' }]);
      await transport.close();
    } finally {
      await srv.close();
    }
  });

  it('lets one caller abort while it waits for a shared session start without failing the others', async () => {
    let initializeCalls = 0;
    const srv = await startRawServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        if (req.method === 'DELETE') {
          res.writeHead(204);
          res.end();
          return;
        }
        const msg = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { id?: unknown; method?: string };
        if (msg.method === 'initialize') {
          initializeCalls++;
          setTimeout(() => {
            res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'ses-slow' });
            res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-03-26', capabilities: {} } }));
          }, 300);
          return;
        }
        if (msg.id === undefined) {
          res.writeHead(202);
          res.end();
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'slow.tool', inputSchema: { type: 'object' } }] } }));
      });
    });
    try {
      const transport = createHttpMcpTransportDriver({ servers: { s: { url: srv.url, allowInsecureHttp: true } } });
      const impatient = new AbortController();
      const first = transport.listTools({ tenantId: 't1', server: 's', signal: impatient.signal });
      const second = transport.listTools({ tenantId: 't1', server: 's' });
      setTimeout(() => impatient.abort(), 50);
      await assert.rejects(first, (err: unknown) => (err as { code?: unknown })?.code === CODE_MCP_ABORTED);
      const tools = await second;
      assert.equal(tools[0]?.name, 'slow.tool');
      assert.equal(initializeCalls, 1, 'the session was started twice');
      await transport.close();
    } finally {
      await srv.close();
    }
  });

  it('sends a rotated auth secret from updateSecrets on, and refuses an empty one', async () => {
    const srv = await startFakeMcpHttpServer();
    try {
      const transport = createHttpMcpTransportDriver({
        secrets: { token: 'tok-v1' },
        servers: { billing: { url: srv.url, allowInsecureHttp: true, authSecret: 'token' } },
      });
      await transport.listTools({ tenantId: 't1', server: 'billing' });
      transport.updateSecrets({ token: 'tok-v2' });
      await transport.callTool({ tenantId: 't1', server: 'billing', name: 'billing.invoice', args: { invoiceId: 'INV-9' } });
      assert.throws(() => transport.updateSecrets({ token: '' }), { code: CODE_MCP_SECRET_MISSING });
      assert.throws(() => transport.updateSecrets({}), { code: CODE_MCP_SECRET_MISSING });
      await transport.callTool({ tenantId: 't1', server: 'billing', name: 'billing.invoice', args: { invoiceId: 'INV-10' } });
      assert.equal(srv.authHeaders.at(-1), 'Bearer tok-v2');
      assert.ok(srv.authHeaders.includes('Bearer tok-v1'));
      assert.equal(srv.authHeaders.filter((h) => h === 'Bearer tok-v2').length, 2);
      await transport.close();
    } finally {
      await srv.close();
    }
  });

  it('keeps at most maxSessions sessions, ending the least recently used idle one, and ends idle ones', async () => {
    const srv = await startFakeMcpHttpServer();
    try {
      const transport = createHttpMcpTransportDriver({
        servers: { billing: { url: srv.url, allowInsecureHttp: true } },
        maxSessions: 2,
        // Long enough that no session idles out between the calls below, even on a loaded machine.
        sessionIdleMs: 1_500,
      });
      const call = (tenantId: string) =>
        transport.callTool({ tenantId, server: 'billing', name: 'billing.invoice', args: { invoiceId: tenantId } });
      await call('t1'); // mcp-ses-1
      await call('t2'); // mcp-ses-2
      await call('t1'); // t1 is now the most recent
      await call('t3'); // mcp-ses-3 ends t2's session, the least recently used
      for (let i = 0; i < 100 && srv.deletedSessions.length < 1; i++) await new Promise((r) => setTimeout(r, 10));
      assert.deepEqual(srv.deletedSessions, ['mcp-ses-2']);

      // No call for sessionIdleMs: both remaining sessions are ended.
      for (let i = 0; i < 600 && srv.deletedSessions.length < 3; i++) await new Promise((r) => setTimeout(r, 10));
      assert.deepEqual([...srv.deletedSessions].sort(), ['mcp-ses-1', 'mcp-ses-2', 'mcp-ses-3']);
      await call('t1'); // starts a new session
      await transport.close();
      assert.ok(srv.deletedSessions.includes('mcp-ses-4'));
    } finally {
      await srv.close();
    }
  });
});
