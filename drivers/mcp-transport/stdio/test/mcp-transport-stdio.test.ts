import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  buildMcpTransportContractCases,
  CODE_MCP_SERVER_UNKNOWN,
  CODE_MCP_TOOL_NOT_FOUND,
  computeMcpSchemaSha256,
} from '@neusym/contract-mcp-transport';
import {
  CODE_MCP_ABORTED,
  CODE_MCP_RESPONSE_TOO_LARGE,
  CODE_MCP_SESSION_LIMIT,
  CODE_MCP_TIMEOUT,
  CODE_MCP_TRANSPORT_CLOSED,
  createStdioMcpTransportDriver,
} from '../src/index.js';

/** A server that answers `initialize`, then behaves as `mode` says (see below). */
function writeOddMcpServer(dir: string): string {
  const scriptPath = join(dir, 'odd-mcp-server.mjs');
  writeFileSync(
    scriptPath,
    `import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, writeFileSync } from 'node:fs';

const mode = process.env.ODD_MODE ?? '';
const initDelayMs = Number(process.env.ODD_INIT_DELAY_MS ?? '0');
const listDelayMs = Number(process.env.ODD_LIST_DELAY_MS ?? '0');
if (process.env.ODD_PID_LOG) appendFileSync(process.env.ODD_PID_LOG, process.pid + '\\n');
if (mode === 'grandchild') {
  // Like a launcher (npx, uvx): the server runs a child of its own.
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  writeFileSync(process.env.ODD_PID_FILE, String(child.pid));
}
let buffered = '';
process.stdin.on('data', (chunk) => {
  buffered += chunk.toString('utf8');
  let nl;
  while ((nl = buffered.indexOf('\\n')) >= 0) {
    const line = buffered.slice(0, nl);
    buffered = buffered.slice(nl + 1);
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.id === undefined) continue;
    const reply = (payload) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, ...payload }) + '\\n');
    if (msg.method === 'initialize') {
      setTimeout(() => {
        reply({ result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'odd', version: '1' } } });
      }, initDelayMs);
      continue;
    }
    if (msg.method === 'tools/list') {
      const answer = () => setTimeout(() => {
        reply({ result: { tools: [{ name: 'odd.tool', inputSchema: { type: 'object', properties: {} } }] } });
      }, listDelayMs);
      // ODD_LIST_HOLD_FILE: the call stays in flight until the test creates that file.
      const hold = process.env.ODD_LIST_HOLD_FILE;
      const waitForRelease = () => (existsSync(hold) ? answer() : setTimeout(waitForRelease, 10));
      if (hold) waitForRelease();
      else answer();
      continue;
    }
    reply({ error: { code: -32601, message: 'Method not found' } });
  }
});
setInterval(() => {}, 1000);
`,
    'utf8'
  );
  return scriptPath;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function writeFakeMcpStdioServer(dir: string): string {
  const scriptPath = join(dir, 'fake-mcp-server.mjs');
  writeFileSync(
    scriptPath,
    `import readline from 'node:readline';

const toolsPage1 = [
  {
    name: 'crm.lookup',
    description: 'Look up customer account',
    inputSchema: {
      type: 'object',
      required: ['accountId'],
      properties: { accountId: { type: 'string' } },
      additionalProperties: false,
    },
  },
];
const toolsPage2 = [
  {
    name: 'env.inspect',
    description: 'Return visible env vars for security test',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'slow.op',
    description: 'Sleeps before replying',
    inputSchema: { type: 'object', properties: { delayMs: { type: 'number' } } },
  },
  {
    name: 'huge.op',
    description: 'Emits oversized payload',
    inputSchema: { type: 'object', properties: {} },
  },
];

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id === undefined) return; // notification

  const reply = (payload) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, ...payload }) + '\\n');

  if (msg.method === 'initialize') {
    reply({
      result: {
        protocolVersion: msg.params?.protocolVersion ?? '2025-03-26',
        capabilities: { tools: {} },
        serverInfo: { name: 'fake-stdio-mcp', version: '1.0.0' },
      },
    });
    return;
  }
  if (msg.method === 'tools/list') {
    if (!msg.params?.cursor) {
      reply({ result: { tools: toolsPage1, nextCursor: 'page-2' } });
    } else {
      reply({ result: { tools: toolsPage2 } });
    }
    return;
  }
  if (msg.method === 'tools/call') {
    const { name, arguments: args } = msg.params ?? {};
    if (name === 'crm.lookup') {
      reply({
        result: {
          content: [{ type: 'text', text: JSON.stringify({ accountId: args?.accountId, tier: 'enterprise' }) }],
          isError: false,
        },
      });
      return;
    }
    if (name === 'env.inspect') {
      reply({
        result: {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                hostSecret: process.env.HOST_UNLISTED_SECRET ?? null,
                allowed: process.env.ALLOWED_VAR ?? null,
                staticVar: process.env.STATIC_VAR ?? null,
                leasedSecret: process.env.MCP_API_KEY ?? null,
              }),
            },
          ],
          isError: false,
        },
      });
      return;
    }
    if (name === 'slow.op') {
      setTimeout(() => {
        reply({ result: { content: [{ type: 'text', text: 'late' }], isError: false } });
      }, Number(args?.delayMs ?? 500));
      return;
    }
    if (name === 'huge.op') {
      reply({ result: { content: [{ type: 'text', text: 'x'.repeat(20_000) }], isError: false } });
      return;
    }
    reply({ error: { code: -32602, message: 'Unknown tool: ' + String(name) } });
    return;
  }
  reply({ error: { code: -32601, message: 'Method not found' } });
});
`,
    'utf8'
  );
  return scriptPath;
}

describe('@neusym/driver-mcp-transport-stdio (mcp-transport@1 contract & live process)', () => {
  for (const tc of buildMcpTransportContractCases(() => {
    const dir = mkdtempSync(join(tmpdir(), 'neusym-mcp-stdio-contract-'));
    const serverScript = writeFakeMcpStdioServer(dir);
    const transport = createStdioMcpTransportDriver({
      servers: {
        crm: { command: process.execPath, args: [serverScript] },
      },
    });
    return {
      transport,
      tenantId: 't1',
      server: 'crm',
      knownToolName: 'crm.lookup',
      sampleArgs: { accountId: 'acct-42' },
      cleanup: async () => {
        await transport.close();
        rmSync(dir, { recursive: true, force: true });
      },
    };
  })) {
    it(tc.name, () => tc.run());
  }

  it('paginates tools/list, scrubs host env, forwards secretEnv, and enforces timeout & maxResponseBytes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'neusym-mcp-stdio-live-'));
    const serverScript = writeFakeMcpStdioServer(dir);
    const transport = createStdioMcpTransportDriver({
      hostEnv: {
        PATH: process.env.PATH,
        HOST_UNLISTED_SECRET: 'must-never-leak',
        ALLOWED_VAR: 'allowed-value',
      },
      secrets: {
        crmKey: 'leased-secret-123',
      },
      servers: {
        crm: {
          command: process.execPath,
          args: [serverScript],
          envAllowlist: ['ALLOWED_VAR'],
          staticEnv: { STATIC_VAR: 'static-value' },
          secretEnv: { MCP_API_KEY: 'crmKey' },
          maxResponseBytes: 4096,
        },
      },
    });

    try {
      const tools = await transport.listTools({ tenantId: 't1', server: 'crm' });
      assert.deepEqual(
        tools.map((t) => t.name),
        ['crm.lookup', 'env.inspect', 'slow.op', 'huge.op']
      );
      assert.equal(tools[0]!.schemaSha256, computeMcpSchemaSha256(tools[0]!.inputSchema));

      const envRes = await transport.callTool({
        tenantId: 't1',
        server: 'crm',
        name: 'env.inspect',
        args: {},
      });
      assert.equal(envRes.isError, false);
      const parsedEnv = JSON.parse((envRes.content[0] as { text: string }).text);
      assert.deepEqual(parsedEnv, {
        hostSecret: null,
        allowed: 'allowed-value',
        staticVar: 'static-value',
        leasedSecret: 'leased-secret-123',
      });

      await assert.rejects(
        () => transport.callTool({ tenantId: 't1', server: 'crm', name: 'slow.op', args: { delayMs: 400 }, timeoutMs: 80 }),
        (err: unknown) => (err as { code?: unknown })?.code === CODE_MCP_TIMEOUT
      );

      await assert.rejects(
        () => transport.callTool({ tenantId: 't1', server: 'crm', name: 'huge.op', args: {} }),
        (err: unknown) => (err as { code?: unknown })?.code === CODE_MCP_RESPONSE_TOO_LARGE
      );

      // After oversized termination, the next call cleanly respawns a fresh session
      const recovered = await transport.callTool({
        tenantId: 't1',
        server: 'crm',
        name: 'crm.lookup',
        args: { accountId: 'acct-99' },
      });
      assert.equal(recovered.isError, false);
      assert.match((recovered.content[0] as { text: string }).text, /acct-99/);

      await assert.rejects(
        () => transport.listTools({ tenantId: 't1', server: 'unknown' }),
        (err: unknown) => (err as { code?: unknown })?.code === CODE_MCP_SERVER_UNKNOWN
      );
      await assert.rejects(
        () => transport.callTool({ tenantId: 't1', server: 'crm', name: 'missing', args: {} }),
        (err: unknown) => (err as { code?: unknown })?.code === CODE_MCP_TOOL_NOT_FOUND
      );
    } finally {
      await transport.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fails calls to a server that closed its stdin instead of crashing the host on EPIPE', { skip: process.platform === 'win32' }, async () => {
    // Reads the initialize request, closes its stdin, answers, and keeps running: every later
    // write to it is EPIPE.
    const script = [
      'IFS= read -r line',
      'exec 0<&-',
      `printf '%s\\n' '${JSON.stringify({ jsonrpc: '2.0', id: 1, result: { protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 'odd', version: '1' } } })}'`,
      'sleep 600',
    ].join('; ');
    // Only EPIPE can fail these calls: the server outlives the test (the session's close kills it)
    // and the request timeout is far away. With both at 5s, a loaded machine that stalled this
    // process for 5s ran the timer before the write's EPIPE and the call timed out instead.
    const transport = createStdioMcpTransportDriver({
      hostEnv: { PATH: process.env.PATH },
      servers: { odd: { command: '/bin/sh', args: ['-c', script], requestTimeoutMs: 120_000, startupTimeoutMs: 120_000 } },
    });
    try {
      // Each call meets a server that stopped reading. The session it broke must be gone, so
      // the next call starts a new server instead of writing to the destroyed pipe again.
      for (let i = 0; i < 2; i++) {
        await assert.rejects(
          () => transport.listTools({ tenantId: 't1', server: 'odd' }),
          (err: unknown) =>
            (err as { code?: unknown })?.code === CODE_MCP_TRANSPORT_CLOSED &&
            !/after a stream was destroyed/.test((err as Error).message)
        );
      }
    } finally {
      await transport.close();
    }
  });

  it('stops the processes a server spawned along with the server', { skip: process.platform === 'win32' }, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'neusym-mcp-stdio-group-'));
    const serverScript = writeOddMcpServer(dir);
    const pidFile = join(dir, 'grandchild.pid');
    const transport = createStdioMcpTransportDriver({
      hostEnv: { PATH: process.env.PATH, ODD_MODE: 'grandchild', ODD_PID_FILE: pidFile },
      servers: {
        odd: { command: process.execPath, args: [serverScript], envAllowlist: ['ODD_MODE', 'ODD_PID_FILE'] },
      },
    });
    let grandchild = 0;
    try {
      const tools = await transport.listTools({ tenantId: 't1', server: 'odd' });
      assert.equal(tools[0]?.name, 'odd.tool');
      assert.ok(existsSync(pidFile));
      grandchild = Number(readFileSync(pidFile, 'utf8'));
      assert.ok(isAlive(grandchild));
      await transport.close();
      for (let i = 0; i < 40 && isAlive(grandchild); i++) await new Promise((r) => setTimeout(r, 25));
      assert.equal(isAlive(grandchild), false, 'the server child outlived close()');
    } finally {
      if (grandchild > 0 && isAlive(grandchild)) process.kill(grandchild, 'SIGKILL');
      await transport.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('lets one caller abort while it waits for a shared session start without failing the others', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'neusym-mcp-stdio-abort-'));
    const serverScript = writeOddMcpServer(dir);
    const transport = createStdioMcpTransportDriver({
      hostEnv: { PATH: process.env.PATH, ODD_INIT_DELAY_MS: '300' },
      servers: { odd: { command: process.execPath, args: [serverScript], envAllowlist: ['ODD_INIT_DELAY_MS'] } },
    });
    try {
      const impatient = new AbortController();
      const first = transport.listTools({ tenantId: 't1', server: 'odd', signal: impatient.signal });
      const second = transport.listTools({ tenantId: 't1', server: 'odd' });
      setTimeout(() => impatient.abort(), 50);
      await assert.rejects(first, (err: unknown) => (err as { code?: unknown })?.code === CODE_MCP_ABORTED);
      const tools = await second;
      assert.equal(tools[0]?.name, 'odd.tool');
    } finally {
      await transport.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // Neither test below depends on how long a step takes: a loaded machine (load average 100+) can
  // take seconds to start a server process. A call is held in flight by a file, not by a delay, and
  // a process is waited for until it is gone, for as long as it takes.
  const pidsIn = (pidLog: string) => (): number[] =>
    existsSync(pidLog) ? readFileSync(pidLog, 'utf8').trim().split('\n').filter(Boolean).map(Number) : [];
  const waitDead = async (pid: number): Promise<boolean> => {
    const deadline = Date.now() + 120_000;
    while (isAlive(pid) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
    return !isAlive(pid);
  };

  it('keeps at most maxSessions server processes, closing the least recently used idle one', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'neusym-mcp-stdio-cap-'));
    const serverScript = writeOddMcpServer(dir);
    const pidLog = join(dir, 'pids.log');
    const pids = pidsIn(pidLog);
    const release = join(dir, 'release');
    const transport = createStdioMcpTransportDriver({
      hostEnv: { PATH: process.env.PATH, ODD_PID_LOG: pidLog },
      servers: {
        odd: { command: process.execPath, args: [serverScript], envAllowlist: ['ODD_PID_LOG'], startupTimeoutMs: 120_000 },
        held: {
          command: process.execPath,
          args: [serverScript],
          envAllowlist: ['ODD_PID_LOG'],
          staticEnv: { ODD_LIST_HOLD_FILE: release },
          startupTimeoutMs: 120_000,
          requestTimeoutMs: 120_000,
        },
      },
      maxSessions: 2,
      // No session idles out during this test; closing idle ones is the next test's.
      sessionIdleMs: 3_600_000,
    });
    try {
      await transport.listTools({ tenantId: 't1', server: 'odd' });
      await transport.listTools({ tenantId: 't2', server: 'odd' });
      await transport.listTools({ tenantId: 't1', server: 'odd' }); // t1 is now the most recent
      await transport.listTools({ tenantId: 't3', server: 'odd' }); // closes t2, the least recent
      const [p1, p2, p3] = pids();
      assert.equal(pids().length, 3);
      assert.equal(await waitDead(p2!), true, 'the least recently used session was not closed');
      assert.equal(isAlive(p1!), true);
      assert.equal(isAlive(p3!), true);

      // Both sessions busy: a third tenant is refused instead of starting a third process. A call
      // holds its session from the moment it is made, so these two are busy until the release.
      const busy1 = transport.listTools({ tenantId: 't1', server: 'held' });
      const busy2 = transport.listTools({ tenantId: 't2', server: 'held' });
      await assert.rejects(
        () => transport.listTools({ tenantId: 't9', server: 'odd' }),
        (err: unknown) => (err as { code?: unknown })?.code === CODE_MCP_SESSION_LIMIT
      );
      writeFileSync(release, '');
      const [held1, held2] = await Promise.all([busy1, busy2]);
      assert.equal(held1[0]?.name, 'odd.tool');
      assert.equal(held2[0]?.name, 'odd.tool');
      // Starting those two closed the odd sessions they replaced; no third process was started.
      assert.equal(pids().length, 5);
      for (const pid of [p1!, p3!]) assert.equal(await waitDead(pid), true, `evicted server ${pid} was not closed`);
    } finally {
      await transport.close();
      for (const pid of pids()) if (isAlive(pid)) process.kill(pid, 'SIGKILL');
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('closes a server process with no call for sessionIdleMs, and starts a new one for the next call', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'neusym-mcp-stdio-idle-'));
    const serverScript = writeOddMcpServer(dir);
    const pidLog = join(dir, 'pids.log');
    const pids = pidsIn(pidLog);
    const transport = createStdioMcpTransportDriver({
      hostEnv: { PATH: process.env.PATH, ODD_PID_LOG: pidLog },
      servers: { odd: { command: process.execPath, args: [serverScript], envAllowlist: ['ODD_PID_LOG'], startupTimeoutMs: 120_000 } },
      maxSessions: 2,
      sessionIdleMs: 200,
    });
    try {
      await transport.listTools({ tenantId: 't1', server: 'odd' });
      await transport.listTools({ tenantId: 't2', server: 'odd' });
      const live = pids();
      assert.equal(live.length, 2);
      for (const pid of live) assert.equal(await waitDead(pid), true, `idle server ${pid} was not closed`);
      const again = await transport.listTools({ tenantId: 't1', server: 'odd' });
      assert.equal(again[0]?.name, 'odd.tool');
      assert.equal(pids().length, 3, 'the next call starts a new server process');
    } finally {
      await transport.close();
      for (const pid of pids()) if (isAlive(pid)) process.kill(pid, 'SIGKILL');
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('takes rotated secrets: new calls get them, the old process finishes its calls first, and an empty value is refused', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'neusym-mcp-stdio-rotate-'));
    const serverScript = writeFakeMcpStdioServer(dir);
    const transport = createStdioMcpTransportDriver({
      hostEnv: { PATH: process.env.PATH },
      secrets: { crmKey: 'key-v1' },
      servers: { crm: { command: process.execPath, args: [serverScript], secretEnv: { MCP_API_KEY: 'crmKey' } } },
    });
    const leasedKey = async (): Promise<unknown> => {
      const res = await transport.callTool({ tenantId: 't1', server: 'crm', name: 'env.inspect', args: {} });
      return JSON.parse((res.content[0] as { text: string }).text).leasedSecret;
    };
    try {
      assert.equal(await leasedKey(), 'key-v1');

      // A call in flight on the old process finishes before updateSecrets settles.
      let slowDone = false;
      const slow = transport
        .callTool({ tenantId: 't1', server: 'crm', name: 'slow.op', args: { delayMs: 300 } })
        .then((res) => {
          slowDone = true;
          return res;
        });
      await new Promise((r) => setTimeout(r, 50));
      await transport.updateSecrets({ crmKey: 'key-v2' });
      assert.equal(slowDone, true, 'updateSecrets settled while the old process still served a call');
      assert.equal(((await slow).content[0] as { text: string }).text, 'late');
      assert.equal(await leasedKey(), 'key-v2');

      await assert.rejects(() => transport.updateSecrets({ crmKey: '' }), /keeps the current value/);
      await assert.rejects(() => transport.updateSecrets({}), /keeps the current value/);
      assert.equal(await leasedKey(), 'key-v2');
    } finally {
      await transport.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
