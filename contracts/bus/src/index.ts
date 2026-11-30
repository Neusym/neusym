import assert from 'node:assert/strict';
import type { BusSlot, PortContract, StoredEvent, StoreSlot } from '@neusym/sdk';
import contractJson from '../contract.json' with { type: 'json' };

export type {
  BusDeliveryFailure,
  BusDeliveryReport,
  BusEventHandler,
  BusSlot,
  BusSubscription,
  BusWatchOptions,
  EventHandler,
} from '@neusym/sdk';

export const BUS_PORT = 'bus@1' as const;
export type BusDriver = BusSlot;

export const BUS_CONTRACT: PortContract = {
  port: BUS_PORT,
  kind: 'driver',
  capabilities: contractJson.capabilities,
  description: contractJson.description,
};

export interface BusContractFixture {
  store: StoreSlot;
  bus: BusDriver;
  /** Recreates a fresh bus instance pointing at the SAME underlying store (simulates process restart). */
  recreateBus: () => BusDriver;
  cleanup?: () => Promise<void> | void;
}

export type BusContractFixtureBuilder = () => Promise<BusContractFixture> | BusContractFixture;

export interface BusContractCase {
  name: string;
  run(): Promise<void>;
}

/**
 * Reusable driver-agnostic contract suite for every `drivers/bus/*` driver.
 */
