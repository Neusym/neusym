import assert from 'node:assert/strict';
import type { PortContract } from '@nsym/sdk';
import contractJson from '../contract.json' with { type: 'json' };

export const IDENTITY_PORT = 'identity@1' as const;

export const IDENTITY_CONTRACT: PortContract = {
  port: IDENTITY_PORT,
  kind: 'engine',
  capabilities: contractJson.capabilities,
  members: contractJson.members,
  readMembers: contractJson.readMembers,
  description: contractJson.description,
};

export interface IdentityPrincipal {
  readonly tenantId: string;
  readonly actorId: string;
  readonly roles: readonly string[];
  readonly scopes?: readonly string[];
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

export interface IdentityEngine {
  verifyBearer(token: string): Promise<BearerAuthResult>;
  verifyWebhook(input: WebhookVerifyInput): Promise<WebhookVerifyResult>;
}

export interface IdentityContractFixture {
  identity: IdentityEngine;
  validToken: string;
  expectedPrincipal: IdentityPrincipal;
  webhookSource: string;
  signWebhook: (timestampMs: number, eventId: string, rawBody: string, source?: string) => string;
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
        withFixture(async ({ identity, webhookSource, signWebhook, nowMs, advanceMs }) => {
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
  ];
}
