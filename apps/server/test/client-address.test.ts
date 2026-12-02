import assert from 'node:assert/strict';
import type { IncomingMessage } from 'node:http';
import { describe, it } from 'node:test';
import type { Kernel } from '@neusym/kernel';
import { createClientAddressResolver, createOperatorServer } from '../src/index.js';

function req(remoteAddress: string, forwardedFor?: string | string[]): IncomingMessage {
  return {
    socket: { remoteAddress },
    headers: forwardedFor === undefined ? {} : { 'x-forwarded-for': forwardedFor },
  } as unknown as IncomingMessage;
}

describe('@neusym/server client address behind trusted proxies', () => {
  it('without trusted proxies the peer is the client, whatever X-Forwarded-For says', () => {
    const resolve = createClientAddressResolver();
    assert.equal(resolve(req('203.0.113.9', '1.2.3.4')), '203.0.113.9');
    assert.equal(resolve(req('::ffff:198.51.100.7')), '198.51.100.7');
    assert.equal(resolve(req('')), 'unknown');
  });

  it('believes X-Forwarded-For only from a trusted peer, taking the right-most untrusted hop', () => {
    const resolve = createClientAddressResolver(['10.0.0.0/8', '::1']);
    // Through one proxy: the proxy appended the client.
    assert.equal(resolve(req('10.0.0.5', '198.51.100.7')), '198.51.100.7');
    // A client-forged prefix stays to the left of what the proxy appended.
    assert.equal(resolve(req('10.0.0.5', '1.1.1.1, 198.51.100.7')), '198.51.100.7');
    // Through two trusted proxies (an outer one at 10.1.2.3).
    assert.equal(resolve(req('::ffff:10.0.0.5', '198.51.100.7, 10.1.2.3')), '198.51.100.7');
    // Several header lines join in order.
    assert.equal(resolve(req('::1', ['192.0.2.1', '198.51.100.8'])), '198.51.100.8');
    // From an untrusted peer the header is ignored.
    assert.equal(resolve(req('203.0.113.9', '1.1.1.1')), '203.0.113.9');
    // A trusted peer without the header, or with only trusted hops, is the last trusted address.
    assert.equal(resolve(req('10.0.0.5')), '10.0.0.5');
    assert.equal(resolve(req('10.0.0.5', '10.9.9.9')), '10.9.9.9');
    // Junk is not an address: the last trusted hop stands.
    assert.equal(resolve(req('10.0.0.5', 'not-an-ip, 10.0.0.6')), '10.0.0.6');
    assert.equal(resolve(req('10.0.0.5', '2001:db8::1')), '2001:db8::1');
  });

  it('rate limits each forwarded client on its own behind a trusted proxy', async () => {
    const kernel = { getPort: () => undefined } as unknown as Kernel;
    const srv = createOperatorServer({ kernel, trustedProxies: ['127.0.0.1'], rateLimit: { maxRequests: 2 } });
    const { url } = await srv.listen(0, '127.0.0.1');
    try {
      const statusFor = async (client: string) =>
        (await fetch(`${url}/tasks`, { headers: { 'x-forwarded-for': client } })).status;
      assert.deepEqual([await statusFor('198.51.100.7'), await statusFor('198.51.100.7'), await statusFor('198.51.100.7')], [401, 401, 429]);
      assert.equal(await statusFor('198.51.100.8'), 401, 'another client behind the same proxy has its own bucket');
    } finally {
      await srv.close();
    }
  });

  it('asks a host-supplied rate limiter per bucket, and lets requests through when it cannot answer', async () => {
    const kernel = { getPort: () => undefined } as unknown as Kernel;
    const asked: string[] = [];
    let mode: 'deny' | 'throw' = 'deny';
    const reported: unknown[] = [];
    const srv = createOperatorServer({
      kernel,
      tokens: { 'op-1': { tenantId: 't1', actorId: 'a1', roles: ['operator'] } },
      rateLimiter: {
        async hit(key) {
          asked.push(key);
          if (mode === 'throw') throw new Error('redis down');
          return key.startsWith('principal:') ? { allowed: false, retryAfterMs: 2_500 } : { allowed: true };
        },
      },
      onInternalError: (err) => reported.push(err),
    });
    const { url } = await srv.listen(0, '127.0.0.1');
    try {
      const denied = await fetch(`${url}/waiting`, { headers: { authorization: 'Bearer op-1' } });
      assert.equal(denied.status, 429);
      assert.equal(denied.headers.get('retry-after'), '3');
      assert.deepEqual(asked, ['ip:127.0.0.1', 'principal:t1:a1']);
      mode = 'throw';
      const through = await fetch(`${url}/waiting`, { headers: { authorization: 'Bearer op-1' } });
      assert.notEqual(through.status, 429);
      assert.equal(reported.filter((e) => (e as Error).message === 'redis down').length, 2, 'each failed hit is reported');
    } finally {
      await srv.close();
    }
  });

  it('refuses entries that are not addresses or ranges', () => {
    for (const bad of ['10.0.0.0/33', 'proxy.internal', '10.0.0.0/x', '::1/129', '']) {
      assert.throws(() => createClientAddressResolver([bad]), /trustedProxies entry/);
    }
  });
});
