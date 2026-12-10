import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ApprovalRow, StreamEvent } from '@neusym/lib-server-protocol';
import { ApiError, NeusymClient, createSseParser, type SseFrame } from '../src/client.js';

interface Call {
  readonly url: string;
  readonly method: string;
  readonly headers: Record<string, string>;
  readonly body?: unknown;
}

function fakeFetch(respond: (call: Call) => Response): { fetchImpl: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const call: Call = {
      url: String(input),
      method: init?.method ?? 'GET',
      headers: Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>)),
      ...(init?.body !== undefined ? { body: JSON.parse(String(init.body)) } : {}),
    };
    calls.push(call);
    return respond(call);
  }) as typeof fetch;
  return { fetchImpl, calls };
}

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('createSseParser', () => {
  it('emits one frame per blank-line-terminated block, whatever the chunking', () => {
    const frames: SseFrame[] = [];
    const feed = createSseParser((f) => frames.push(f));
    const text = ': connected\n\nid: 7\nevent: task.changed\ndata: {"a":1}\n\n: keepalive\n\nid: 8\ndata: x\ndata: y\n\n';
    for (const ch of text) feed(ch);
    assert.deepEqual(frames, [
      { id: '7', event: 'task.changed', data: '{"a":1}' },
      { id: '8', data: 'x\ny' },
    ]);
  });

  it('accepts CRLF line endings', () => {
    const frames: SseFrame[] = [];
    createSseParser((f) => frames.push(f))('id: 1\r\ndata: z\r\n\r\n');
    assert.deepEqual(frames, [{ id: '1', data: 'z' }]);
  });
});

