import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { IntakePort, TrustedProducerOptions } from '@neusym/contract-intake';
import inprocBusDriver from '@neusym/driver-bus-inproc';
import memoryStoreDriver from '@neusym/driver-store-memory';
import intakeKit from '@neusym/kit-intake';
import tasksKit from '@neusym/kit-tasks';
import type { DriverDefinition } from '@neusym/sdk';
import { createBaseplateHarness, SeqIdGenerator } from '@neusym/testkit';
import { admitOrCreateTask, createTrustedProducerTokens, TaskAdmissionRejectedError } from '../src/index.js';

interface Registered {
  readonly producerId: string;
  readonly token: string;
  readonly options?: TrustedProducerOptions;
}

/** An intake whose registration is asynchronous (as a persisted one is); `failNext` makes the next one fail. */
function fakeIntake() {
  const registered: Registered[] = [];
  let failNext = false;
  const pending: (() => void)[] = [];
  const intake = {
    registerTrustedProducer: (producerId: string, token: string, options?: TrustedProducerOptions) =>
      new Promise<void>((resolve, reject) => {
        if (failNext) {
          failNext = false;
          reject(new Error('store unavailable'));
          return;
        }
        pending.push(() => {
          registered.push({ producerId, token, ...(options ? { options } : {}) });
          resolve();
        });
      }),
  } as unknown as IntakePort;
  return {
    intake,
    registered,
    failOnce: () => {
      failNext = true;
    },
    /** Lets the registrations in flight land. */
    land: () => {
      for (const done of pending.splice(0)) done();
    },
  };
}

const counter = () => {
  let n = 0;
  return () => `tok-${++n}`;
};

describe('@neusym/operator createTrustedProducerTokens', () => {
  it('registers one token per source once per intake, waits for it, and coalesces requests that ask at once', async () => {
    const tokens = createTrustedProducerTokens({ newToken: counter() });
    const api = tokens.producer('api:t1:u1', { tenantIds: ['t1'] });
    const first = fakeIntake();
    let settled = 0;
    const asks = [api.token(first.intake), api.token(first.intake)].map((p) => p.then((t) => (settled++, t)));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(settled, 0, 'no token is handed out before its registration landed');
    first.land();
    assert.deepEqual(await Promise.all(asks), ['tok-1', 'tok-1']);
    assert.deepEqual(first.registered, [{ producerId: 'api:t1:u1', token: 'tok-1', options: { tenantIds: ['t1'] } }]);
    assert.equal(await api.token(first.intake), 'tok-1');
    assert.equal(first.registered.length, 1, 'registered once on this intake');

    // A reload's new intake holds nothing: the same token is registered there too.
    const second = fakeIntake();
    const onSecond = tokens.producer('api:t1:u1', { tenantIds: ['t1'] }).token(second.intake);
    await new Promise((resolve) => setImmediate(resolve));
    second.land();
    assert.equal(await onSecond, 'tok-1');
    assert.deepEqual(second.registered.map((r) => r.token), ['tok-1']);
  });

  it('tries a failed registration again on the next use, and gives an evicted source a new token', async () => {
    const tokens = createTrustedProducerTokens({ newToken: counter(), maxSources: 1 });
    const fake = fakeIntake();
    fake.failOnce();
    await assert.rejects(tokens.producer('cli').token(fake.intake), /store unavailable/);
    const retry = tokens.producer('cli').token(fake.intake);
    await new Promise((resolve) => setImmediate(resolve));
    fake.land();
    assert.equal(await retry, 'tok-1');

    // `other` pushes `cli` out; `cli`'s next use has a new token, registered again.
    const other = tokens.producer('other').token(fake.intake);
    await new Promise((resolve) => setImmediate(resolve));
    fake.land();
    assert.equal(await other, 'tok-2');
    const back = tokens.producer('cli').token(fake.intake);
    await new Promise((resolve) => setImmediate(resolve));
    fake.land();
    assert.equal(await back, 'tok-3');
    assert.deepEqual(
      fake.registered.map((r) => `${r.producerId}:${r.token}`),
      ['cli:tok-1', 'other:tok-2', 'cli:tok-3']
    );
    assert.throws(() => tokens.producer(''), /non-empty/);
  });

  it('admits through a real intake in the tenants its token is bound to, and only there', async () => {
    const h = await createBaseplateHarness({
      level: 'review',
      driverDefinitions: new Map<string, DriverDefinition>([
        ['store', memoryStoreDriver],
        ['bus', inprocBusDriver],
      ]),
      kits: [tasksKit, intakeKit],
      levelRules: [],
    });
    try {
      const tokens = createTrustedProducerTokens({ newToken: counter() });
      const ids = new SeqIdGenerator();
      const producer = tokens.producer('api:t1:u1', { tenantIds: ['t1'] });
      const inT1 = h.kernel.createContext({ tenantId: 't1', actorId: 'u1' });
      const admitted = await admitOrCreateTask(h.kernel, inT1, { prompt: 'Hello.' }, { producer, ids });
      assert.equal(admitted.via, 'intake');
      const inT2 = h.kernel.createContext({ tenantId: 't2', actorId: 'u1' });
      await assert.rejects(
        admitOrCreateTask(h.kernel, inT2, { prompt: 'Hello.' }, { producer, ids }),
        (err) => err instanceof TaskAdmissionRejectedError && err.code === 'UNKNOWN_PRODUCER'
      );
    } finally {
      await h.stop();
    }
  });
});
