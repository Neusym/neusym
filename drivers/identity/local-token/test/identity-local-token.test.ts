import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildIdentityContractCases, createWebhookReplayRecord } from '@neusym/contract-identity';
import { FakeClock, SeqIdGenerator } from '@neusym/testkit';
import { validateConfig } from '@neusym/sdk';
import localTokenIdentityDriver, {
  createLocalTokenIdentityDriver,
  LOCAL_TOKEN_IDENTITY_MANIFEST,
  signLocalWebhookPayload,
} from '../src/index.js';

describe('@neusym/driver-identity-local-token (identity@1 contract + secrets wiring)', () => {
  for (const tc of buildIdentityContractCases(() => {
    const clock = new FakeClock(1_700_000_000_000);
    const identity = createLocalTokenIdentityDriver({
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
        // Same secret as hook-a, another tenant: only the signed source tells their deliveries apart.
        'hook-b': { secret: 'whsec-123', tenantId: 't2' },
        'hook-c': { secret: 'whsec-456', tenantId: 't3' },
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
      sameSecretWebhookSource: 'hook-b',
      webhookTenantId: 't1',
      sameSecretWebhookTenantId: 't2',
      otherSecretWebhookSource: 'hook-c',
      signWebhookWithOtherSecret: (timestampMs, eventId, rawBody, source = 'hook-a') =>
        signLocalWebhookPayload('whsec-456', timestampMs, rawBody, { source, eventId }),
      webhookReplayWindowMs: 300_000,
      nowMs: () => clock.nowMs(),
      advanceMs: (ms) => {
        clock.advance(ms);
      },
    };
  })) {
    it(`contract: ${tc.name}`, () => tc.run());
  }

  it('wires token and webhookSecret from driver env.secrets and defaults', async () => {
    const clock = new FakeClock(1_700_000_100_000);
    const identity = await localTokenIdentityDriver.create(
      {
        clock,
        ids: new SeqIdGenerator(),
        secrets: { token: 'env-tok', webhookSecret: 'env-whsec' },
        requireDriver: () => {
          throw new Error('unused');
        },
        getDriver: () => undefined,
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

  it('review #37: a signed request cannot be re-split into a new event id or timestamp text', async () => {
    const clock = new FakeClock(1_700_000_000_000);
    const identity = createLocalTokenIdentityDriver({
      tokens: {},
      webhooks: { crm: { secret: 'whsec-crm', tenantId: 't1' } },
      webhookReplayWindowMs: 300_000,
      clock,
    });
    const ts = clock.nowMs();
    // The original, signed delivery: event "evt-1" with a body that holds a ".".
    const body = 'c.X';
    const sig = signLocalWebhookPayload('whsec-crm', ts, body, { source: 'crm', eventId: 'evt-1' });
    assert.equal((await identity.verifyWebhook({ source: 'crm', timestampMs: ts, eventId: 'evt-1', rawBody: body, signature: sig })).valid, true);

    // The same signed bytes re-split: "c" moved from the body into the event id, to pass replay
    // detection as a new event. Before the fix this verified.
    const resplit = await identity.verifyWebhook({ source: 'crm', timestampMs: ts, eventId: 'evt-1.c', rawBody: 'X', signature: sig });
    assert.equal(resplit.valid, false);
    assert.equal(resplit.code, 'INVALID_WEBHOOK_EVENT_ID');

    // A timestamp in another text form for the same instant is refused, not signed as given.
    const odd = await identity.verifyWebhook({
      source: 'crm',
      timestampMs: '1.7e12',
      eventId: 'evt-2',
      rawBody: body,
      signature: signLocalWebhookPayload('whsec-crm', '1.7e12', body, { source: 'crm', eventId: 'evt-2' }),
    });
    assert.equal(odd.valid, false);

    // Signing helpers refuse to produce an ambiguous signature.
    assert.throws(() => signLocalWebhookPayload('k', ts, body, { source: 'crm', eventId: 'a.b' }), /must not contain/);
  });

  it('refuses a bearer token longer than 16 384 characters before comparing it', async () => {
    const long = 'x'.repeat(16_385);
    const identity = createLocalTokenIdentityDriver({ tokens: { [long]: { tenantId: 't1', actorId: 'a', roles: [] } } });
    assert.deepEqual(await identity.verifyBearer(long), { authenticated: false, code: 'UNAUTHORIZED', reason: 'Bearer token is too long.' });
    const atBound = 'y'.repeat(16_384);
    const bounded = createLocalTokenIdentityDriver({ tokens: { [atBound]: { tenantId: 't1', actorId: 'a', roles: [] } } });
    assert.equal((await bounded.verifyBearer(atBound)).authenticated, true);
  });

  it('remembers admitted webhook event ids in the record the host injects, shared by every process', async () => {
    const clock = new FakeClock(1_700_000_000_000);
    const shared = createWebhookReplayRecord({ windowMs: 300_000, maxEntriesPerSource: 100 });
    const replica = () =>
      localTokenIdentityDriver.create(
        {
          clock,
          ids: new SeqIdGenerator(),
          secrets: { webhookSecret: 'whsec-shared' },
          requireDriver: () => {
            throw new Error('unused');
          },
          getDriver: () => undefined,
          runtime: { webhookReplayRecord: shared },
        },
        {}
      );
    const [a, b] = await Promise.all([replica(), replica()]);
    const ts = clock.nowMs();
    const delivery = {
      source: 'default',
      timestampMs: ts,
      eventId: 'evt-1',
      rawBody: '{}',
      signature: signLocalWebhookPayload('whsec-shared', ts, '{}', { source: 'default', eventId: 'evt-1' }),
    };
    assert.equal((await a.verifyWebhook(delivery)).valid, true);
    const again = await b.verifyWebhook(delivery);
    assert.equal(again.valid, false);
    assert.equal(again.valid ? undefined : again.code, 'WEBHOOK_REPLAY');
  });

  it('takes rotated secrets: the new token and webhook secret verify, the replaced ones only for secretGraceSeconds, a bad update changes nothing', async () => {
    const clock = new FakeClock(1_700_000_000_000);
    const create = (secrets: Record<string, string>, config: Record<string, unknown>, runtime?: Record<string, unknown>) =>
      localTokenIdentityDriver.create(
        {
          clock,
          ids: new SeqIdGenerator(),
          secrets,
          requireDriver: () => {
            throw new Error('unused');
          },
          getDriver: () => undefined,
          ...(runtime ? { runtime } : {}),
        },
        config
      );
    const identity = await create({ token: 'tok-old', webhookSecret: 'whsec-old' }, { secretGraceSeconds: 60 });
    let n = 0;
    const delivery = async (secret: string, target = identity) => {
      const ts = clock.nowMs();
      const eventId = `evt-${++n}`;
      const result = await target.verifyWebhook({
        source: 'default',
        timestampMs: ts,
        eventId,
        rawBody: '{}',
        signature: signLocalWebhookPayload(secret, ts, '{}', { source: 'default', eventId }),
      });
      return result.valid;
    };
    const signsIn = async (token: string, target = identity) => (await target.verifyBearer(token)).authenticated;

    // Refused as a whole: a missing or empty value, or a token another principal uses.
    const bad: Record<string, string>[] = [{ token: 'tok-new' }, { webhookSecret: 'whsec-new' }, { token: '', webhookSecret: 'whsec-new' }];
    for (const secrets of bad) assert.throws(() => identity.updateSecrets(secrets), { code: 'IDENTITY_CONFIG_INVALID' });
    assert.equal(await signsIn('tok-new'), false);
    assert.equal(await delivery('whsec-new'), false);
    assert.equal(await signsIn('tok-old'), true);

    identity.updateSecrets({ token: 'tok-new', webhookSecret: 'whsec-new' });
    assert.equal(await signsIn('tok-new'), true);
    assert.equal(await delivery('whsec-new'), true);
    // Within the grace period the replaced values still work ...
    clock.advance(59_000);
    assert.equal(await signsIn('tok-old'), true);
    assert.equal(await delivery('whsec-old'), true);
    // ... and after it, no longer.
    clock.advance(2_000);
    assert.equal(await signsIn('tok-old'), false);
    assert.equal(await delivery('whsec-old'), false);
    assert.equal(await signsIn('tok-new'), true);

    // With no grace the replaced value is refused at once (a rotation after a leak).
    const strict = await create({ token: 'tok-old', webhookSecret: 'whsec-old' }, { secretGraceSeconds: 0 });
    strict.updateSecrets({ token: 'tok-new', webhookSecret: 'whsec-new' });
    assert.equal(await signsIn('tok-old', strict), false);
    assert.equal(await delivery('whsec-old', strict), false);
    assert.equal(await signsIn('tok-new', strict), true);

    // Tokens the host injected are not the secret's: an update without a token leaves them alone.
    const injected = await create({}, {}, { tokens: { 'tok-host': { tenantId: 't1', actorId: 'host', roles: [] } } });
    injected.updateSecrets({});
    assert.equal(await signsIn('tok-host', injected), true);
    const clash = await create({ token: 'tok-old' }, {}, { tokens: { 'tok-host': { tenantId: 't1', actorId: 'host', roles: [] } } });
    assert.throws(() => clash.updateSecrets({ token: 'tok-host' }), { code: 'IDENTITY_CONFIG_INVALID' });

    assert.equal(validateConfig(LOCAL_TOKEN_IDENTITY_MANIFEST.configSchema, { secretGraceSeconds: 86_401 }, 'cfg').ok, false);
    assert.throws(() => createLocalTokenIdentityDriver({ secretGraceSeconds: -1 }), { code: 'IDENTITY_CONFIG_INVALID' });
  });
});
