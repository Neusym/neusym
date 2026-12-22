import { createHmac } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  CODE_WEBHOOK_REPLAY_RECORD_FULL,
  createWebhookReplayRecord,
  IDENTITY_PORT,
  type IdentityDriver,
} from '@neusym/contract-identity';
import { INTAKE_PORT, type IntakePort } from '@neusym/contract-intake';
import { WORKER_ROLE_RE } from '@neusym/contract-tasks';
import type { Kernel } from '@neusym/kernel';
import { readEventPath, type Clock } from '@neusym/sdk';
import { headerValue, HttpError, parseJsonBody, readRawBody, safeStringEqual, sendJson } from './http.js';
import type { OperatorServerOptions } from './options.js';
import { API_SOURCE_PREFIX, type RouteScope } from './routes/scope.js';

const DEFAULT_REPLAY_WINDOW_MS = 300_000;
const DEFAULT_MAX_WEBHOOK_REPLAY_ENTRIES_PER_SOURCE = 10_000;

/**
 * Computes the canonical `sha256=<hex>` HMAC signature header for `POST /webhooks/:source`.
 * Binds `source`, `timestampMs`, `eventId`, and `rawBody` so a signed request cannot be replayed
 * under a different `X-Neusym-Event-Id` or webhook source path.
 */
