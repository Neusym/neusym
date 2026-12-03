import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import {
  CODE_WEBHOOK_REPLAY_RECORD_FULL,
  createWebhookReplayRecord,
  IDENTITY_CONTRACT,
  type BearerAuthResult,
  type IdentityDriver,
  type IdentityPrincipal,
  type WebhookReplayRecord,
  type WebhookVerifyInput,
  type WebhookVerifyResult,
} from '@neusym/contract-identity';
import type { Clock, DriverDefinition, DriverManifest } from '@neusym/sdk';
import driverJson from '../driver.json' with { type: 'json' };

export const LOCAL_TOKEN_IDENTITY_MANIFEST: DriverManifest = driverJson as DriverManifest;

const DEFAULT_REPLAY_WINDOW_MS = 300_000;
const MAX_REPLAY_ENTRIES = 10_000;
/**
 * Longer bearer tokens are refused before any comparison: each one is hashed once per registered
 * token, so the length a caller sends would otherwise set the work. The same bound as identity-oidc.
 */
const MAX_TOKEN_CHARS = 16_384;

function sha256Buf(text: string): Buffer {
  return createHash('sha256').update(text, 'utf8').digest();
}

function safeStringEqual(a: string, b: string): boolean {
  return timingSafeEqual(sha256Buf(a), sha256Buf(b));
}

export function signLocalWebhookPayload(
  secret: string,
  timestampMs: number | string,
  rawBody: string,
  binding?: { readonly source?: string; readonly eventId?: string }
): string {
  // review #37: fields are joined with ".", so a source or event id holding one would let a signed
  // request be re-split (part of the body moved into the event id) and replayed under a new id.
  if (binding?.source?.includes('.') || binding?.eventId?.includes('.')) {
    throw new Error('Webhook source and event id must not contain ".".');
  }
  const prefix =
    binding?.source !== undefined || binding?.eventId !== undefined
      ? `${binding.source ?? ''}.${String(timestampMs)}.${binding.eventId ?? ''}`
      : String(timestampMs);
  const digest = createHmac('sha256', secret).update(`${prefix}.${rawBody}`, 'utf8').digest('hex');
  return `sha256=${digest}`;
}

export interface LocalWebhookSource {
  readonly secret: string;
  readonly tenantId: string;
  readonly actorId?: string;
}

export interface LocalTokenIdentityOptions {
  readonly tokens?: Readonly<Record<string, IdentityPrincipal>>;
  readonly webhooks?: Readonly<Record<string, LocalWebhookSource>>;
  readonly webhookReplayWindowMs?: number;
  /**
   * Where admitted webhook event ids are remembered (default: this process's memory). Processes that
   * share webhook traffic pass one shared record (host runtime injection `webhookReplayRecord`), so a
   * delivery admitted by one is a replay for the others.
   */
  readonly webhookReplayRecord?: WebhookReplayRecord;
  readonly clock?: Clock;
}