export function buildBusContractCases(createFixture: BusContractFixtureBuilder): readonly BusContractCase[] {
  const withFixture = async (body: (f: BusContractFixture) => Promise<void>): Promise<void> => {
    const fixture = await createFixture();
    try {
      await body(fixture);
    } finally {
      await fixture.bus.close?.();
      await fixture.store.close?.();
      await fixture.cleanup?.();
    }
  };

  return [
    {
      name: 'delivers matching events and wildcard subscriptions with independent cursors',
      run: () =>
        withFixture(async ({ store, bus }) => {
          const seenA: StoredEvent[] = [];
          const seenAll: StoredEvent[] = [];

          bus.subscribe({
            consumerId: 'only-alpha',
            eventTypes: ['alpha.done'],
            handler: (ev) => {
              seenA.push(ev);
            },
          });
          bus.subscribe({
            consumerId: 'observer',
            eventTypes: ['*'],
            handler: (ev) => {
              seenAll.push(ev);
            },
          });

          await store.commit({
            tenantId: 't1',
            events: [
              { type: 'alpha.done', source: 'p1', traceId: 'tr-1', payload: { n: 1 } },
              { type: 'beta.done', source: 'p2', traceId: 'tr-1', payload: { n: 2 } },
            ],
          });

          const report = await bus.drain('t1');
          assert.equal(report.failed, 0);
          assert.equal(seenA.length, 1);
          assert.equal(seenA[0]!.type, 'alpha.done');
          assert.equal(seenAll.length, 2);

          // Second drain delivers nothing new
          const report2 = await bus.drain('t1');
          assert.equal(report2.delivered, 0);
        }),
    },
    {
      name: 'does not advance cursor on handler failure and replays cleanly on retry',
      run: () =>
        withFixture(async ({ store, bus }) => {
          let attempts = 0;
          const okEvents: string[] = [];

          bus.subscribe({
            consumerId: 'flaky',
            eventTypes: ['work.ready'],
            handler: (ev) => {
              attempts++;
              if (attempts === 1) throw new Error('transient boom');
              okEvents.push(ev.id);
            },
          });

          await store.commit({
            tenantId: 't1',
            events: [{ type: 'work.ready', source: 'p1', traceId: 'tr-1', payload: {} }],
          });

          const first = await bus.drain('t1');
          assert.equal(first.failed, 1);
          assert.equal(first.failures?.length, 1);
          assert.equal(first.failures?.[0]?.consumerId, 'flaky');
          assert.equal(first.failures?.[0]?.eventType, 'work.ready');
          assert.match(first.failures?.[0]?.message ?? '', /transient boom/);
          assert.equal(okEvents.length, 0);
          assert.equal(await store.getCursor('t1', 'flaky'), 0);

          const second = await bus.replayPending('t1', 'flaky');
          assert.equal(second.failed, 0);
          assert.equal(second.delivered, 1);
          assert.equal(okEvents.length, 1);
          assert.ok((await store.getCursor('t1', 'flaky')) > 0);
        }),
    },
    {
      name: 'boot replay delivers unacked events after restart without duplicating acked events',
      run: () =>
        withFixture(async ({ store, bus, recreateBus }) => {
          const delivered: number[] = [];
          bus.subscribe({
            consumerId: 'c1',
            eventTypes: ['step.saved'],
            handler: (ev) => {
              delivered.push((ev.payload as { step: number }).step);
            },
          });

          await store.commit({
            tenantId: 't1',
            events: [{ type: 'step.saved', source: 'p1', traceId: 'tr-1', payload: { step: 1 } }],
          });
          await bus.drain('t1');
          assert.deepEqual(delivered, [1]);

          // Event written before crash / restart while bus is down
          await store.commit({
            tenantId: 't1',
            events: [{ type: 'step.saved', source: 'p1', traceId: 'tr-2', payload: { step: 2 } }],
          });

          const restartedBus = recreateBus();
          try {
            restartedBus.subscribe({
              consumerId: 'c1',
              eventTypes: ['step.saved'],
              handler: (ev) => {
                delivered.push((ev.payload as { step: number }).step);
              },
            });
            await restartedBus.replayPending('t1');
            assert.deepEqual(delivered, [1, 2]);
          } finally {
            await restartedBus.close?.();
          }
        }),
    },
    {
      name: 'delivers events committed by handlers in the same drain, whatever order consumers subscribed in',
      run: () =>
        withFixture(async ({ store, bus }) => {
          const seen: string[] = [];
          // Subscribed first, but listens to what the second consumer produces
          bus.subscribe({
            consumerId: 'downstream',
            eventTypes: ['b.done'],
            handler: (ev) => {
              seen.push(ev.type);
            },
          });
          bus.subscribe({
            consumerId: 'producer',
            eventTypes: ['a.done'],
            handler: async (ev) => {
              await store.commit({
                tenantId: ev.tenantId,
                events: [{ type: 'b.done', source: 'producer', traceId: ev.traceId, payload: {} }],
              });
            },
          });
          await bus.start?.();
          await store.commit({ tenantId: 't1', events: [{ type: 'a.done', source: 'p1', traceId: 'tr-1', payload: {} }] });

          const report = await bus.drain('t1');
          assert.equal(report.failed, 0);
          assert.equal(report.delivered, 2);
          assert.deepEqual(seen, ['b.done']);
          assert.equal(report.roundLimitReached, undefined);
        }),
    },
    {
      name: 'concurrent drains of one tenant deliver each event once',
      run: () =>
        withFixture(async ({ store, bus }) => {
          const seen: number[] = [];
          bus.subscribe({
            consumerId: 'slow',
            eventTypes: ['*'],
            handler: async (ev) => {
              await Promise.resolve();
              seen.push(ev.seq);
            },
          });
          await bus.start?.();
          await store.commit({
            tenantId: 't1',
            events: [1, 2, 3].map((n) => ({ type: 'tick', source: 'p1', traceId: 'tr-1', payload: { n } })),
          });
          const reports = await Promise.all([bus.drain('t1'), bus.drain('t1'), bus.replayPending('t1')]);
          assert.equal(reports.reduce((n, r) => n + r.delivered, 0), 3);
          assert.equal(new Set(seen).size, 3);
          assert.equal(seen.length, 3);
        }),
    },
    {
      name: 'two buses on one store (two processes): the later delivery takes the tenant over, and the earlier one stops without counting a failure',
      run: () =>
        withFixture(async ({ store, bus, recreateBus }) => {
          const other = recreateBus();
          try {
            const calls: string[] = [];
            /** Holds the first bus inside its handler for one event, until released. */
            let hold: { name: string; entered: () => void; gate: Promise<void> } | undefined;
            let release = (): void => undefined;
            const holdFirstOn = (name: string): Promise<void> =>
              new Promise<void>((resolveEntered) => {
                const gate = new Promise<void>((resolve) => (release = () => resolve()));
                hold = { name, entered: () => resolveEntered(), gate };
              });
            const nameOf = (ev: StoredEvent) => (ev.payload as { name: string }).name;
            const subscribe = (b: BusDriver, who: string) =>
              b.subscribe({
                consumerId: 'reactor',
                eventTypes: ['job'],
                onFailure: 'dead-letter',
                maxAttempts: 2,
                handler: async (ev) => {
                  calls.push(`${who}:${nameOf(ev)}`);
                  if (who === 'first' && hold?.name === nameOf(ev)) {
                    const { entered, gate } = hold;
                    hold = undefined;
                    entered();
                    await gate;
                  }
                  if (nameOf(ev) === 'bad') throw new Error(`${who} cannot handle bad`);
                },
              });
            subscribe(bus, 'first');
            subscribe(other, 'second');
            await bus.start?.();
            await other.start?.();
            const jobs = (...names: string[]) =>
              store.commit({ tenantId: 't1', events: names.map((name) => ({ type: 'job', source: 'p1', traceId: 'tr', payload: { name } })) });

            // The first bus is inside its handler when the second starts: the second delivers everything
            const [, two] = (await jobs('one', 'two')).events as [StoredEvent, StoredEvent];
            let entered = holdFirstOn('one');
            let firstRun = bus.drain('t1');
            await entered;
            const taken = await other.drain('t1');
            assert.deepEqual([taken.delivered, taken.failed], [2, 0]);
            release();
            assert.equal((await firstRun).failed, 0);
            // ...and the first stopped after the handler it was in, without handling "two"
            assert.deepEqual(calls, ['first:one', 'second:one', 'second:two']);
            assert.equal(await store.getCursor('t1', 'reactor'), two.seq);

            // A failing event: the attempt of the delivery taken over is not counted
            calls.length = 0;
            await jobs('bad');
            entered = holdFirstOn('bad');
            firstRun = bus.drain('t1');
            await entered;
            const counted = await other.drain('t1');
            assert.deepEqual(counted.failures?.map((f) => [f.attempts, f.deadLettered]), [[1, false]]);
            release();
            const stopped = await firstRun;
            assert.deepEqual([stopped.failed, stopped.failures ?? []], [0, []]);
            assert.deepEqual(
              (await store.listDeliveryFailures({ tenantId: 't1' })).map((f) => [f.consumerId, f.status, f.attempts]),
              [['reactor', 'retrying', 1]]
            );
            // So maxAttempts counts attempts across both buses: the next one is the last
            const last = await bus.drain('t1');
            assert.deepEqual(last.failures?.map((f) => [f.attempts, f.deadLettered]), [[2, true]]);
            assert.deepEqual(calls, ['first:bad', 'second:bad', 'first:bad']);
          } finally {
            await other.close?.();
          }
        }),
    },
    {
      name: 'startAt latest skips events from before the consumer was first registered, and keeps its place after restart',
      run: () =>
        withFixture(async ({ store, bus, recreateBus }) => {
          const seen: string[] = [];
          const subscribe = (b: BusDriver) =>
            b.subscribe({
              consumerId: 'reactor',
              eventTypes: ['ping'],
              startAt: 'latest',
              handler: (ev) => {
                seen.push((ev.payload as { name: string }).name);
              },
            });
          await store.commit({ tenantId: 't1', events: [{ type: 'ping', source: 'p1', traceId: 'tr', payload: { name: 'history' } }] });
          subscribe(bus);
          await bus.start?.();
          await store.commit({ tenantId: 't1', events: [{ type: 'ping', source: 'p1', traceId: 'tr', payload: { name: 'after-install' } }] });
          // A tenant the consumer never handled yet starts from the same place, not from its first event
          await store.commit({ tenantId: 't2', events: [{ type: 'ping', source: 'p1', traceId: 'tr', payload: { name: 'other-tenant' } }] });
          await bus.drain('t1');
          await bus.drain('t2');
          assert.deepEqual(seen, ['after-install', 'other-tenant']);

          const restarted = recreateBus();
          try {
            subscribe(restarted);
            await store.commit({ tenantId: 't1', events: [{ type: 'ping', source: 'p1', traceId: 'tr', payload: { name: 'while-down' } }] });
            await restarted.start?.();
            await restarted.drain('t1');
            assert.deepEqual(seen, ['after-install', 'other-tenant', 'while-down']);
          } finally {
            await restarted.close?.();
          }
        }),
    },
    {
      name: 'dead-letter consumers set a failing event aside after maxAttempts and move on; block consumers hold it',
      run: () =>
        withFixture(async ({ store, bus }) => {
          let projectionFixed = false;
          const reacted: string[] = [];
          const projected: string[] = [];
          const nameOf = (ev: StoredEvent) => (ev.payload as { name: string }).name;
          bus.subscribe({
            consumerId: 'reactor',
            eventTypes: ['job'],
            onFailure: 'dead-letter',
            maxAttempts: 2,
            handler: (ev) => {
              if (nameOf(ev) === 'bad') throw new Error('reactor cannot handle bad');
              reacted.push(nameOf(ev));
            },
          });
          bus.subscribe({
            consumerId: 'projection',
            eventTypes: ['job'],
            handler: (ev) => {
              if (nameOf(ev) === 'bad' && !projectionFixed) throw new Error('projection cannot handle bad yet');
              projected.push(nameOf(ev));
            },
          });
          await bus.start?.();
          await store.commit({
            tenantId: 't1',
            events: ['bad', 'good'].map((name) => ({ type: 'job', source: 'p1', traceId: 'tr', payload: { name } })),
          });

          const first = await bus.drain('t1');
          assert.deepEqual(
            first.failures?.map((f) => [f.consumerId, f.attempts, f.deadLettered]),
            [
              ['reactor', 1, false],
              ['projection', 1, false],
            ]
          );
          assert.deepEqual([reacted, projected], [[], []]);

          const second = await bus.drain('t1');
          assert.deepEqual(
            second.failures?.map((f) => [f.consumerId, f.attempts, f.deadLettered]),
            [
              ['reactor', 2, true],
              ['projection', 2, false],
            ]
          );
          // The reactor moved past the dead letter in the same drain; the projection still holds
          assert.deepEqual([reacted, projected], [['good'], []]);
          assert.deepEqual(
            (await store.listDeliveryFailures({ tenantId: 't1' })).map((f) => [f.consumerId, f.status, f.attempts]),
            [
              ['projection', 'retrying', 2],
              ['reactor', 'dead_lettered', 2],
            ]
          );

          projectionFixed = true;
          const third = await bus.drain('t1');
          assert.equal(third.failed, 0);
          assert.deepEqual(projected, ['bad', 'good']);
          assert.deepEqual(reacted, ['good']);
          assert.deepEqual(
            (await store.listDeliveryFailures()).map((f) => [f.consumerId, f.status]),
            [['reactor', 'dead_lettered']]
          );
        }),
    },
    {
      name: 'redeliver hands dead-lettered events to their consumer again, keeping only those that fail again',
      run: () =>
        withFixture(async ({ store, bus }) => {
          const broken = new Set(['a', 'b']);
          const handled: string[] = [];
          const nameOf = (ev: StoredEvent) => (ev.payload as { name: string }).name;
          bus.subscribe({
            consumerId: 'reactor',
            eventTypes: ['job'],
            onFailure: 'dead-letter',
            maxAttempts: 1,
            handler: (ev) => {
              if (broken.has(nameOf(ev))) throw new Error(`cannot handle ${nameOf(ev)}`);
              handled.push(nameOf(ev));
            },
          });
          await bus.start?.();
          await store.commit({
            tenantId: 't1',
            events: ['a', 'b', 'c'].map((name) => ({ type: 'job', source: 'p1', traceId: 'tr', payload: { name } })),
          });
          const first = await bus.drain('t1');
          assert.deepEqual(first.failures?.map((f) => f.deadLettered), [true, true]);
          assert.deepEqual(handled, ['c']);
          const cursor = await store.getCursor('t1', 'reactor');
          const [, b] = await store.listDeliveryFailures({ tenantId: 't1' });

          // Fixed for "a" only: it is delivered and leaves the list, "b" fails again and stays
          broken.delete('a');
          const again = await bus.redeliver('t1', 'reactor');
          assert.equal(again.delivered, 1);
          assert.deepEqual(
            again.failures?.map((f) => [f.eventSeq, f.attempts, f.deadLettered]),
            [[b!.seq, 2, true]]
          );
          assert.deepEqual(handled, ['c', 'a']);
          assert.deepEqual(
            (await store.listDeliveryFailures({ tenantId: 't1' })).map((f) => [f.seq, f.status]),
            [[b!.seq, 'dead_lettered']]
          );
          assert.equal(await store.getCursor('t1', 'reactor'), cursor);

          // Only the named seqs, and nothing to do for the others
          broken.clear();
          assert.equal((await bus.redeliver('t1', 'reactor', [b!.seq + 1000])).delivered, 0);
          assert.equal((await bus.redeliver('t1', 'reactor', [b!.seq])).delivered, 1);
          assert.deepEqual(handled, ['c', 'a', 'b']);
          assert.deepEqual(await store.listDeliveryFailures(), []);
          await assert.rejects(bus.redeliver('t1', 'nobody'), /no consumer/);
        }),
    },
    {
      name: 'drain without a tenant reaches every tenant with new events, and retries tenants left blocked',
      run: () =>
        withFixture(async ({ store, bus }) => {
          let failNext = true;
          const seen: string[] = [];
          bus.subscribe({
            consumerId: 'all',
            eventTypes: ['*'],
            handler: (ev) => {
              if (ev.tenantId === 't-a' && failNext) {
                failNext = false;
                throw new Error('transient');
              }
              seen.push(ev.tenantId);
            },
          });
          await bus.start?.();
          await store.commit({ tenantId: 't-a', events: [{ type: 'x', source: 'p', traceId: 'tr', payload: {} }] });
          await store.commit({ tenantId: 't-b', events: [{ type: 'x', source: 'p', traceId: 'tr', payload: {} }] });

          const first = await bus.drain();
          assert.equal(first.failed, 1);
          assert.deepEqual(seen, ['t-b']);
          // No new events: the tenant left blocked is retried anyway
          const second = await bus.drain();
          assert.equal(second.delivered, 1);
          assert.deepEqual(seen, ['t-b', 't-a']);
          assert.equal((await bus.drain()).delivered, 0);

          await store.commit({ tenantId: 't-b', events: [{ type: 'x', source: 'p', traceId: 'tr', payload: {} }] });
          assert.equal((await bus.drain()).delivered, 1);
        }),
    },
    {
      name: 'stops following a chain of events at the round limit and reports it',
      run: () =>
        withFixture(async ({ store, bus }) => {
          let looping = true;
          bus.subscribe({
            consumerId: 'echo',
            eventTypes: ['loop'],
            handler: async (ev) => {
              if (!looping) return;
              await store.commit({ tenantId: ev.tenantId, events: [{ type: 'loop', source: 'echo', traceId: ev.traceId, payload: {} }] });
            },
          });
          await bus.start?.();
          await store.commit({ tenantId: 't1', events: [{ type: 'loop', source: 'p1', traceId: 'tr', payload: {} }] });

          const stopped = await bus.drain('t1');
          assert.equal(stopped.roundLimitReached, true);
          assert.equal(stopped.failed, 0);
          assert.ok(stopped.delivered > 1);

          looping = false;
          const finished = await bus.drain('t1');
          assert.equal(finished.roundLimitReached, undefined);
          assert.equal(finished.delivered, 1);
        }),
    },
    {
      name: 'delivers a backlog longer than one page completely and in order',
      run: () =>
        withFixture(async ({ store, bus }) => {
          const seen: number[] = [];
          bus.subscribe({
            consumerId: 'reader',
            eventTypes: ['n'],
            handler: (ev) => {
              seen.push((ev.payload as { n: number }).n);
            },
          });
          bus.subscribe({ consumerId: 'rare', eventTypes: ['never'], handler: () => undefined });
          await bus.start?.();
          const total = 700;
          await store.commit({
            tenantId: 't1',
            events: Array.from({ length: total }, (_, n) => ({ type: 'n', source: 'p1', traceId: 'tr', payload: { n } })),
          });
          const report = await bus.drain('t1');
          assert.equal(report.delivered, total);
          assert.deepEqual(seen, Array.from({ length: total }, (_, n) => n));
          // A consumer that matched nothing still moved past everything it skipped
          const head = (await store.scanEventTenants(0)).headSeq;
          assert.equal(await store.getCursor('t1', 'rare'), head);
        }),
    },
    {
      name: 'preserves tenantId isolation and passes stored events only (no forged context, §7 #10)',
      run: () =>
        withFixture(async ({ store, bus }) => {
          const seenTenants: string[] = [];
          bus.subscribe({
            consumerId: 'auditor',
            eventTypes: ['*'],
            handler(ev) {
              assert.equal(arguments.length, 1, 'bus drivers must pass only the StoredEvent (kernel issues ctx)');
              seenTenants.push(ev.tenantId);
            },
          });

          await store.commit({
            tenantId: 't-alpha',
            events: [{ type: 'ping', source: 'p1', traceId: 'tr-a', payload: {} }],
          });
          await store.commit({
            tenantId: 't-beta',
            events: [{ type: 'ping', source: 'p1', traceId: 'tr-b', payload: {} }],
          });

          await bus.drain('t-alpha');
          assert.deepEqual(seenTenants, ['t-alpha']);

          await bus.drain('t-beta');
          assert.deepEqual(seenTenants, ['t-alpha', 't-beta']);
        }),
    },
  ];
}
