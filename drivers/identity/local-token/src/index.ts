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
const DEFAULT_SECRET_GRACE_SECONDS = 300;
const MAX_SECRET_GRACE_SECONDS = 86_400;

function configError(message: string): Error {
  return Object.assign(new Error(message), { code: 'IDENTITY_CONFIG_INVALID', retryable: false });
}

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
  /** The token (a key of `tokens`) that came from the binding's `token` secret: `updateSecrets` replaces it. */
  readonly secretToken?: string;
  /** The webhook source whose secret came from the binding's `webhookSecret` secret: `updateSecrets` replaces it. */
  readonly secretWebhookSource?: string;
  /**
   * After `updateSecrets` replaces the token or the webhook secret, the value it replaced is still
   * accepted for this long (default 300 s, at most 86 400; 0 refuses it at once, as after a leak).
   */
  readonly secretGraceSeconds?: number;
  readonly clock?: Clock;
}

export interface LocalTokenIdentityDriver extends IdentityDriver {
  /**
   * Takes rotated secrets (the loader calls this when the vault hands out new values): `token` and
   * `webhookSecret`, for whichever of them the binding gave. A value it replaces still verifies for
   * `secretGraceSeconds`. An update without one of them, or with a token no request could send, is
   * refused (IDENTITY_CONFIG_INVALID) and nothing changes.
   */
  updateSecrets(secrets: Readonly<Record<string, string>>): void;
}

export function createLocalTokenIdentityDriver(options: LocalTokenIdentityOptions = {}): LocalTokenIdentityDriver {
  const tokens = Object.entries(options.tokens ?? {}).filter(([k]) => k.length > 0);
  const webhooks = { ...(options.webhooks ?? {}) };
  const replayWindowMs = options.webhookReplayWindowMs ?? DEFAULT_REPLAY_WINDOW_MS;
  const nowMs = (): number => (options.clock ? options.clock.nowMs() : Date.now());
  const graceSeconds = options.secretGraceSeconds ?? DEFAULT_SECRET_GRACE_SECONDS;
  if (!(Number.isInteger(graceSeconds) && graceSeconds >= 0 && graceSeconds <= MAX_SECRET_GRACE_SECONDS)) {
    throw configError(`identity-local-token secretGraceSeconds must be a whole number between 0 and ${MAX_SECRET_GRACE_SECONDS}.`);
  }
  let secretToken = options.secretToken !== undefined && tokens.some(([t]) => t === options.secretToken) ? options.secretToken : undefined;
  const secretWebhookSource =
    options.secretWebhookSource !== undefined && Object.hasOwn(webhooks, options.secretWebhookSource) ? options.secretWebhookSource : undefined;
  /** The token and webhook secret a rotation replaced, accepted until `untilMs`. */
  let retiredToken: { readonly token: string; readonly principal: IdentityPrincipal; readonly untilMs: number } | undefined;
  let retiredWebhookSecret: { readonly secret: string; readonly untilMs: number } | undefined;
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
      // The token a rotation replaced, during its grace period.
      if (retiredToken !== undefined && nowMs() < retiredToken.untilMs && safeStringEqual(token, retiredToken.token) && !matched) {
        matched = retiredToken.principal;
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

      // The secret a rotation replaced still verifies during its grace period, for a sender that has
      // not switched yet.
      const keys =
        input.source === secretWebhookSource && retiredWebhookSecret !== undefined && now < retiredWebhookSecret.untilMs
          ? [sourceCfg.secret, retiredWebhookSecret.secret]
          : [sourceCfg.secret];
      const binding = { source: input.source, eventId: input.eventId };
      if (!keys.some((key) => safeStringEqual(input.signature, signLocalWebhookPayload(key, tsText, input.rawBody, binding)))) {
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

    updateSecrets(secrets: Readonly<Record<string, string>>): void {
      // Everything is checked before anything changes, so a refused update leaves the old secrets working.
      const required = (name: string): string => {
        const value = Object.hasOwn(secrets, name) ? secrets[name] : undefined;
        if (typeof value !== 'string' || value.length === 0) {
          throw configError(`identity-local-token was given rotated secrets without "${name}"; it keeps the current one.`);
        }
        return value;
      };
      const nextToken = secretToken !== undefined ? required('token') : undefined;
      if (nextToken !== undefined) {
        if (nextToken.length > MAX_TOKEN_CHARS) throw configError('identity-local-token was given a rotated token longer than any request may send.');
        if (nextToken !== secretToken && tokens.some(([t]) => t === nextToken)) {
          throw configError('identity-local-token was given a rotated token that another principal already uses.');
        }
      }
      const nextWebhookSecret = secretWebhookSource !== undefined ? required('webhookSecret') : undefined;
      const untilMs = nowMs() + graceSeconds * 1000;
      if (nextToken !== undefined && secretToken !== undefined && nextToken !== secretToken) {
        const index = tokens.findIndex(([t]) => t === secretToken);
        const principal = tokens[index]![1];
        retiredToken = graceSeconds > 0 ? { token: secretToken, principal, untilMs } : undefined;
        tokens[index] = [nextToken, principal];
        secretToken = nextToken;
      }
      if (nextWebhookSecret !== undefined && secretWebhookSource !== undefined) {
        const source = webhooks[secretWebhookSource]!;
        if (nextWebhookSecret !== source.secret) {
          retiredWebhookSecret = graceSeconds > 0 ? { secret: source.secret, untilMs } : undefined;
          webhooks[secretWebhookSource] = { ...source, secret: nextWebhookSecret };
        }
      }
    },
  };
}

export const localTokenIdentityDriver: DriverDefinition<LocalTokenIdentityDriver> = {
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
    // Only a token and a webhook source that came from the secrets are replaced when those rotate.
    let secretToken: string | undefined;
    let secretWebhookSource: string | undefined;
    if (typeof env.secrets.token === 'string' && env.secrets.token.length > 0 && !Object.hasOwn(tokens, env.secrets.token)) {
      secretToken = env.secrets.token;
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
      secretWebhookSource = defaultWebhookSource;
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
      ...(secretToken !== undefined ? { secretToken } : {}),
      ...(secretWebhookSource !== undefined ? { secretWebhookSource } : {}),
      ...(typeof config.secretGraceSeconds === 'number' ? { secretGraceSeconds: config.secretGraceSeconds } : {}),
      ...(env.runtime?.webhookReplayRecord !== undefined
        ? { webhookReplayRecord: env.runtime.webhookReplayRecord as WebhookReplayRecord }
        : {}),
      clock: env.clock,
    });
  },
};

export default localTokenIdentityDriver;
