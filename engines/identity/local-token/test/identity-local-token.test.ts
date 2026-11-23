import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildIdentityContractCases } from '@nsym/contract-identity';
import { FakeClock, SeqIdGenerator } from '@nsym/testkit';
import localTokenIdentityEngine, {
  createLocalTokenIdentityEngine,
  signLocalWebhookPayload,
} from '../src/index.js';

describe('@nsym/engine-identity-local-token (identity@1 contract + secrets wiring)', () => {
  for (const tc of buildIdentityContractCases(() => {
    const clock = new FakeClock(1_700_000_000_000);
    const identity = createLocalTokenIdentityEngine({
      tokens: {
        'tok-operator-1': {
          tenantId: 't1',
          actorId: 'operator-1',
          roles: ['operator', 'approver'],
        },
      },
      webhooks: {
        'hook-a': {
          secret: 'whsec-123',
          tenantId: 't1',
          actorId: 'webhook-actor',
        },
      },
      webhookReplayWindowMs: 300_000,
      clock,
    });
    return {
      identity,
      validToken: 'tok-operator-1',
      expectedPrincipal: {
        tenantId: 't1',
        actorId: 'operator-1',
        roles: ['operator', 'approver'],
      },
      webhookSource: 'hook-a',
      signWebhook: (timestampMs, eventId, rawBody, source = 'hook-a') =>
        signLocalWebhookPayload('whsec-123', timestampMs, rawBody, { source, eventId }),
      nowMs: () => clock.nowMs(),
      advanceMs: (ms) => {
        clock.advance(ms);
      },
    };
  })) {
    it(`contract: ${tc.name}`, () => tc.run());
  }

  it('wires token and webhookSecret from engine env.secrets and defaults', async () => {
    const clock = new FakeClock(1_700_000_100_000);
    const identity = await localTokenIdentityEngine.create(
      {
        clock,
        ids: new SeqIdGenerator(),
        secrets: { token: 'env-tok', webhookSecret: 'env-whsec' },
        requireEngine: () => {
          throw new Error('unused');
        },
        getEngine: () => undefined,
      },
      {
        defaultTenantId: 't-env',
        defaultActorId: 'svc-user',
        defaultRoles: ['operator'],
        defaultWebhookSource: 'alerts',
        webhookReplayWindowMs: 60_000,
      }
    );

    const auth = await identity.verifyBearer('env-tok');
    assert.equal(auth.authenticated, true);
    assert.deepEqual(auth.principal, {
      tenantId: 't-env',
      actorId: 'svc-user',
      roles: ['operator'],
    });

    const sig = signLocalWebhookPayload('env-whsec', clock.nowMs(), '{"ok":true}', {
      source: 'alerts',
      eventId: 'ev-env-1',
    });
    const wh = await identity.verifyWebhook({
      source: 'alerts',
      timestampMs: clock.nowMs(),
      eventId: 'ev-env-1',
      rawBody: '{"ok":true}',
      signature: sig,
    });
    assert.equal(wh.valid, true);
    assert.equal(wh.tenantId, 't-env');
    assert.equal(wh.actorId, 'svc-user');
  });
});