describe('NeusymClient', () => {
  it('sends the token as a Bearer header only, never in the URL', async () => {
    const { fetchImpl, calls } = fakeFetch(() => json(200, { tasks: [{ id: 't1', status: 'queued', prompt: 'p' }] }));
    const client = new NeusymClient({ baseUrl: 'http://h:1/', token: 'sekret', fetchImpl });
    const tasks = await client.tasks(5);
    assert.equal(tasks[0]?.id, 't1');
    assert.equal(calls[0]?.url, 'http://h:1/tasks?limit=5');
    assert.equal(calls[0]?.headers.authorization, 'Bearer sekret');
    assert.ok(!calls[0]!.url.includes('sekret'));
  });

  it('turns an error response into an ApiError with the server code and message', async () => {
    // The shape @neusym/server writes: { error: "<CODE>", message }.
    const { fetchImpl } = fakeFetch(() => json(403, { error: 'FORBIDDEN', message: 'no access' }));
    const client = new NeusymClient({ baseUrl: 'http://h', token: 't', fetchImpl });
    await assert.rejects(client.approvals(), (err: unknown) => err instanceof ApiError && err.status === 403 && err.code === 'FORBIDDEN' && err.message === 'no access');
    // Other shapes are read too: a nested error object, and a bare code.
    const nested = fakeFetch(() => json(409, { error: { code: 'CONFLICT', message: 'busy' } }));
    await assert.rejects(new NeusymClient({ baseUrl: 'http://h', token: 't', fetchImpl: nested.fetchImpl }).sweepUnknown(), (err: unknown) => err instanceof ApiError && err.code === 'CONFLICT' && err.message === 'busy');
    const bare = fakeFetch(() => new Response('gateway down', { status: 502 }));
    await assert.rejects(new NeusymClient({ baseUrl: 'http://h', token: 't', fetchImpl: bare.fetchImpl }).sweepUnknown(), (err: unknown) => err instanceof ApiError && err.code === 'HTTP_502' && err.message === 'HTTP 502');
  });

  it('reports a network failure as status 0', async () => {
    const fetchImpl = (async () => {
      throw new TypeError('fetch failed');
    }) as unknown as typeof fetch;
    await assert.rejects(new NeusymClient({ baseUrl: 'http://h', token: 't', fetchImpl }).tasks(), (err: unknown) => err instanceof ApiError && err.status === 0 && err.code === 'NETWORK');
  });

  it('approves for the target state the person was shown, never the hash stored at request time', async () => {
    const { fetchImpl, calls } = fakeFetch((c) =>
      c.method === 'GET' ? json(200, { targetState: { state: { v: 2 }, hash: 'live', changed: true } }) : json(200, {})
    );
    const client = new NeusymClient({ baseUrl: 'http://h', token: 't', fetchImpl });
    const approval: ApprovalRow = { id: 'a/1', status: 'pending', toolName: 'deploy', targetStateHash: 'abc' };
    assert.deepEqual(await client.targetState(approval.id), { state: { v: 2 }, hash: 'live', changed: true });
    assert.equal(calls[0]?.url, 'http://h/approvals/a%2F1/target-state');
    await client.decide(approval, 'approved', 'ok', 'live');
    await client.decide(approval, 'approved', 'ok');
    await client.decide(approval, 'rejected', 'no', 'live');
    assert.equal(calls[1]?.url, 'http://h/approvals/a%2F1/decide');
    assert.deepEqual(calls[1]?.body, { decision: 'approved', reason: 'ok', currentTargetStateHash: 'live' });
    assert.deepEqual(calls[2]?.body, { decision: 'approved', reason: 'ok' });
    assert.deepEqual(calls[3]?.body, { decision: 'rejected', reason: 'no' });
  });

  it('maps the other actions onto the routes the console used', async () => {
    const { fetchImpl, calls } = fakeFetch((c) => (c.url.endsWith('/budget/kill-switch') && c.method === 'GET' ? json(200, { enabled: true }) : json(200, {})));
    const client = new NeusymClient({ baseUrl: 'http://h', token: 't', fetchImpl });
    assert.equal(await client.killSwitch(), true);
    await client.setKillSwitch(false, 'r');
    await client.reconcile('op 1', 'CONFIRMED', 'n');
    await client.sweepUnknown();
    await client.rollback('triage', 'bad');
    await client.cancelTask('t1', 'why');
    assert.deepEqual(
      calls.map((c) => `${c.method} ${c.url.replace('http://h', '')}`),
      ['GET /budget/kill-switch', 'POST /budget/kill-switch', 'POST /operations/op%201/reconcile', 'POST /operations/sweep-unknown', 'POST /releases/rollback', 'POST /tasks/t1/cancel']
    );
    assert.deepEqual(calls[1]?.body, { enabled: false, reason: 'r' });
    assert.deepEqual(calls[2]?.body, { status: 'CONFIRMED', note: 'n' });
    assert.deepEqual(calls[4]?.body, { name: 'triage', reason: 'bad' });
  });

  it('treats a missing budget scope and a missing task tree as empty', async () => {
    const { fetchImpl } = fakeFetch(() => json(404, { error: 'NOT_FOUND', message: 'x' }));
    const client = new NeusymClient({ baseUrl: 'http://h', token: 't', fetchImpl });
    assert.equal(await client.budgetScope('s'), undefined);
    assert.equal(await client.taskTree('t'), undefined);
    assert.deepEqual(await client.refinements(10), []);
  });

  it('lists and rolls back harness-refinement refinements, and treats 503 port-unavailable as empty', async () => {
    const sample = {
      id: 'href/1',
      scope: 'session',
      sessionId: 'sess-1',
      layer: 'prompt_note',
      targetKey: 'k1',
      status: 'applied',
      triggerKind: 'manual',
      triggerEvidence: { runIds: [], defectIds: [], reason: 'fix' },
      createdAt: '2026-11-30T12:00:00Z',
      updatedAt: '2026-11-30T12:00:00Z',
    };
    const { fetchImpl, calls } = fakeFetch((c) =>
      c.method === 'GET' ? json(200, { refinements: [sample] }) : json(200, { refinement: { ...sample, status: 'reverted' } })
    );
    const client = new NeusymClient({ baseUrl: 'http://h', token: 't', fetchImpl });
    const rows = await client.refinements(25);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.id, 'href/1');
    const reverted = await client.rollbackRefinement('href/1', 'bad note');
    assert.equal(reverted.status, 'reverted');
    assert.deepEqual(
      calls.map((c) => `${c.method} ${c.url.replace('http://h', '')}`),
      ['GET /refinements?limit=25', 'POST /refinements/href%2F1/rollback']
    );
    assert.deepEqual(calls[1]?.body, { reason: 'bad note' });

    const unavailable = fakeFetch(() => json(503, { error: 'PORT_UNAVAILABLE', message: 'not loaded' }));
    const uClient = new NeusymClient({ baseUrl: 'http://h', token: 't', fetchImpl: unavailable.fetchImpl });
    assert.deepEqual(await uClient.refinements(), []);
    assert.deepEqual(await uClient.promptNotes(), []);
    assert.equal(await uClient.proposal('prop_1'), undefined);

    const detailFetch = fakeFetch((c) =>
      c.url.includes('/refinements/notes')
        ? json(200, { notes: [{ id: 'pnote_1', sessionId: 's1', key: 'k1', title: 'T', content: 'Body', version: 1, active: true, expiresAtMs: 1, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z' }] })
        : json(200, { proposal: { id: 'prop/7', state: 'evaluated', diff: { before: 'a', after: 'b', lines: [{ op: 'added', text: 'b' }] } } })
    );
    const dClient = new NeusymClient({ baseUrl: 'http://h', token: 't', fetchImpl: detailFetch.fetchImpl });
    assert.equal((await dClient.promptNotes(50))[0]?.content, 'Body');
    assert.equal((await dClient.proposal('prop/7'))?.diff?.after, 'b');
    assert.deepEqual(
      detailFetch.calls.map((c) => `${c.method} ${c.url.replace('http://h', '')}`),
      ['GET /refinements/notes?activeOnly=false&includeExpired=true&limit=50', 'GET /proposals/prop%2F7']
    );
  });

  it('streams events, resuming from a cursor, skipping comments and bad frames', async () => {
    const enc = new TextEncoder();
    const chunks = [': connected\n\nid: 5\nevent: task.changed\ndata: {"seq":5,"type":"task.chan', 'ged","occurredAt":"2026-01-01T00:00:00Z","taskId":"t1","payload":{"status":"running"}}\n\n', 'id: 6\ndata: not json\n\nid: 7\ndata: {"seq":7,"type":"kill_switch.changed","occurredAt":"2026-01-01T00:00:01Z"}\n\n'];
    const { fetchImpl, calls } = fakeFetch(
      () =>
        new Response(
          new ReadableStream({
            start(controller) {
              for (const c of chunks) controller.enqueue(enc.encode(c));
              controller.close();
            },
          }),
          { status: 200, headers: { 'content-type': 'text/event-stream' } }
        )
    );
    const client = new NeusymClient({ baseUrl: 'http://h', token: 'tok', fetchImpl });
    const seen: StreamEvent[] = [];
    let opened = 0;
    await client.streamEvents({ afterSeq: 4, signal: new AbortController().signal, onOpen: () => opened++, onEvent: (e) => seen.push(e) });
    assert.equal(calls[0]?.url, 'http://h/events/stream?afterSeq=4');
    assert.equal(calls[0]?.headers.accept, 'text/event-stream');
    assert.equal(opened, 1);
    assert.deepEqual(seen.map((e) => [e.seq, e.type, e.taskId, e.payload?.status]), [
      [5, 'task.changed', 't1', 'running'],
      [7, 'kill_switch.changed', undefined, undefined],
    ]);
  });

  it('rejects a refused stream with the HTTP status', async () => {
    const { fetchImpl } = fakeFetch(() => json(429, { error: 'STREAM_LIMIT_REACHED', message: 'full' }));
    const client = new NeusymClient({ baseUrl: 'http://h', token: 't', fetchImpl });
    await assert.rejects(client.streamEvents({ signal: new AbortController().signal, onEvent: () => undefined }), (err: unknown) => err instanceof ApiError && err.status === 429);
  });
});
