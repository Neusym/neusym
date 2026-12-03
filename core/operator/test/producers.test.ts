import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { INTAKE_PORT, type IntakePort } from '@neusym/contract-intake';
import inprocBusDriver from '@neusym/driver-bus-inproc';
import memoryStoreDriver from '@neusym/driver-store-memory';
import intakeKit from '@neusym/kit-intake';
import tasksKit from '@neusym/kit-tasks';
import type { DriverDefinition, RuntimeContext } from '@neusym/sdk';
import { createBaseplateHarness, SeqIdGenerator } from '@neusym/testkit';
import { admitOrCreateTask, createTrustedProducerTokens, TaskAdmissionRejectedError } from '../src/index.js';

interface Registered {
  readonly tenantId: string;
  readonly producerId: string;
  readonly token: string;
  readonly replace?: boolean;
}

/** An intake whose registration lands only when the test says so; `failOnce` makes the next one fail. */
function fakeIntake() {
  const registered: Registered[] = [];
  let failNext = false;
  const pending: (() => void)[] = [];
  const intake = {
    registerTrustedProducer: (ctx: RuntimeContext, producerId: string, token: string, options?: { replace?: boolean }) =>
      new Promise<void>((resolve, reject) => {
        if (failNext) {
          failNext = false;
          reject(new Error('store unavailable'));
          return;
        }
        pending.push(() => {
          registered.push({ tenantId: ctx.tenantId, producerId, token, ...(options?.replace !== undefined ? { replace: options.replace } : {}) });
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
    /** Lets the registrations in flight land, after a turn for them to start. */
    land: async () => {
      await new Promise((resolve) => setImmediate(resolve));
      for (const done of pending.splice(0)) done();
    },
  };
}

const counter = () => {
  let n = 0;
  return () => `tok-${++n}`;
};
const ctxOf = (tenantId: string) => ({ tenantId }) as RuntimeContext;

describe('@neusym/operator createTrustedProducerTokens', () => {
  it('registers a token per tenant once per intake, adding it to the live ones, and hands it out only once it landed', async () => {
    const tokens = createTrustedProducerTokens({ newToken: counter() });
    const cli = tokens.producer('cli');
    const first = fakeIntake();
    let settled = 0;
    const asks = [cli.token(first.intake, ctxOf('t1')), cli.token(first.intake, ctxOf('t1'))].map((p) =>
      p.then((t) => (settled++, t))
    );
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(settled, 0, 'no token is handed out before its registration landed');
    await first.land();
    assert.deepEqual(await Promise.all(asks), ['tok-1', 'tok-1']);
    assert.equal(await cli.token(first.intake, ctxOf('t1')), 'tok-1');

    // Another tenant: a token of its own, registered there.
    const inT2 = cli.token(first.intake, ctxOf('t2'));
    await first.land();
    assert.equal(await inT2, 'tok-2');
    assert.deepEqual(first.registered, [
      { tenantId: 't1', producerId: 'cli', token: 'tok-1' },
      { tenantId: 't2', producerId: 'cli', token: 'tok-2' },
    ], 'once per tenant, never replacing the tokens other processes registered');

    // A reload's new intake: this process registers its tokens there again.
    const second = fakeIntake();
    const onSecond = tokens.producer('cli').token(second.intake, ctxOf('t1'));
    await second.land();
    assert.equal(await onSecond, 'tok-1');
    assert.deepEqual(second.registered.map((r) => `${r.tenantId}:${r.token}`), ['t1:tok-1']);
  });

  it('tries a failed registration again, registers again after forget, and gives an evicted pair a new token', async () => {
    const tokens = createTrustedProducerTokens({ newToken: counter(), maxRegistrations: 1 });
    const fake = fakeIntake();
    fake.failOnce();
    await assert.rejects(tokens.producer('cli').token(fake.intake, ctxOf('t1')), /store unavailable/);
    const retry = tokens.producer('cli').token(fake.intake, ctxOf('t1'));
    await fake.land();
    assert.equal(await retry, 'tok-1');

    // Intake said it no longer knows the token: the same token is registered again.
    tokens.producer('cli').forget(fake.intake, ctxOf('t1'));
    const again = tokens.producer('cli').token(fake.intake, ctxOf('t1'));
    await fake.land();
    assert.equal(await again, 'tok-1');

    // `other` pushes `cli` out; `cli`'s next use has a new token, registered again.
    const other = tokens.producer('other').token(fake.intake, ctxOf('t1'));
    await fake.land();
    assert.equal(await other, 'tok-2');
    const back = tokens.producer('cli').token(fake.intake, ctxOf('t1'));
    await fake.land();
    assert.equal(await back, 'tok-3');
    assert.deepEqual(
      fake.registered.map((r) => `${r.producerId}:${r.token}`),
      ['cli:tok-1', 'cli:tok-1', 'other:tok-2', 'cli:tok-3']
    );
    assert.throws(() => tokens.producer(''), /non-empty/);
  });

  it('admits through a real intake in each tenant it registered in, two processes with their own tokens side by side', async () => {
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
      const ids = new SeqIdGenerator();
      // Two hosts (replicas) sharing the store, each with its own token for one source.
      const replicaA = createTrustedProducerTokens({ newToken: () => 'tok-a' }).producer('api:t1:u1');
      const replicaB = createTrustedProducerTokens({ newToken: () => 'tok-b' }).producer('api:t1:u1');
      const inT1 = h.kernel.createContext({ tenantId: 't1', actorId: 'u1' });
      for (const producer of [replicaA, replicaB, replicaA]) {
        const admitted = await admitOrCreateTask(h.kernel, inT1, { prompt: 'Hello.' }, { producer, ids });
        assert.equal(admitted.via, 'intake');
      }

      // A token proves its producer in the tenant it was registered in, and nowhere else.
      const intake = h.kernel.requirePort<IntakePort>(INTAKE_PORT);
      const inT2 = h.kernel.createContext({ tenantId: 't2', actorId: 'u1' });
      const foreign = await intake.admit(inT2, {
        source: 'api:t1:u1',
        producerToken: 'tok-a',
        eventId: 'e-foreign',
        declaredTenantId: 't2',
        prompt: 'Hello.',
      });
      assert.equal(foreign.code, 'UNKNOWN_PRODUCER');
      const there = await admitOrCreateTask(h.kernel, inT2, { prompt: 'Hello.' }, { producer: replicaA, ids });
      assert.equal(there.task.tenantId, 't2');

      const stranger = { source: 'api:t1:u1', token: () => 'tok-guessed' };
      await assert.rejects(
        admitOrCreateTask(h.kernel, inT1, { prompt: 'Hello.' }, { producer: stranger, ids }),
        (err) => err instanceof TaskAdmissionRejectedError && err.code === 'SPOOFED_PRODUCER'
      );
    } finally {
      await h.stop();
    }
  });
});
