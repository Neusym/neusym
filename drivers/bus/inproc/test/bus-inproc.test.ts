import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { buildBusContractCases } from '@neusym/contract-bus';
import { createMemoryStore } from '@neusym/driver-store-memory';
import { createSqliteStore, type SqliteStore } from '@neusym/driver-store-sqlite';
import { createInprocBus, DELIVERY_FENCE_SCOPE, type InprocBus } from '../src/index.js';

function createClock() {
  let ms = 1_767_225_600_000;
  return {
    nowMs: () => ms,
    nowIso: () => new Date(ms).toISOString(),
  };
}

function createIds() {
  let n = 0;
  return { next: (p = 'id') => `${p}_${++n}` };
}

describe('@neusym/driver-bus-inproc (contract suite)', () => {
  const cases = buildBusContractCases(() => {
    const clock = createClock();
    const ids = createIds();
    const store = createMemoryStore({ clock, ids });
    const bus = createInprocBus({ store, clock, ids });
    return {
      store,
      bus,
      recreateBus: () => createInprocBus({ store, clock, ids }),
    };
  });

  for (const c of cases) {
    it(c.name, () => c.run());
  }
});

describe('@neusym/driver-bus-inproc (contract suite on a SQLite file; a recreated bus opens its own connection, like another process)', () => {
  const cases = buildBusContractCases(() => {
    const dir = mkdtempSync(join(tmpdir(), 'neusym-bus-'));
    const path = join(dir, 'state.db');
    const clock = createClock();
    const ids = createIds();
    const store = createSqliteStore({ path, clock, ids });
    const others: SqliteStore[] = [];
    return {
      store,
      bus: createInprocBus({ store, clock, ids }),
      recreateBus: () => {
        const connection = createSqliteStore({ path, clock, ids });
        others.push(connection);
        return createInprocBus({ store: connection, clock, ids });
      },
      cleanup: async () => {
        for (const s of others) await s.close();
        rmSync(dir, { recursive: true, force: true });
      },
    };
  });

  for (const c of cases) {
    it(c.name, () => c.run());
  }
});

