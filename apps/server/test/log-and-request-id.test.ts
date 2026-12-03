import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { TASKS_PORT } from '@neusym/contract-tasks';
import type { Kernel } from '@neusym/kernel';
import {
  accessLogFrom,
  createOperatorServer,
  createServerLogger,
  serverLogFormatFrom,
  type ServerRequestRecord,
} from '../src/index.js';

const serverBin = resolve(import.meta.dirname, '../src/index.js');

/** Runs neusym-server to its exit (a start that fails), with the given arguments and environment. */
function runServer(args: readonly string[], env: Record<string, string>): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolvePromise) => {
    const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('NEUSYM_')));
    execFile(process.execPath, [serverBin, ...args], { env: { ...base, ...env }, timeout: 60_000 }, (err, stdout, stderr) => {
      const code = err ? ((err as { code?: unknown }).code as number | null) : 0;
      resolvePromise({ code: typeof code === 'number' ? code : null, stdout, stderr });
    });
  });
}

describe('@neusym/server logs and request ids', () => {
  it('writes text or one JSON object per line, errors to stderr with their stack and code', () => {
    const lines: { sink: string; line: string }[] = [];
    const sinks = (sink: string) => (line: string) => lines.push({ sink, line });
    const at = () => new Date('2026-12-02T10:00:00.000Z');
    const err = Object.assign(new Error('pool exhausted'), { code: 'STORE_UNAVAILABLE' });

    const json = createServerLogger('json', { out: sinks('out'), err: sinks('err'), now: at });
    json.info('listening', { url: 'http://127.0.0.1:3000', skipped: undefined });
    json.error('GET /tasks failed with 500', err, { requestId: 'req-1' });
    assert.deepEqual(JSON.parse(lines[0]!.line), { time: '2026-12-02T10:00:00.000Z', level: 'info', msg: 'listening', url: 'http://127.0.0.1:3000' });
    assert.equal(lines[1]!.sink, 'err');
    const parsed = JSON.parse(lines[1]!.line) as { requestId: string; err: { code: string; message: string; stack: string } };
    assert.equal(parsed.requestId, 'req-1');
    assert.equal(parsed.err.code, 'STORE_UNAVAILABLE');
    assert.match(parsed.err.stack, /pool exhausted/);
    assert.ok(lines.every((l) => l.line.endsWith('\n') && !l.line.slice(0, -1).includes('\n')), 'one line each');

    lines.length = 0;
    const text = createServerLogger('text', { out: sinks('out'), err: sinks('err'), now: at });
    text.info('readiness: ready', { failing: 'store vault' });
    assert.equal(lines[0]!.line, '2026-12-02T10:00:00.000Z readiness: ready failing="store vault"\n');

    assert.equal(serverLogFormatFrom('JSON'), 'json');
    assert.equal(serverLogFormatFrom(undefined), 'text');
  });

  it('reports a failed start in the log format: one JSON line with NEUSYM_LOG_FORMAT=json, the message alone in text', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'neusym-start-'));
    try {
      const usage = await runServer([], { NEUSYM_LOG_FORMAT: 'json' });
      assert.equal(usage.code, 1);
      const usageLine = JSON.parse(usage.stderr) as { level: string; msg: string };
      assert.equal(usageLine.level, 'error');
      assert.match(usageLine.msg, /^Usage: neusym-server <workspace-dir>/);

      const tls = await runServer([dir], { NEUSYM_LOG_FORMAT: 'json', NEUSYM_TLS_CERT_FILE: join(dir, 'only.crt') });
      assert.equal(tls.code, 1);
      assert.equal((JSON.parse(tls.stderr) as { msg: string }).msg, 'NEUSYM_TLS_CERT_FILE and NEUSYM_TLS_KEY_FILE must be set together.');

      // The workspace cannot open (no workspace.json): the error itself is in the line, with its stack.
      const boot = await runServer([join(dir, 'missing')], { NEUSYM_LOG_FORMAT: 'json', NEUSYM_OPERATOR_TOKEN: 'op' });
      assert.equal(boot.code, 1);
      assert.equal(boot.stderr.trimEnd().split('\n').length, 1, boot.stderr);
      const bootLine = JSON.parse(boot.stderr) as { level: string; msg: string; err: { message: string; stack: string } };
      assert.equal(bootLine.level, 'error');
      assert.equal(bootLine.msg, bootLine.err.message);
      assert.ok(bootLine.err.stack.length > 0);

      const text = await runServer([dir], { NEUSYM_TLS_KEY_FILE: join(dir, 'only.key') });
      assert.equal(text.code, 1);
      assert.match(text.stderr, /^\S+ NEUSYM_TLS_CERT_FILE and NEUSYM_TLS_KEY_FILE must be set together\.\n$/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('answers each request with an X-Request-Id, keeps a well-formed one, and reports it with a 500', async () => {
    const kernel = {
      getPort: () => {
        throw new Error('port lookup broke');
      },
    } as unknown as Kernel;
    const reported: { requestId?: string; path: string }[] = [];
    const srv = createOperatorServer({
      kernel,
      tokens: { 'op-1': { tenantId: 't1', actorId: 'a1', roles: ['operator'] } },
      onInternalError: (_err, request) => reported.push({ path: request.path, ...(request.requestId ? { requestId: request.requestId } : {}) }),
    });
    const { url } = await srv.listen(0, '127.0.0.1');
    try {
      const made = await fetch(`${url}/livez`);
      assert.match(made.headers.get('x-request-id') ?? '', /^[0-9a-f]{24}$/);
      const kept = await fetch(`${url}/livez`, { headers: { 'x-request-id': 'lb-7f3a.12' } });
      assert.equal(kept.headers.get('x-request-id'), 'lb-7f3a.12');
      const replaced = await fetch(`${url}/livez`, { headers: { 'x-request-id': 'has spaces <script>' } });
      assert.match(replaced.headers.get('x-request-id') ?? '', /^[0-9a-f]{24}$/);

      const failed = await fetch(`${url}/approvals`, { headers: { authorization: 'Bearer op-1', 'x-request-id': 'trace-500' } });
      assert.equal(failed.status, 500);
      assert.equal(failed.headers.get('x-request-id'), 'trace-500');
      assert.deepEqual(reported, [{ path: '/approvals', requestId: 'trace-500' }]);
    } finally {
      await srv.close();
    }
  });

  it('reports each finished request with its route, status, tenant and trace; a request makes one trace, which a 500 names too', async () => {
    let minted = 0;
    const contexts: { traceId: string; actorId?: string }[] = [];
    const kernel = {
      getPort: (name: string) =>
        name === TASKS_PORT
          ? {
              listTasks: async (ctx: { actorId?: string }) => {
                if (ctx.actorId === 'a2') throw new Error('task store gone');
                return [];
              },
              getTask: async (_ctx: unknown, id: string) => ({ id, actorId: 'someone-else' }),
              runTask: async (_ctx: unknown, id: string) => ({ id }),
            }
          : undefined,
      createContext: (input: { tenantId: string; actorId?: string; traceId?: string }) => {
        const ctx = { ...input, traceId: input.traceId ?? `tr_${++minted}` };
        contexts.push(ctx);
        return ctx;
      },
      settleEvents: async () => undefined,
    } as unknown as Kernel;
    const finished: ServerRequestRecord[] = [];
    const failed: { traceId?: string }[] = [];
    const srv = createOperatorServer({
      kernel,
      tokens: {
        'op-1': { tenantId: 't1', actorId: 'a1', roles: ['operator'] },
        'op-2': { tenantId: 't2', actorId: 'a2', roles: ['operator'] },
      },
      onRequestFinished: (r) => finished.push(r),
      onInternalError: (_err, request) => failed.push({ ...(request.traceId ? { traceId: request.traceId } : {}) }),
    });
    const { url } = await srv.listen(0, '127.0.0.1');
    const settled = async (n: number) => {
      for (let i = 0; i < 100 && finished.length < n; i++) await new Promise((r) => setTimeout(r, 10));
    };
    try {
      await (await fetch(`${url}/livez?probe=1`, { headers: { 'x-request-id': 'probe-1' } })).text();
      await (await fetch(`${url}/tasks`, { headers: { authorization: 'Bearer op-1' } })).text();
      // The run reads the task, then runs it as its own actor: two contexts, one trace.
      await (await fetch(`${url}/tasks/task-9/run`, { method: 'POST', headers: { authorization: 'Bearer op-1' } })).text();
      assert.equal((await fetch(`${url}/tasks`, { headers: { authorization: 'Bearer op-2' } })).status, 500);
      await (await fetch(`${url}/nowhere`)).text();
      await settled(5);

      const [probe, list, run, broken, unmatched] = finished;
      assert.deepEqual(
        { ...probe!, durationMs: 0 },
        { method: 'GET', path: '/livez', route: 'livez', status: 200, durationMs: 0, requestId: 'probe-1' }
      );
      assert.ok(probe!.durationMs >= 0);
      assert.deepEqual(
        { route: list!.route, status: list!.status, tenantId: list!.tenantId, traceId: list!.traceId },
        { route: 'tasks.list', status: 200, tenantId: 't1', traceId: 'tr_1' }
      );
      assert.equal(run!.route, 'tasks.run');
      assert.deepEqual(contexts.slice(1, 3).map((c) => [c.actorId, c.traceId]), [['a1', 'tr_2'], ['someone-else', 'tr_2']]);
      assert.equal(run!.traceId, 'tr_2');
      assert.deepEqual({ status: broken!.status, tenantId: broken!.tenantId, traceId: broken!.traceId }, { status: 500, tenantId: 't2', traceId: 'tr_3' });
      assert.deepEqual(failed, [{ traceId: 'tr_3' }]);
      assert.deepEqual({ route: unmatched!.route, status: unmatched!.status }, { route: 'unmatched', status: 404 });
      assert.ok(finished.every((r) => /^[0-9a-z-]+$/i.test(r.requestId) && r.aborted === undefined));
    } finally {
      await srv.close();
    }
    assert.equal(accessLogFrom(' On '), true);
    assert.equal(accessLogFrom('1'), true);
    assert.equal(accessLogFrom('0'), false);
    assert.equal(accessLogFrom(undefined), false);
  });
});