export function signWebhookPayload(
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

/** What the webhook receiver uses of the server. */
export interface WebhookReceiverDeps {
  readonly options: OperatorServerOptions;
  /** Stands for the kernel the request runs on. */
  readonly kernel: Kernel;
  readonly clock: Clock;
  readonly maxBodyBytes: number;
  bindSessionId: RouteScope['bindSessionId'];
  /** Onboards the source's tenant on the request's kernel (migrations, domain seeds). */
  onboard(tenantId: string, res: ServerResponse): Promise<void>;
  /** Where the server notes a request's trace and tenant, for its access log. */
  readonly traceIdOf: WeakMap<IncomingMessage, string>;
  readonly tenantOf: WeakMap<IncomingMessage, string>;
}

/**
 * The receiver of `POST /webhooks/:source`: each configured source's requests, HMAC-signed with its
 * secret (or verified by `identity@1`), timestamp-windowed and replay-checked, admitted through
 * `intake@1` as a task or an event. Throws for a configured source no signed request could reach.
 */
export function createWebhookReceiver(
  deps: WebhookReceiverDeps
): (req: IncomingMessage, res: ServerResponse, source: string) => Promise<void> {
  const { options, kernel, clock, maxBodyBytes, bindSessionId, onboard, traceIdOf, tenantOf } = deps;
  const webhooks = options.webhooks ?? {};
  // review #37: the signed string joins source, timestamp and event id with ".", so every request to
  // a source named with one is refused. Such a configuration is refused at startup instead.
  for (const [source, cfg] of Object.entries(webhooks)) {
    if (source.length === 0 || source.includes('.') || source.includes('/')) {
      throw new Error(`Webhook source "${source}" must be a non-empty path segment without "." or "/".`);
    }
    // Registering a producer replaces the one of that name: a webhook named like an ingest caller's
    // own source would lose its token the first time that caller ingests, or take the caller's.
    if (source.startsWith(API_SOURCE_PREFIX)) {
      throw new Error(`Webhook source "${source}" must not start with "${API_SOURCE_PREFIX}", kept for POST /events/ingest callers.`);
    }
    if (cfg.workerRole !== undefined && !WORKER_ROLE_RE.test(cfg.workerRole)) {
      throw new Error(
        `Webhook source "${source}" workerRole ${JSON.stringify(cfg.workerRole)} must match ${WORKER_ROLE_RE.source}.`
      );
    }
    if (cfg.agentDefId !== undefined && cfg.agentDefId.trim().length === 0) {
      throw new Error(`Webhook source "${source}" agentDefId must be a non-empty string when configured.`);
    }
    if (cfg.agentDefName !== undefined && cfg.agentDefName.trim().length === 0) {
      throw new Error(`Webhook source "${source}" agentDefName must be a non-empty string when configured.`);
    }
  }

  const replayWindowMs = options.webhookReplayWindowMs ?? DEFAULT_REPLAY_WINDOW_MS;
  // Bounded per-source webhook replay record for inline-secret sources (shared contract helper).
  const webhookReplay = createWebhookReplayRecord({
    windowMs: replayWindowMs,
    maxEntriesPerSource: Math.max(
      1,
      options.maxWebhookReplayEntriesPerSource ?? DEFAULT_MAX_WEBHOOK_REPLAY_ENTRIES_PER_SOURCE
    ),
  });

  const handleWebhook = async (req: IncomingMessage, res: ServerResponse, source: string): Promise<void> => {
    const cfg = Object.hasOwn(webhooks, source) ? webhooks[source] : undefined;
    if (!cfg || (cfg.secret !== undefined && (typeof cfg.secret !== 'string' || cfg.secret.trim().length === 0))) {
      throw new HttpError(404, 'UNKNOWN_WEBHOOK_SOURCE', `Unknown webhook source "${source}".`);
    }
    const intake = kernel.getPort<IntakePort>(INTAKE_PORT);
    if (!intake) {
      throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${INTAKE_PORT}" is not loaded.`);
    }
    // The source's tenant is the server's configuration, never the caller's, so this runs before the
    // signature is checked: a failure here then uses up no event id in the replay record.
    await onboard(cfg.tenantId, res);

    const tsHeader = headerValue(req, 'x-neusym-timestamp');
    const sigHeader = headerValue(req, 'x-neusym-signature');
    const eventId = headerValue(req, 'x-neusym-event-id')?.trim();

    if (!tsHeader || !/^\d+$/.test(tsHeader)) {
      throw new HttpError(401, 'WEBHOOK_TIMESTAMP_INVALID', 'Missing or invalid X-Neusym-Timestamp header.');
    }
    const tsMs = Number(tsHeader);
    if (!Number.isSafeInteger(tsMs)) {
      throw new HttpError(401, 'WEBHOOK_TIMESTAMP_INVALID', 'Missing or invalid X-Neusym-Timestamp header.');
    }
    if (!sigHeader || !sigHeader.startsWith('sha256=')) {
      throw new HttpError(401, 'WEBHOOK_SIGNATURE_INVALID', 'Missing or malformed X-Neusym-Signature header.');
    }
    if (!eventId) {
      throw new HttpError(400, 'MISSING_EVENT_ID', 'Missing required X-Neusym-Event-Id header.');
    }
    // review #37: the signed string joins source, timestamp and event id with "."; none may hold one.
    if (eventId.includes('.') || source.includes('.')) {
      throw new HttpError(400, 'INVALID_WEBHOOK_EVENT_ID', 'Webhook source and X-Neusym-Event-Id must not contain ".".');
    }

    const rawBody = await readRawBody(req, maxBodyBytes);
    let verifiedActorId = cfg.actorId;

    if (cfg.secret === undefined) {
      // Delegate signature, timestamp-window, and bounded replay protection to identity@1.
      const identity = options.identity ?? kernel.getPort<IdentityDriver>(IDENTITY_PORT);
      if (!identity) {
        throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${IDENTITY_PORT}" is not loaded.`);
      }
      const verified = await identity.verifyWebhook({
        source,
        timestampMs: tsHeader,
        eventId,
        rawBody,
        signature: sigHeader,
      });
      if (!verified.valid) {
        if (verified.code === 'UNKNOWN_WEBHOOK_SOURCE') {
          throw new HttpError(404, 'UNKNOWN_WEBHOOK_SOURCE', verified.reason);
        }
        if (verified.code === 'WEBHOOK_TIMESTAMP_OUT_OF_WINDOW') {
          throw new HttpError(401, 'WEBHOOK_TIMESTAMP_EXPIRED', verified.reason);
        }
        if (verified.code === 'INVALID_WEBHOOK_EVENT_ID') {
          throw new HttpError(400, 'INVALID_WEBHOOK_EVENT_ID', verified.reason);
        }
        if (verified.code === 'WEBHOOK_REPLAY') {
          throw new HttpError(409, 'WEBHOOK_REPLAY', verified.reason);
        }
        if (verified.code === CODE_WEBHOOK_REPLAY_RECORD_FULL) {
          throw new HttpError(503, 'WEBHOOK_REPLAY_RECORD_FULL', verified.reason);
        }
        throw new HttpError(401, 'WEBHOOK_SIGNATURE_INVALID', verified.reason);
      }
      if (verified.tenantId !== cfg.tenantId) {
        throw new HttpError(403, 'FORBIDDEN', 'Webhook source tenant binding does not match identity driver.');
      }
      verifiedActorId ??= verified.actorId;
    } else {
      const nowMs = clock.nowMs();
      if (Math.abs(nowMs - tsMs) > replayWindowMs) {
        throw new HttpError(401, 'WEBHOOK_TIMESTAMP_EXPIRED', 'Webhook timestamp is outside the allowed replay window.');
      }
      const boundSig = signWebhookPayload(cfg.secret, tsHeader, rawBody, { source, eventId });
      if (!safeStringEqual(sigHeader, boundSig)) {
        throw new HttpError(401, 'WEBHOOK_SIGNATURE_INVALID', 'Webhook HMAC signature verification failed.');
      }
      const replayDecision = await webhookReplay.admit(source, eventId, tsMs, nowMs);
      if (replayDecision === 'replay') {
        throw new HttpError(409, 'WEBHOOK_REPLAY', `Webhook event "${eventId}" for "${source}" was already processed.`);
      }
      if (replayDecision === 'full') {
        throw new HttpError(
          503,
          'WEBHOOK_REPLAY_RECORD_FULL',
          `Too many recent deliveries for webhook source "${source}" to remember; retry later.`
        );
      }
    }

    const body = parseJsonBody(rawBody);
    // External webhook content never becomes the untainted task instruction prompt (Invariant 6).
    const prompt = cfg.promptTemplate ?? `Webhook event ${eventId} from ${source}`;
    const goalId = typeof body.goalId === 'string' ? body.goalId : undefined;
    const webhookActorId = verifiedActorId ?? `webhook:${source}`;
    // A minted id no other request can name: there is nothing to release, so it is confirmed now.
    const webhookSession = await bindSessionId({ tenantId: cfg.tenantId, actorId: webhookActorId, roles: [] });
    webhookSession.confirm();
    const { sessionId } = webhookSession;

    const ctx = kernel.createContext({
      tenantId: cfg.tenantId,
      actorId: webhookActorId,
      sessionId,
    });
    traceIdOf.set(req, ctx.traceId);
    tenantOf.set(req, cfg.tenantId);

    const payloadContent = body.payload !== undefined ? body.payload : body;
    const rawIntent =
      cfg.intentKeyField !== undefined
        ? readEventPath(body, cfg.intentKeyField)
        : typeof body.intentKey === 'string'
          ? body.intentKey
          : undefined;
    const intentKey =
      typeof rawIntent === 'string' && rawIntent.trim().length > 0
        ? rawIntent.trim()
        : typeof rawIntent === 'number' && Number.isFinite(rawIntent)
          ? String(rawIntent)
          : undefined;
    const rawDomainTs =
      cfg.eventTimestampField !== undefined ? readEventPath(body, cfg.eventTimestampField) : undefined;
    const domainTsMs =
      typeof rawDomainTs === 'number' && Number.isFinite(rawDomainTs)
        ? rawDomainTs
        : typeof rawDomainTs === 'string' && Number.isFinite(Date.parse(rawDomainTs))
          ? Date.parse(rawDomainTs)
          : tsMs;
    const rawSubject =
      cfg.subjectIdField !== undefined
        ? readEventPath(body, cfg.subjectIdField)
        : typeof body.subjectId === 'string'
          ? body.subjectId
          : undefined;
    const subjectId =
      typeof rawSubject === 'string' && rawSubject.trim().length > 0
        ? rawSubject.trim()
        : typeof rawSubject === 'number' && Number.isFinite(rawSubject)
          ? String(rawSubject)
          : undefined;

    if (cfg.mode === 'event') {
      const rawEventType =
        typeof body.eventType === 'string' && body.eventType.trim().length > 0
          ? body.eventType.trim()
          : typeof body.type === 'string' && body.type.trim().length > 0
            ? body.type.trim()
            : cfg.defaultEventType ?? `${source}.event`;
      const decision = await intake.ingestEvent(ctx, {
        source,
        eventId,
        eventType: rawEventType,
        producerToken: cfg.producerToken,
        declaredTenantId: cfg.tenantId,
        eventTimestampMs: domainTsMs,
        ...(intentKey !== undefined ? { intentKey } : {}),
        ...(subjectId !== undefined ? { subjectId } : {}),
        payload: payloadContent,
      });
      await kernel.settleEvents();
      if (decision.status === 'deduplicated') {
        throw new HttpError(409, 'WEBHOOK_REPLAY', decision.reason ?? 'Duplicate webhook event.');
      }
      if (decision.status !== 'accepted') {
        throw new HttpError(403, decision.code ?? 'INTAKE_REJECTED', decision.reason ?? 'Webhook event rejected.');
      }
      sendJson(res, 202, {
        accepted: true,
        mode: 'event',
        storedEventId: decision.storedEventId,
        eventId,
        eventType: rawEventType,
        source,
      });
      return;
    }

    const decision = await intake.admit(ctx, {
      source,
      eventId,
      producerToken: cfg.producerToken,
      declaredTenantId: cfg.tenantId,
      eventTimestampMs: domainTsMs,
      ...(intentKey !== undefined ? { intentKey } : {}),
      prompt,
      ...(goalId !== undefined ? { goalId } : {}),
      ...(cfg.workerRole !== undefined ? { workerRole: cfg.workerRole } : {}),
      ...(cfg.agentDefId !== undefined ? { agentDefId: cfg.agentDefId.trim() } : {}),
      ...(cfg.agentDefName !== undefined ? { agentDefName: cfg.agentDefName.trim() } : {}),
      contextItems: [
        {
          id: `webhook:${source}:${eventId}`,
          source: `webhook:${source}`,
          tenantId: cfg.tenantId,
          kind: 'external_doc',
          content: payloadContent,
          tainted: true,
        },
      ],
    });
    await kernel.settleEvents();

    if (decision.status === 'deduplicated') {
      throw new HttpError(409, 'WEBHOOK_REPLAY', decision.reason ?? 'Duplicate webhook event.');
    }
    if (decision.status !== 'accepted') {
      throw new HttpError(403, decision.code ?? 'INTAKE_REJECTED', decision.reason ?? 'Webhook trigger rejected.');
    }

    sendJson(res, 202, { accepted: true, taskId: decision.taskId, eventId, source });
  };

  return handleWebhook;
}
