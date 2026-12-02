import assert from 'node:assert/strict';
import type { PortContract } from '@neusym/sdk';
import contractJson from '../contract.json' with { type: 'json' };

export const IDENTITY_PORT = 'identity@1' as const;

export const IDENTITY_CONTRACT: PortContract = {
  port: IDENTITY_PORT,
  kind: 'driver',
  capabilities: contractJson.capabilities,
  members: contractJson.members,
  readMembers: contractJson.readMembers,
  tenantBinding: contractJson.tenantBinding as PortContract['tenantBinding'],
  description: contractJson.description,
};

export interface IdentityPrincipal {
  readonly tenantId: string;
  readonly actorId: string;
  readonly roles: readonly string[];
  readonly scopes?: readonly string[];
  /** Optional fine-grained permission grants (e.g. `["approvals:read", "approvals:decide"]`). */
  readonly permissions?: readonly string[];
}

export type BearerAuthResult =
  | { readonly authenticated: true; readonly principal: IdentityPrincipal }
  | { readonly authenticated: false; readonly code: string; readonly reason: string };

export interface WebhookVerifyInput {
  readonly source: string;
  readonly timestampMs: number | string;
  readonly eventId: string;
  readonly rawBody: string;
  readonly signature: string;
}

export type WebhookVerifyResult =
  | { readonly valid: true; readonly tenantId: string; readonly actorId?: string; readonly eventId: string }
  | { readonly valid: false; readonly code: string; readonly reason: string };

export interface IdentityDriver {
  verifyBearer(token: string): Promise<BearerAuthResult>;
  /**
   * Verifies a signed delivery and, when it is genuine and new, records its event id so a repeat is
   * refused (`WEBHOOK_REPLAY`). It writes that record, so it is not a read member.
   */
  verifyWebhook(input: WebhookVerifyInput): Promise<WebhookVerifyResult>;
}

/** Refusal when a source's replay record is full of deliveries still inside the window: retry later. */
export const CODE_WEBHOOK_REPLAY_RECORD_FULL = 'WEBHOOK_REPLAY_RECORD_FULL' as const;

export type WebhookReplayDecision = 'admitted' | 'replay' | 'full';

/** Remembers which webhook event ids were admitted, for as long as a repeat could still be fresh. */
export interface WebhookReplayRecord {
  /**
   * Admits `eventId` of `source` delivered with `timestampMs` at `nowMs` (a delivery already checked
   * to be inside the window), or says why not. Deterministic: the caller passes the clock. A record
   * shared between processes (several replicas behind one load balancer) answers asynchronously;
   * callers always await the decision.
   */
  admit(source: string, eventId: string, timestampMs: number, nowMs: number): WebhookReplayDecision | Promise<WebhookReplayDecision>;
}

/**
 * The replay record identity drivers share (contract review #7). A delivery is fresh while its
 * timestamp is within `windowMs` of now, so its event id is kept until `timestampMs + windowMs`, not
 * `receivedAt + windowMs`: a delivery dated ahead of the receiver stays refused for as long as it
 * stays fresh. Each source holds at most `maxEntriesPerSource` live ids; when a source's record is
 * full of ids that could still be replayed, a new delivery is refused (`full`) instead of evicting
 * one, so neither a busy source nor a flood can reopen a replay, and one source cannot crowd out
 * another.
 */
export function createWebhookReplayRecord(options: { windowMs: number; maxEntriesPerSource?: number }): WebhookReplayRecord {
  const windowMs = options.windowMs;
  const cap = options.maxEntriesPerSource ?? 10_000;
  const bySource = new Map<string, Map<string, number>>();
  return {
    admit(source, eventId, timestampMs, nowMs) {
      let seen = bySource.get(source);
      if (seen === undefined) {
        seen = new Map<string, number>();
        bySource.set(source, seen);
      }
      for (const [id, expiresAtMs] of seen) if (expiresAtMs < nowMs) seen.delete(id);
      if (seen.has(eventId)) return 'replay';
      if (seen.size >= cap) return 'full';
      seen.set(eventId, Math.max(nowMs, timestampMs) + windowMs);
      return 'admitted';
    },
  };
}

