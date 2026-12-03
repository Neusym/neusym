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
  CODE_MCP_HTTP_ERROR,
  CODE_MCP_INSECURE_URL,
  CODE_MCP_RESPONSE_TOO_LARGE,
  CODE_MCP_SECRET_MISSING,
  createHttpMcpTransportDriver,
} from '../src/index.js';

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
});
