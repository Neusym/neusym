import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Kernel } from '@neusym/kernel';
import { createOperatorServer, createServerLogger, serverLogFormatFrom } from '../src/index.js';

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
});
