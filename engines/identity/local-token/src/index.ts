import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import {
  IDENTITY_CONTRACT,
  type BearerAuthResult,
  type IdentityEngine,
  type IdentityPrincipal,
  type WebhookVerifyInput,
  type WebhookVerifyResult,
} from '@nsym/contract-identity';
import type { Clock, EngineDefinition, EngineManifest } from '@nsym/sdk';
import engineJson from '../engine.json' with { type: 'json' };

export const LOCAL_TOKEN_IDENTITY_MANIFEST: EngineManifest = engineJson as EngineManifest;

const DEFAULT_REPLAY_WINDOW_MS = 300_000;
const MAX_REPLAY_ENTRIES = 10_000;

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
  readonly clock?: Clock;
}

export function createLocalTokenIdentityEngine(options: LocalTokenIdentityOptions = {}): IdentityEngine {
  const tokens = Object.entries(options.tokens ?? {}).filter(([k]) => k.length > 0);
  const webhooks = { ...(options.webhooks ?? {}) };
  const replayWindowMs = options.webhookReplayWindowMs ?? DEFAULT_REPLAY_WINDOW_MS;
  const nowMs = (): number => (options.clock ? options.clock.nowMs() : Date.now());
  const seenEvents = new Map<string, number>();

  const pruneSeen = (cutoffMs: number): void => {
    for (const [k, seenAt] of seenEvents) {
      if (seenAt < cutoffMs) {
        seenEvents.delete(k);
      }
    }
  };

  return {
    async verifyBearer(token: string): Promise<BearerAuthResult> {
      if (typeof token !== 'string' || token.length === 0) {
        return { authenticated: false, code: 'UNAUTHORIZED', reason: 'Missing Bearer token.' };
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

      const ts = typeof input.timestampMs === 'number' ? input.timestampMs : Number(input.timestampMs);
      if (!Number.isFinite(ts)) {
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

      const expected = signLocalWebhookPayload(sourceCfg.secret, input.timestampMs, input.rawBody, {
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

      pruneSeen(now - replayWindowMs);
      const replayKey = `${input.source}\u0000${input.eventId}`;
      if (seenEvents.has(replayKey)) {
        return {
          valid: false,
          code: 'WEBHOOK_REPLAY',
          reason: `Webhook event "${input.eventId}" was already processed for source "${input.source}".`,
        };
      }
      if (seenEvents.size >= MAX_REPLAY_ENTRIES) {
        const oldestKey = seenEvents.keys().next().value;
        if (oldestKey !== undefined) seenEvents.delete(oldestKey);
      }
      seenEvents.set(replayKey, now);

      return {
        valid: true,
        tenantId: sourceCfg.tenantId,
        ...(sourceCfg.actorId !== undefined ? { actorId: sourceCfg.actorId } : {}),
        eventId: input.eventId,
      };
    },
  };
}

export const localTokenIdentityEngine: EngineDefinition<IdentityEngine> = {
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

    return createLocalTokenIdentityEngine({
      tokens,
      webhooks,
      webhookReplayWindowMs,
      clock: env.clock,
    });
  },
};

export default localTokenIdentityEngine;