export interface IdentityContractFixture {
  identity: IdentityDriver;
  validToken: string;
  expectedPrincipal: IdentityPrincipal;
  webhookSource: string;
  /** Signs a delivery under `webhookSource`'s secret, binding `source` (default `webhookSource`). */
  signWebhook: (timestampMs: number, eventId: string, rawBody: string, source?: string) => string;
  /**
   * Another known source, for another tenant, registered with the same secret as `webhookSource`:
   * only the source bound into the signed text tells a delivery for one from a delivery for the other.
   */
  sameSecretWebhookSource: string;
  /** Another known source, registered with a secret of its own. */
  otherSecretWebhookSource: string;
  /** Signs like `signWebhook`, but under `otherSecretWebhookSource`'s secret. */
  signWebhookWithOtherSecret: (timestampMs: number, eventId: string, rawBody: string, source?: string) => string;
  /** The tenant a verified delivery from `webhookSource` belongs to. */
  webhookTenantId: string;
  /** The tenant a verified delivery from `sameSecretWebhookSource` belongs to (not `webhookTenantId`). */
  sameSecretWebhookTenantId: string;
  /** A delivery whose timestamp is further than this from now, earlier or later, is refused. */
  webhookReplayWindowMs: number;
  nowMs: () => number;
  advanceMs: (ms: number) => void;
  cleanup?: () => Promise<void> | void;
}

export type IdentityContractFixtureBuilder = () =>
  | Promise<IdentityContractFixture>
  | IdentityContractFixture;

export interface IdentityContractCase {
  name: string;
  run(): Promise<void>;
}