describe('@neusym/driver-bus-inproc (two processes on one SQLite file)', () => {
  /** Two connections to one file, each with its own bus: `neusym work --watch` beside `neusym run`. */
  async function withTwoProcesses(
    body: (p: { stores: [SqliteStore, SqliteStore]; buses: (fail: boolean) => [InprocBus, InprocBus]; calls: string[] }) => Promise<void>
  ): Promise<void> {
    const dir = mkdtempSync(join(tmpdir(), 'neusym-bus-2p-'));
    const path = join(dir, 'state.db');
    const clock = createClock();
    const ids = createIds();
    const stores: [SqliteStore, SqliteStore] = [createSqliteStore({ path, clock, ids }), createSqliteStore({ path, clock, ids })];
    const calls: string[] = [];
    const busOf = (store: SqliteStore, who: string, fail: boolean): InprocBus => {
      const bus = createInprocBus({ store, clock, ids });
      bus.subscribe({
        consumerId: 'kit:reactor',
        eventTypes: ['job'],
        onFailure: 'dead-letter',
        maxAttempts: 2,
        handler: async (ev) => {
          calls.push(`${who}:${ev.seq}`);
          await new Promise((resolve) => setTimeout(resolve, 5));
          if (fail) throw new Error('boom');
        },
      });
      return bus;
    };
    try {
      await body({ stores, buses: (fail) => [busOf(stores[0], 'P1', fail), busOf(stores[1], 'P2', fail)], calls });
    } finally {
      for (const s of stores) await s.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it('concurrent drains in two processes run the handler once per event', () =>
    withTwoProcesses(async ({ stores, buses, calls }) => {
      const [b1, b2] = buses(false);
      await b1.start();
      await b2.start();
      const { events } = await stores[0].commit({ tenantId: 't1', events: [{ type: 'job', source: 'x', traceId: 'tr', payload: {} }] });
      const reports = await Promise.all([b1.drain('t1'), b2.drain('t1')]);
      assert.equal(calls.length, 1, `one handler call, got ${calls.join(', ')}`);
      assert.deepEqual(reports.map((r) => r.yielded === true).sort(), [false, true]);
      assert.equal(reports.reduce((n, r) => n + r.delivered, 0), 1);
      assert.equal(await stores[1].getCursor('t1', 'kit:reactor'), events[0]!.seq);
      // Each drain took the tenant's delivery fence once
      assert.equal(await stores[0].getFenceEpoch('t1', DELIVERY_FENCE_SCOPE), 2);
    }));

  it('a failing dead-letter consumer gets one failure counted per attempt, not one per process', () =>
    withTwoProcesses(async ({ stores, buses, calls }) => {
      const [b1, b2] = buses(true);
      await b1.start();
      await b2.start();
      await stores[0].commit({ tenantId: 't2', events: [{ type: 'job', source: 'x', traceId: 'tr', payload: {} }] });
      const reports = await Promise.all([b1.drain('t2'), b2.drain('t2')]);
      assert.deepEqual(
        reports.flatMap((r) => r.failures ?? []).map((f) => [f.attempts, f.deadLettered]),
        [[1, false]]
      );
      assert.deepEqual(
        (await stores[0].listDeliveryFailures({ tenantId: 't2' })).map((f) => [f.status, f.attempts]),
        [['retrying', 1]]
      );
      assert.equal(calls.length, 1);
      // The next attempt, from either process, is the last of maxAttempts = 2
      const last = await b2.drain('t2');
      assert.deepEqual(last.failures?.map((f) => [f.attempts, f.deadLettered]), [[2, true]]);
    }));

  /** Two buses on two connections to one file, each with the consumers given. */
  async function twoBuses(
    subscribe: (bus: InprocBus, who: 'P1' | 'P2') => void,
    body: (p: { stores: [SqliteStore, SqliteStore]; b1: InprocBus; b2: InprocBus }) => Promise<void>
  ): Promise<void> {
    const dir = mkdtempSync(join(tmpdir(), 'neusym-bus-30-'));
    const path = join(dir, 'state.db');
    const clock = createClock();
    const ids = createIds();
    const stores: [SqliteStore, SqliteStore] = [createSqliteStore({ path, clock, ids }), createSqliteStore({ path, clock, ids })];
    const b1 = createInprocBus({ store: stores[0], clock, ids });
    const b2 = createInprocBus({ store: stores[1], clock, ids });
    subscribe(b1, 'P1');
    subscribe(b2, 'P2');
    await b1.start();
    await b2.start();
    try {
      await body({ stores, b1, b2 });
    } finally {
      for (const st of stores) await st.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }
  const jobs = (n: number) =>
    Array.from({ length: n }, (_, i) => ({ type: 'job', source: 'x', traceId: 'tr', payload: { i } }));

  it('review #30: an idle drain in another process does not cut off a delivery in progress', async () => {
    let other!: InprocBus;
    const calls: number[] = [];
    await twoBuses(
      (bus, who) => {
        if (who === 'P2') {
          other = bus;
          bus.subscribe({ consumerId: 'kit:idle', eventTypes: ['never'], handler: async () => undefined });
          return;
        }
        bus.subscribe({
          consumerId: 'kit:reactor',
          eventTypes: ['job'],
          handler: async (ev) => {
            calls.push(ev.seq);
            // Another process drains the tenant mid-delivery, with nothing of its own to deliver.
            if (calls.length === 2) await other.drain('t1');
          },
        });
      },
      async ({ stores, b1 }) => {
        await stores[0].commit({ tenantId: 't1', events: jobs(5) });
        const report = await b1.drain('t1');
        assert.equal(report.yielded, undefined);
        assert.equal(report.delivered, 5);
        assert.equal(calls.length, 5);
      }
    );
  });

  it('review #30: a takeover repeats at most the event in flight, and both processes make progress', async () => {
    let p2!: InprocBus;
    const calls: string[] = [];
    await twoBuses(
      (bus, who) => {
        if (who === 'P2') p2 = bus;
        bus.subscribe({
          consumerId: 'kit:reactor',
          eventTypes: ['job'],
          handler: async (ev) => {
            calls.push(`${who}:${ev.seq}`);
            // P1, on its third event, is overtaken by P2, which delivers what is left.
            if (who === 'P1' && calls.filter((c) => c.startsWith('P1')).length === 3) await p2.drain('t1');
          },
        });
      },
      async ({ stores, b1 }) => {
        const { events } = await stores[0].commit({ tenantId: 't1', events: jobs(5) });
        const report = await b1.drain('t1');
        assert.equal(report.yielded, true);
        const seqs = events.map((e) => e.seq);
        // P1 handled 1-3 and saved 1-2; P2 took over at 3: only the event in flight ran twice.
        assert.deepEqual(calls, [
          `P1:${seqs[0]}`, `P1:${seqs[1]}`, `P1:${seqs[2]}`,
          `P2:${seqs[2]}`, `P2:${seqs[3]}`, `P2:${seqs[4]}`,
        ]);
        assert.equal(await stores[0].getCursor('t1', 'kit:reactor'), seqs[4]);
      }
    );
  });

  it('a delivery reads the delivery fence once per pass, since each cursor save checks it', async () => {
    const clock = createClock();
    const ids = createIds();
    const store = createMemoryStore({ clock, ids });
    let fenceReads = 0;
    let cursorSaves = 0;
    const counted = new Proxy(store, {
      get(target, prop) {
        const value: unknown = Reflect.get(target, prop, target);
        if (typeof value !== 'function') return value;
        const fn = (value as (...args: unknown[]) => unknown).bind(target);
        if (prop === 'getFenceEpoch') return (...args: unknown[]) => (fenceReads++, fn(...args));
        if (prop === 'advanceCursor') return (...args: unknown[]) => (cursorSaves++, fn(...args));
        return fn;
      },
    });
    const bus = createInprocBus({ store: counted, clock, ids });
    const seen: number[] = [];
    bus.subscribe({ consumerId: 'c1', eventTypes: ['tick'], handler: (ev) => void seen.push(ev.seq) });
    await bus.start();
    await store.commit({
      tenantId: 't1',
      events: [1, 2, 3, 4, 5].map((n) => ({ type: n === 3 ? 'other' : 'tick', source: 'p', traceId: 'tr', payload: { n } })),
    });
    assert.equal((await bus.drain('t1')).delivered, 4);
    assert.deepEqual(seen, [1, 2, 4, 5]);
    assert.equal(fenceReads, 1);
    assert.equal(cursorSaves, 4, 'still one save per handled event (review #30)');
  });

  it('one process never cuts off its own deliveries: queued drains of a tenant each finish', async () => {
    const clock = createClock();
    const ids = createIds();
    const store = createMemoryStore({ clock, ids });
    const bus = createInprocBus({ store, clock, ids });
    const seen: number[] = [];
    bus.subscribe({
      consumerId: 'slow',
      eventTypes: ['*'],
      handler: async (ev) => {
        await new Promise((resolve) => setTimeout(resolve, 1));
        seen.push(ev.seq);
      },
    });
    await bus.start();
    await store.commit({ tenantId: 't1', events: [1, 2, 3].map((n) => ({ type: 'tick', source: 'p', traceId: 'tr', payload: { n } })) });
    const reports = await Promise.all([bus.drain('t1'), bus.drain('t1'), bus.drain()]);
    assert.deepEqual(reports.map((r) => r.yielded ?? false), [false, false, false]);
    assert.deepEqual(seen, [1, 2, 3]);
  });
});