export function createLocalTokenIdentityDriver(options: LocalTokenIdentityOptions = {}): IdentityDriver {
  const tokens = Object.entries(options.tokens ?? {}).filter(([k]) => k.length > 0);
  const webhooks = { ...(options.webhooks ?? {}) };
  const replayWindowMs = options.webhookReplayWindowMs ?? DEFAULT_REPLAY_WINDOW_MS;
  const nowMs = (): number => (options.clock ? options.clock.nowMs() : Date.now());
  // contract review #7: ids are kept until the delivery's own timestamp is stale, per source, and a
  // full record refuses instead of evicting an id that could still be replayed.
  const replayRecord =
    options.webhookReplayRecord ?? createWebhookReplayRecord({ windowMs: replayWindowMs, maxEntriesPerSource: MAX_REPLAY_ENTRIES });

  return {
    async verifyBearer(token: string): Promise<BearerAuthResult> {
      if (typeof token !== 'string' || token.length === 0) {
        return { authenticated: false, code: 'UNAUTHORIZED', reason: 'Missing Bearer token.' };
      }
      if (token.length > MAX_TOKEN_CHARS) {
        return { authenticated: false, code: 'UNAUTHORIZED', reason: 'Bearer token is too long.' };
      }
      // Scan every registered token so comparison timing does not leak which position matched.
      let matched: IdentityPrincipal | undefined;
      for (const [candidate, principal] of tokens) {
        if (safeStringEqual(token, candidate)) {
          matched = principal;
        }
      }
      if (!matched) {
        return { authenticated: false, code: 'UNAUTHORIZED', reason: 'Invalid Bearer token.' };
      }
      return { authenticated: true, principal: matched };
    },

    async verifyWebhook(input: WebhookVerifyInput): Promise<WebhookVerifyResult> {
      const sourceCfg = Object.hasOwn(webhooks, input.source) ? webhooks[input.source] : undefined;
      if (!sourceCfg || sourceCfg.secret.length === 0) {
        return {
          valid: false,
          code: 'UNKNOWN_WEBHOOK_SOURCE',
          reason: `Unknown webhook source "${input.source}".`,
        };
      }

      // review #37: one canonical timestamp text (an integer of milliseconds), so the signed string
      // has one reading; "1.7e12" or "1700000000000.0" are refused rather than signed as given.
      const tsText = typeof input.timestampMs === 'number' ? String(input.timestampMs) : input.timestampMs;
      const ts = /^\d+$/.test(tsText) ? Number(tsText) : Number.NaN;
      if (!Number.isSafeInteger(ts)) {
        return {
          valid: false,
          code: 'WEBHOOK_TIMESTAMP_OUT_OF_WINDOW',
          reason: 'Webhook timestamp is invalid.',
        };
      }

      const now = nowMs();
      if (Math.abs(now - ts) > replayWindowMs) {
        return {
          valid: false,
          code: 'WEBHOOK_TIMESTAMP_OUT_OF_WINDOW',
          reason: `Webhook timestamp ${ts} is outside allowed ${replayWindowMs}ms replay window.`,
        };
      }

      if (typeof input.eventId !== 'string' || input.eventId.trim().length === 0) {
        return { valid: false, code: 'INVALID_WEBHOOK_EVENT_ID', reason: 'Webhook eventId must be non-empty.' };
      }
      if (input.eventId.includes('.') || input.source.includes('.')) {
        return {
          valid: false,
          code: 'INVALID_WEBHOOK_EVENT_ID',
          reason: 'Webhook source and eventId must not contain ".".',
        };
      }

      const expected = signLocalWebhookPayload(sourceCfg.secret, tsText, input.rawBody, {
        source: input.source,
        eventId: input.eventId,
      });
      if (!safeStringEqual(input.signature, expected)) {
        return {
          valid: false,
          code: 'INVALID_SIGNATURE',
          reason: 'Webhook signature verification failed.',
        };
      }

      const decision = await replayRecord.admit(input.source, input.eventId, ts, now);
      if (decision === 'replay') {
        return {
          valid: false,
          code: 'WEBHOOK_REPLAY',
          reason: `Webhook event "${input.eventId}" was already processed for source "${input.source}".`,
        };
      }
      if (decision === 'full') {
        return {
          valid: false,
          code: CODE_WEBHOOK_REPLAY_RECORD_FULL,
          reason: `Too many recent deliveries for source "${input.source}" to remember; retry later.`,
        };
      }

      return {
        valid: true,
        tenantId: sourceCfg.tenantId,
        ...(sourceCfg.actorId !== undefined ? { actorId: sourceCfg.actorId } : {}),
        eventId: input.eventId,
      };
    },
  };
}

export const localTokenIdentityDriver: DriverDefinition<IdentityDriver> = {
  manifest: LOCAL_TOKEN_IDENTITY_MANIFEST,
  contract: IDENTITY_CONTRACT,
  create(env, config) {
    const defaultTenantId = (config.defaultTenantId as string) ?? 'default';
    const defaultActorId = (config.defaultActorId as string) ?? 'operator';
    const defaultRoles = Array.isArray(config.defaultRoles)
      ? (config.defaultRoles as string[])
      : ['operator', 'approver', 'client'];
    const defaultWebhookSource = (config.defaultWebhookSource as string) ?? 'default';
    const webhookReplayWindowMs = (config.webhookReplayWindowMs as number) ?? DEFAULT_REPLAY_WINDOW_MS;

    const runtimeTokens = env.runtime?.tokens as Readonly<Record<string, IdentityPrincipal>> | undefined;
    const runtimeWebhooks = env.runtime?.webhooks as Readonly<Record<string, LocalWebhookSource>> | undefined;

    const tokens: Record<string, IdentityPrincipal> = { ...(runtimeTokens ?? {}) };
    if (typeof env.secrets.token === 'string' && env.secrets.token.length > 0 && !Object.hasOwn(tokens, env.secrets.token)) {
      tokens[env.secrets.token] = {
        tenantId: defaultTenantId,
        actorId: defaultActorId,
        roles: defaultRoles,
      };
    }

    const webhooks: Record<string, LocalWebhookSource> = { ...(runtimeWebhooks ?? {}) };
    if (
      typeof env.secrets.webhookSecret === 'string' &&
      env.secrets.webhookSecret.length > 0 &&
      !Object.hasOwn(webhooks, defaultWebhookSource)
    ) {
      webhooks[defaultWebhookSource] = {
        secret: env.secrets.webhookSecret,
        tenantId: defaultTenantId,
        actorId: defaultActorId,
      };
    }

    return createLocalTokenIdentityDriver({
      tokens,
      webhooks,
      webhookReplayWindowMs,
      ...(env.runtime?.webhookReplayRecord !== undefined
        ? { webhookReplayRecord: env.runtime.webhookReplayRecord as WebhookReplayRecord }
        : {}),
      clock: env.clock,
    });
  },
};

export default localTokenIdentityDriver;