export function buildIdentityContractCases(
  createFixture: IdentityContractFixtureBuilder
): readonly IdentityContractCase[] {
  const withFixture = async (body: (f: IdentityContractFixture) => Promise<void>): Promise<void> => {
    const fixture = await createFixture();
    try {
      await body(fixture);
    } finally {
      await fixture.cleanup?.();
    }
  };

  return [
    {
      name: 'verifies valid Bearer tokens into principals and rejects empty or wrong tokens',
      run: () =>
        withFixture(async ({ identity, validToken, expectedPrincipal }) => {
          const ok = await identity.verifyBearer(validToken);
          assert.equal(ok.authenticated, true);
          assert.deepEqual(ok.principal, expectedPrincipal);

          const empty = await identity.verifyBearer('');
          assert.equal(empty.authenticated, false);
          assert.equal(empty.code, 'UNAUTHORIZED');

          const wrong = await identity.verifyBearer(`${validToken}-invalid`);
          assert.equal(wrong.authenticated, false);
          assert.equal(wrong.code, 'UNAUTHORIZED');
        }),
    },
    {
      name: 'verifies HMAC webhook signatures and rejects unknown source, bad signature, stale timestamp, and replay',
      run: () =>
        withFixture(async ({ identity, webhookSource, webhookTenantId, signWebhook, nowMs, advanceMs }) => {
          const ts = nowMs();
          const body = JSON.stringify({ event: 'sync', id: '1' });
          const sig = signWebhook(ts, 'ev-1', body, webhookSource);

          const valid = await identity.verifyWebhook({
            source: webhookSource,
            timestampMs: ts,
            eventId: 'ev-1',
            rawBody: body,
            signature: sig,
          });
          assert.equal(valid.valid, true);
          assert.equal(valid.eventId, 'ev-1');
          // contract review #7: a verified delivery belongs to its source's tenant.
          assert.equal(valid.valid && valid.tenantId, webhookTenantId);

          // Replayed eventId is refused
          const replay = await identity.verifyWebhook({
            source: webhookSource,
            timestampMs: ts,
            eventId: 'ev-1',
            rawBody: body,
            signature: sig,
          });
          assert.equal(replay.valid, false);
          assert.equal(replay.code, 'WEBHOOK_REPLAY');

          // Bad signature is refused
          const badSig = await identity.verifyWebhook({
            source: webhookSource,
            timestampMs: ts,
            eventId: 'ev-2',
            rawBody: body,
            signature: 'sha256=0000000000000000000000000000000000000000000000000000000000000000',
          });
          assert.equal(badSig.valid, false);
          assert.equal(badSig.code, 'INVALID_SIGNATURE');

          // Unknown source is refused
          const unknownSource = await identity.verifyWebhook({
            source: 'unknown-source',
            timestampMs: ts,
            eventId: 'ev-3',
            rawBody: body,
            signature: sig,
          });
          assert.equal(unknownSource.valid, false);
          assert.equal(unknownSource.code, 'UNKNOWN_WEBHOOK_SOURCE');

          // Timestamp beyond replay window is refused (after advancing clock)
          advanceMs(1_000_000);
          const staleSig = signWebhook(ts, 'ev-4', body, webhookSource);
          const stale = await identity.verifyWebhook({
            source: webhookSource,
            timestampMs: ts,
            eventId: 'ev-4',
            rawBody: body,
            signature: staleSig,
          });
          assert.equal(stale.valid, false);
          assert.equal(stale.code, 'WEBHOOK_TIMESTAMP_OUT_OF_WINDOW');
        }),
    },
    {
      name: 'review #15: refuses every token one character away from a valid one, and a missing one',
      run: () =>
        withFixture(async ({ identity, validToken, expectedPrincipal }) => {
          // The valid token verifies, so each refusal below is down to the one character changed.
          const ok = await identity.verifyBearer(validToken);
          assert.equal(ok.authenticated, true);
          assert.deepEqual(ok.principal, expectedPrincipal);

          const refused = async (token: string, what: string): Promise<void> => {
            const result = await identity.verifyBearer(token);
            assert.equal(result.authenticated, false, `${what}: ${JSON.stringify(token)} verified`);
            assert.equal(result.code, 'UNAUTHORIZED', what);
          };

          // A provider that compares only the length, a prefix, a suffix, some of the positions, or
          // ignores case, accepts one of these.
          for (let i = 0; i < validToken.length; i++) {
            const ch = validToken.charAt(i);
            const at = (c: string): string => validToken.slice(0, i) + c + validToken.slice(i + 1);
            await refused(at(ch === 'x' ? 'y' : 'x'), `character ${i} replaced`);
            const otherCase = ch === ch.toUpperCase() ? ch.toLowerCase() : ch.toUpperCase();
            if (otherCase !== ch) await refused(at(otherCase), `character ${i} in the other case`);
          }
          await refused(validToken.slice(0, -1), 'last character dropped');
          await refused(validToken.slice(1), 'first character dropped');
          await refused(`${validToken}x`, 'one character appended');
          await refused(`x${validToken}`, 'one character prepended');

          // A request without a token reaches the provider as '' or as no value at all. Both are a
          // refusal, not a thrown error: an error there turns a missing header into a server error.
          await refused('', 'empty');
          await refused(undefined as unknown as string, 'undefined');
          await refused(null as unknown as string, 'null');
        }),
    },
    {
      name: 'review #15: refuses a webhook when its body, event id, timestamp, source, or any part of its signature changes',
      run: () =>
        withFixture(async ({ identity, webhookSource, sameSecretWebhookSource, sameSecretWebhookTenantId, webhookTenantId, signWebhook, nowMs }) => {
          const ts = nowMs();
          const body = JSON.stringify({ event: 'sync', id: '1' });
          let n = 0;
          // Each check presents a copy of a genuine delivery with one thing changed and the signature
          // kept, then the genuine delivery. That one must still verify: the refusal came from the
          // change, not from a used-up event id, and a forgery cannot burn the id of a real delivery.
          const changedThenGenuine = async (
            change: (genuine: WebhookVerifyInput) => WebhookVerifyInput,
            what: string
          ): Promise<void> => {
            const eventId = `ev-bind-${++n}`;
            const genuine: WebhookVerifyInput = {
              source: webhookSource,
              timestampMs: ts,
              eventId,
              rawBody: body,
              signature: signWebhook(ts, eventId, body, webhookSource),
            };
            const changed = await identity.verifyWebhook(change(genuine));
            assert.equal(changed.valid, false, `${what}: verified under the original signature`);
            assert.equal(changed.code, 'INVALID_SIGNATURE', what);
            assert.equal((await identity.verifyWebhook(genuine)).valid, true, `${what}: the genuine delivery was refused`);
          };

          await changedThenGenuine((d) => ({ ...d, rawBody: JSON.stringify({ event: 'sync', id: '2' }) }), 'body changed');
          await changedThenGenuine((d) => ({ ...d, rawBody: `${d.rawBody} ` }), 'one byte appended to the body');
          await changedThenGenuine((d) => ({ ...d, eventId: `${d.eventId}x` }), 'event id changed');
          // Moved by 1 ms, so still inside any window: only the signature can refuse it.
          await changedThenGenuine((d) => ({ ...d, timestampMs: ts - 1 }), 'timestamp changed');
          await changedThenGenuine((d) => ({ ...d, source: sameSecretWebhookSource }), 'source changed');

          // That source is known and shares the secret: its own deliveries verify, so the refusal above
          // is down to the source bound into the signature (unbound, a delivery for one source would
          // verify as the other's, for the other tenant).
          const sameSecret = await identity.verifyWebhook({
            source: sameSecretWebhookSource,
            timestampMs: ts,
            eventId: 'ev-same-secret',
            rawBody: body,
            signature: signWebhook(ts, 'ev-same-secret', body, sameSecretWebhookSource),
          });
          assert.equal(sameSecret.valid, true);
          // contract review #7: and it is admitted for its own source's tenant, not the other's.
          assert.notEqual(sameSecretWebhookTenantId, webhookTenantId);
          assert.equal(sameSecret.valid && sameSecret.tenantId, sameSecretWebhookTenantId);

          // The signature must match whole: a provider that compares only part of it (a prefix, the
          // length) accepts one of these.
          const signature = signWebhook(ts, 'ev-sig', body, webhookSource);
          const sigChanges: [string, string][] = [];
          for (let i = 0; i < signature.length; i++) {
            const c = signature.charAt(i) === '0' ? '1' : '0';
            sigChanges.push([signature.slice(0, i) + c + signature.slice(i + 1), `signature character ${i} replaced`]);
          }
          sigChanges.push([signature.slice(0, -1), 'signature truncated by one']);
          sigChanges.push([signature.slice(0, Math.floor(signature.length / 2)), 'signature truncated by half']);
          sigChanges.push([`${signature}0`, 'one character appended to the signature']);
          sigChanges.push(['', 'empty signature']);
          for (const [changed, what] of sigChanges) {
            const result = await identity.verifyWebhook({ source: webhookSource, timestampMs: ts, eventId: 'ev-sig', rawBody: body, signature: changed });
            assert.equal(result.valid, false, `${what}: verified`);
            assert.equal(result.code, 'INVALID_SIGNATURE', what);
          }
          assert.equal(
            (await identity.verifyWebhook({ source: webhookSource, timestampMs: ts, eventId: 'ev-sig', rawBody: body, signature })).valid,
            true
          );
        }),
    },
    {
      name: "review #15: refuses a webhook signed with another source's secret, either way",
      run: () =>
        withFixture(async ({ identity, webhookSource, otherSecretWebhookSource, signWebhook, signWebhookWithOtherSecret, nowMs }) => {
          const ts = nowMs();
          const body = JSON.stringify({ event: 'sync', id: '1' });
          const deliver = (source: string, eventId: string, signature: string) =>
            identity.verifyWebhook({ source, timestampMs: ts, eventId, rawBody: body, signature });

          // The other secret makes well-formed signatures: the source it belongs to accepts them.
          const own = await deliver(otherSecretWebhookSource, 'ev-key-1', signWebhookWithOtherSecret(ts, 'ev-key-1', body, otherSecretWebhookSource));
          assert.equal(own.valid, true);

          // Under the other source's secret, a delivery for webhookSource is refused (a provider that
          // tries every secret it knows accepts it) ...
          const foreignKey = await deliver(webhookSource, 'ev-key-2', signWebhookWithOtherSecret(ts, 'ev-key-2', body, webhookSource));
          assert.equal(foreignKey.valid, false);
          assert.equal(foreignKey.code, 'INVALID_SIGNATURE');
          // ... and so is the reverse (a provider that checks every source under one secret accepts it).
          const reverse = await deliver(otherSecretWebhookSource, 'ev-key-3', signWebhook(ts, 'ev-key-3', body, otherSecretWebhookSource));
          assert.equal(reverse.valid, false);
          assert.equal(reverse.code, 'INVALID_SIGNATURE');

          // Signed under its own secret, the refused delivery verifies.
          assert.equal((await deliver(webhookSource, 'ev-key-2', signWebhook(ts, 'ev-key-2', body, webhookSource))).valid, true);
        }),
    },
    {
      name: 'review #15: refuses a webhook whose timestamp is outside the window, earlier or later',
      run: () =>
        withFixture(async ({ identity, webhookSource, signWebhook, nowMs, webhookReplayWindowMs }) => {
          const now = nowMs();
          const body = JSON.stringify({ event: 'sync', id: '1' });
          const deliver = (timestampMs: number, eventId: string) =>
            identity.verifyWebhook({
              source: webhookSource,
              timestampMs,
              eventId,
              rawBody: body,
              signature: signWebhook(timestampMs, eventId, body, webhookSource),
            });

          // Half a window old verifies, so the window is as wide as stated and the refusals below are
          // down to the timestamp.
          assert.equal((await deliver(now - Math.floor(webhookReplayWindowMs / 2), 'ev-window-inside')).valid, true);

          const earlier = await deliver(now - webhookReplayWindowMs - 1, 'ev-window-earlier');
          assert.equal(earlier.valid, false);
          assert.equal(earlier.code, 'WEBHOOK_TIMESTAMP_OUT_OF_WINDOW');

          // Dated ahead, a delivery would stay fresh after its event id leaves the replay record, so it
          // could be delivered again: it is refused too.
          const later = await deliver(now + webhookReplayWindowMs + 1, 'ev-window-later');
          assert.equal(later.valid, false);
          assert.equal(later.code, 'WEBHOOK_TIMESTAMP_OUT_OF_WINDOW');
        }),
    },
    {
      name: 'contract review #7: refuses a replay for as long as the delivery stays fresh, even one dated ahead',
      run: () =>
        withFixture(async ({ identity, webhookSource, signWebhook, nowMs, advanceMs, webhookReplayWindowMs }) => {
          const body = JSON.stringify({ event: 'sync', id: 'fwd' });
          // Dated half a window ahead of the receiver (ordinary clock skew), so it is fresh until
          // `ts + window`, half a window longer than `receivedAt + window`.
          const ts = nowMs() + Math.floor(webhookReplayWindowMs / 2);
          const delivery = {
            source: webhookSource,
            timestampMs: ts,
            eventId: 'ev-forward-dated',
            rawBody: body,
            signature: signWebhook(ts, 'ev-forward-dated', body, webhookSource),
          };
          assert.equal((await identity.verifyWebhook(delivery)).valid, true);

          // Past the receipt window, the timestamp is still fresh: the same delivery is a replay.
          advanceMs(webhookReplayWindowMs + 1);
          const again = await identity.verifyWebhook(delivery);
          assert.equal(again.valid, false);
          assert.equal(again.code, 'WEBHOOK_REPLAY');

          // Once the timestamp itself is stale, the delivery is refused for that.
          advanceMs(webhookReplayWindowMs);
          const stale = await identity.verifyWebhook(delivery);
          assert.equal(stale.valid, false);
          assert.equal(stale.code, 'WEBHOOK_TIMESTAMP_OUT_OF_WINDOW');
        }),
    },
    {
      name: 'contract review #7: the shared replay record keeps ids until their timestamp is stale and never evicts a live one',
      run: async () => {
        const record = createWebhookReplayRecord({ windowMs: 1_000, maxEntriesPerSource: 2 });
        assert.equal(record.admit('a', 'e1', 10_500, 10_000), 'admitted');
        assert.equal(record.admit('a', 'e1', 10_500, 11_001), 'replay', 'kept past receipt + window');
        assert.equal(record.admit('a', 'e1', 10_500, 11_500), 'replay', 'kept until timestamp + window');
        assert.equal(record.admit('a', 'e2', 11_500, 11_500), 'admitted');
        assert.equal(record.admit('a', 'e3', 11_500, 11_500), 'full', 'a full record refuses rather than evicts');
        assert.equal(record.admit('b', 'e3', 11_500, 11_500), 'admitted', 'one source does not crowd out another');
        assert.equal(record.admit('a', 'e3', 11_500, 11_501), 'admitted', 'e1 expired at 11_500');
        assert.equal(record.admit('a', 'e1', 11_400, 11_502), 'full');
      },
    },
  ];
}
