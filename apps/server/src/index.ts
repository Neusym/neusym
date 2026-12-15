#!/usr/bin/env node
import { readFileSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { IDENTITY_PORT, type IdentityDriver } from '@neusym/contract-identity';
import { INTAKE_PORT, type IntakePort } from '@neusym/contract-intake';
import { WORKER_ROLE_RE } from '@neusym/contract-tasks';
import type { DeliveryIssue, Kernel } from '@neusym/kernel';
import { KernelSupervisor, packageRoot, readConfigFile, type ResolvedDomainSeeds } from '@neusym/loader';
import { summarizeSeedDrift, type QueuePruneSettings } from '@neusym/operator';
import {
  createOperatorServer,
  type ServerPrincipal,
  type ServerRequestRecord,
  type WebhookSourceConfig,
} from './server.js';
import { accessLogFrom, createServerLogger, serverLogFormatFrom } from './log.js';
import { openServerWorkspace } from './workspace.js';

export * from './workspace.js';
export * from './server.js';
export * from './route-policy.js';
export * from './error-codes.js';
export * from './event-stream-fields.js';
export * from './metrics.js';
export * from './client-address.js';
export * from './rate-limit.js';
export * from './log.js';
// Kept in @neusym/operator, shared with the CLI; re-exported where they were before.
export {
  applyDomainSeeds,
  assertSeedPortsAvailable,
  collectWaitingSnapshot,
  hasDomainSeeds,
  type AppliedDomainSeeds,
  type WaitingSnapshot,
} from '@neusym/operator';

const LOCAL_TOKEN_DRIVER = '@neusym/driver-identity-local-token';
/** This package's name: where `neusym-server` looks up the packages a workspace names. */
const SERVER_PACKAGE_NAME = '@neusym/server';

/**
 * Verifies that `neusym-server` will actually be able to authenticate at least one Bearer caller.
 * Prevents the silent footgun where `local.profile.json` loads `identity-local-token` with an
 * unset optional `LOCAL_API_TOKEN` and boots with zero valid tokens.
 */
export function assertServerAuthConfigured(input: {
  readonly operatorToken?: string;
  readonly identity?: IdentityDriver;
  readonly identityDriver?: string;
  readonly localApiToken?: string;
}): void {
  const hasOperatorToken = typeof input.operatorToken === 'string' && input.operatorToken.trim().length > 0;
  if (hasOperatorToken) return;
  if (!input.identity) {
    throw new Error(
      'NEUSYM_OPERATOR_TOKEN environment variable must be set (or an identity@1 driver bound in the workspace profile) to start neusym-server.'
    );
  }
  const hasLocalToken = typeof input.localApiToken === 'string' && input.localApiToken.trim().length > 0;
  if (input.identityDriver === LOCAL_TOKEN_DRIVER && !hasLocalToken) {
    throw new Error(
      'NEUSYM_OPERATOR_TOKEN or LOCAL_API_TOKEN must be set when starting neusym-server with @neusym/driver-identity-local-token.'
    );
  }
}

/**
 * The static Bearer tokens `neusym-server` takes from its environment. `NEUSYM_OPERATOR_TOKEN` signs in
 * actor `operator` of tenant `tenantId` with roles `operator`, `approver` and `client`.
 * `NEUSYM_PLATFORM_ADMIN_TOKEN` signs in actor `platform-admin` with role `platform_admin` alone: the
 * routes that act on the whole process (`POST /workers/drain`, `POST /admin/reload`) and nothing else.
 * Without it the operator token holds `platform_admin` too, as a server for one tenant wants; a server
 * several tenants share sets it, so no tenant's operator can drain or reload the others' workspace.
 */
export function staticServerTokens(input: {
  readonly operatorToken?: string;
  readonly platformAdminToken?: string;
  readonly tenantId: string;
}): Readonly<Record<string, ServerPrincipal>> {
  const operatorToken = input.operatorToken?.trim() || undefined;
  const platformAdminToken = input.platformAdminToken?.trim() || undefined;
  if (operatorToken !== undefined && operatorToken === platformAdminToken) {
    throw new Error('NEUSYM_PLATFORM_ADMIN_TOKEN must differ from NEUSYM_OPERATOR_TOKEN.');
  }
  const tokens: Record<string, ServerPrincipal> = {};
  if (operatorToken !== undefined) {
    tokens[operatorToken] = {
      tenantId: input.tenantId,
      actorId: 'operator',
      roles: platformAdminToken === undefined ? ['operator', 'approver', 'client', 'platform_admin'] : ['operator', 'approver', 'client'],
    };
  }
  if (platformAdminToken !== undefined) {
    tokens[platformAdminToken] = { tenantId: input.tenantId, actorId: 'platform-admin', roles: ['platform_admin'] };
  }
  return tokens;
}

/** Validates a parsed webhooks object mapping `:source` names to `WebhookSourceConfig` entries. */
export function normalizeWebhookConfig(
  parsed: unknown,
  defaultTenantId: string
): Readonly<Record<string, WebhookSourceConfig>> {
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Webhooks configuration must be a JSON object keyed by webhook source name.');
  }
  const out: Record<string, WebhookSourceConfig> = {};
  for (const [source, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (source.length === 0 || source.includes('.') || source.includes('/')) {
      throw new Error(`Webhook source "${source}" must be a non-empty path segment without "." or "/".`);
    }
    if (source.startsWith('api:')) {
      throw new Error(`Webhook source "${source}" must not start with "api:", kept for POST /events/ingest callers.`);
    }
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error(`Webhook source "${source}" configuration must be an object.`);
    }
    const cfg = value as Record<string, unknown>;
    if (typeof cfg.producerToken !== 'string' || cfg.producerToken.trim().length === 0) {
      throw new Error(`Webhook source "${source}" requires a non-empty string "producerToken".`);
    }
    const tenantId =
      typeof cfg.tenantId === 'string' && cfg.tenantId.trim().length > 0 ? cfg.tenantId.trim() : defaultTenantId;
    if (cfg.secret !== undefined && (typeof cfg.secret !== 'string' || cfg.secret.trim().length === 0)) {
      throw new Error(`Webhook source "${source}" secret must be a non-empty string when provided.`);
    }
    let workerRole: string | undefined;
    if (cfg.workerRole !== undefined) {
      if (typeof cfg.workerRole !== 'string' || !WORKER_ROLE_RE.test(cfg.workerRole)) {
        throw new Error(
          `Webhook source "${source}" workerRole ${JSON.stringify(cfg.workerRole)} must match ${WORKER_ROLE_RE.source}.`
        );
      }
      workerRole = cfg.workerRole;
    }
    let agentDefId: string | undefined;
    if (cfg.agentDefId !== undefined) {
      if (typeof cfg.agentDefId !== 'string' || cfg.agentDefId.trim().length === 0) {
        throw new Error(`Webhook source "${source}" agentDefId must be a non-empty string when provided.`);
      }
      agentDefId = cfg.agentDefId.trim();
    }
    let agentDefName: string | undefined;
    if (cfg.agentDefName !== undefined) {
      if (typeof cfg.agentDefName !== 'string' || cfg.agentDefName.trim().length === 0) {
        throw new Error(`Webhook source "${source}" agentDefName must be a non-empty string when provided.`);
      }
      if (agentDefId !== undefined) {
        throw new Error(`Webhook source "${source}" names its agent by agentDefId or by agentDefName, not both.`);
      }
      agentDefName = cfg.agentDefName.trim();
    }
    let mode: 'task' | 'event' | undefined;
    if (cfg.mode !== undefined) {
      if (cfg.mode !== 'task' && cfg.mode !== 'event') {
        throw new Error(`Webhook source "${source}" mode must be "task" or "event", got ${JSON.stringify(cfg.mode)}.`);
      }
      mode = cfg.mode;
    }
    out[source] = {
      tenantId,
      producerToken: cfg.producerToken,
      ...(typeof cfg.secret === 'string' ? { secret: cfg.secret } : {}),
      ...(typeof cfg.actorId === 'string' && cfg.actorId.trim().length > 0 ? { actorId: cfg.actorId.trim() } : {}),
      ...(typeof cfg.promptTemplate === 'string' && cfg.promptTemplate.trim().length > 0
        ? { promptTemplate: cfg.promptTemplate }
        : {}),
      ...(workerRole !== undefined ? { workerRole } : {}),
      ...(agentDefId !== undefined ? { agentDefId } : {}),
      ...(agentDefName !== undefined ? { agentDefName } : {}),
      ...(mode !== undefined ? { mode } : {}),
      ...(typeof cfg.defaultEventType === 'string' && cfg.defaultEventType.trim().length > 0
        ? { defaultEventType: cfg.defaultEventType.trim() }
        : {}),
      ...(typeof cfg.intentKeyField === 'string' && cfg.intentKeyField.trim().length > 0
        ? { intentKeyField: cfg.intentKeyField.trim() }
        : {}),
      ...(typeof cfg.eventTimestampField === 'string' && cfg.eventTimestampField.trim().length > 0
        ? { eventTimestampField: cfg.eventTimestampField.trim() }
        : {}),
      ...(typeof cfg.subjectIdField === 'string' && cfg.subjectIdField.trim().length > 0
        ? { subjectIdField: cfg.subjectIdField.trim() }
        : {}),
    };
  }
  return out;
}

/**
 * Parses a JSON object mapping webhook `:source` names to `WebhookSourceConfig` entries.
 * Each entry requires a non-empty `producerToken`, defaults `tenantId` to `defaultTenantId`, and
 * optionally supplies an inline `secret` (if omitted, `identity@1.verifyWebhook` verifies requests).
 */
export function parseWebhookConfig(
  rawJson: string,
  defaultTenantId: string
): Readonly<Record<string, WebhookSourceConfig>> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch (err) {
    throw new Error(`Invalid webhooks JSON configuration: ${err instanceof Error ? err.message : String(err)}`);
  }
  return normalizeWebhookConfig(parsed, defaultTenantId);
}

/** Loads and validates a JSON or YAML webhooks configuration file. */
export function loadWebhookConfigFile(
  filePath: string,
  defaultTenantId: string
): Readonly<Record<string, WebhookSourceConfig>> {
  return normalizeWebhookConfig(readConfigFile<unknown>(resolve(filePath)), defaultTenantId);
}

/** Collects deduplicated tenant ids to seed from repeatable `--seed-tenant` args and `NEUSYM_SEED_TENANTS`. */
export function parseSeedTenants(
  args: readonly string[],
  env: Readonly<Record<string, string | undefined>> = process.env
): readonly string[] | undefined {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--seed-tenant' && args[i + 1]) {
      const t = args[++i]!.trim();
      if (t.length > 0 && !out.includes(t)) out.push(t);
    }
  }
  const envRaw = env.NEUSYM_SEED_TENANTS?.trim();
  if (envRaw) {
    for (const part of envRaw.split(',')) {
      const t = part.trim();
      if (t.length > 0 && !out.includes(t)) out.push(t);
    }
  }
  return out.length > 0 ? out : undefined;
}

const DAY_MS = 86_400_000;

/**
 * The worker loop's queue pruning from `NEUSYM_QUEUE_PRUNE_AFTER_DAYS`: closed jobs (`done`, `dead`)
 * older than that many days (a positive number; fractions allowed) are deleted, once an hour.
 * Unset or blank: never. Anything else throws.
 */
export function parseQueuePruneAfterDays(raw: string | undefined): QueuePruneSettings | undefined {
  const text = raw?.trim();
  if (!text) return undefined;
  const days = /^\d+(?:\.\d+)?$/.test(text) ? Number(text) : Number.NaN;
  if (!Number.isFinite(days) || days <= 0) {
    throw new Error(`NEUSYM_QUEUE_PRUNE_AFTER_DAYS must be a positive number of days, got ${JSON.stringify(raw)}.`);
  }
  return { olderThanMs: Math.round(days * DAY_MS) };
}

/**
 * How long a request that runs a task waits for the run (`syncRunWaitMs`), from
 * `NEUSYM_SYNC_RUN_WAIT_MS`: whole milliseconds, 0 to answer at once. Unset or blank: the server's
 * default. Anything else throws.
 */
export function parseSyncRunWaitMs(raw: string | undefined): number | undefined {
  const text = raw?.trim();
  if (!text) return undefined;
  const ms = /^\d+$/.test(text) ? Number(text) : Number.NaN;
  if (!Number.isSafeInteger(ms)) {
    throw new Error(`NEUSYM_SYNC_RUN_WAIT_MS must be a whole number of milliseconds, got ${JSON.stringify(raw)}.`);
  }
  return ms;
}

/** One line naming what an automatic event delivery reported: each failed handler (the first five), a round limit, the retry. */
export function describeDeliveryIssue(issue: DeliveryIssue): string {
  const parts: string[] = [];
  const failures = issue.report?.failures ?? [];
  for (const f of failures.slice(0, 5)) {
    parts.push(`${f.consumerId} failed on ${f.eventType} #${f.eventSeq} (attempt ${f.attempts}): ${f.message}`);
  }
  if (failures.length > 5) parts.push(`${failures.length - 5} more failures`);
  if (issue.report?.roundLimitReached) parts.push('stopped at the round limit (handlers keep producing events: likely a loop)');
  if (issue.error !== undefined) parts.push('delivery threw');
  const retry = issue.retryInMs !== undefined ? `; retrying in ${issue.retryInMs}ms` : '';
  return `event delivery for tenant "${issue.tenantId}": ${parts.length > 0 ? parts.join('; ') : 'failed'}${retry}`;
}

/**
 * Registers every configured webhook source's producer token on `intake@1` when loaded, in the
 * tenant the source admits into. The configured token is the source's only one (`replace`), so a
 * rotated token ends the old one once every replica runs the new configuration.
 */
export async function registerWebhookProducers(
  kernel: Kernel,
  webhooks: Readonly<Record<string, WebhookSourceConfig>>
): Promise<number> {
  const intake = kernel.getPort<IntakePort>(INTAKE_PORT);
  if (!intake) return 0;
  let count = 0;
  for (const [source, cfg] of Object.entries(webhooks)) {
    const ctx = kernel.createContext({ tenantId: cfg.tenantId, actorId: 'system:webhooks' });
    await intake.registerTrustedProducer(ctx, source, cfg.producerToken, { replace: true });
    count++;
  }
  return count;
}

/**
 * Reports a start that cannot go on, as one line in the server's log format, and exits with 1. In
 * text the message alone, as a terminal wants it; in JSON also the error's name, code and stack.
 */
function failStart(message: string, err?: unknown): never {
  const format = serverLogFormatFrom(process.env.NEUSYM_LOG_FORMAT);
  createServerLogger(format).error(message, format === 'json' ? err : undefined);
  process.exit(1);
}

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

async function main(): Promise<void> {
  // Failures no client sees go to stderr, the rest to stdout: text lines, or JSON with NEUSYM_LOG_FORMAT=json.
  const log = createServerLogger(serverLogFormatFrom(process.env.NEUSYM_LOG_FORMAT));
  const args = process.argv.slice(2);
  const wsDir = args[0];
  if (!wsDir) {
    failStart(
      'Usage: neusym-server <workspace-dir> [--port 3000] [--host 127.0.0.1] [--watch] [--worker-interval-ms 500] [--webhooks path.json|yaml] [--seed-tenant id]...'
    );
  }
  const portIdx = args.indexOf('--port');
  const hostIdx = args.indexOf('--host');
  const intervalIdx = args.indexOf('--worker-interval-ms');
  const webhooksIdx = args.indexOf('--webhooks');
  const watch = args.includes('--watch');
  const seedTenants = parseSeedTenants(args, process.env);
  const port = portIdx >= 0 && args[portIdx + 1] ? Number(args[portIdx + 1]) : 3000;
  const host = hostIdx >= 0 && args[hostIdx + 1] ? args[hostIdx + 1]! : '127.0.0.1';
  const intervalMs =
    intervalIdx >= 0 && args[intervalIdx + 1] && /^\d+$/.test(args[intervalIdx + 1]!)
      ? Number(args[intervalIdx + 1]!)
      : undefined;
  const webhooksFile = webhooksIdx >= 0 ? args[webhooksIdx + 1] : undefined;

  const tenantId = process.env.NEUSYM_TENANT_ID ?? 'default';
  // The static tokens are read before the workspace boots too: a bad pair stops the start with nothing to close.
  const token = process.env.NEUSYM_OPERATOR_TOKEN?.trim();
  let tokens: Readonly<Record<string, ServerPrincipal>>;
  try {
    tokens = staticServerTokens({ operatorToken: token, platformAdminToken: process.env.NEUSYM_PLATFORM_ADMIN_TOKEN, tenantId });
  } catch (err) {
    failStart(messageOf(err), err);
  }

  // Webhook sources are read before the workspace boots: a bad file stops the start with nothing to close.
  let webhooks: Readonly<Record<string, WebhookSourceConfig>> | undefined;
  const envWebhooksJson = process.env.NEUSYM_WEBHOOKS_JSON?.trim();
  if (webhooksFile !== undefined || envWebhooksJson) {
    try {
      webhooks =
        webhooksFile !== undefined
          ? loadWebhookConfigFile(webhooksFile, tenantId)
          : parseWebhookConfig(envWebhooksJson!, tenantId);
    } catch (err) {
      failStart(messageOf(err), err);
    }
  }

  let pruneCompleted: QueuePruneSettings | undefined;
  let syncRunWaitMs: number | undefined;
  try {
    pruneCompleted = parseQueuePruneAfterDays(process.env.NEUSYM_QUEUE_PRUNE_AFTER_DAYS);
    syncRunWaitMs = parseSyncRunWaitMs(process.env.NEUSYM_SYNC_RUN_WAIT_MS);
  } catch (err) {
    failStart(messageOf(err), err);
  }

  // Native TLS: both files or neither. They are read again on SIGHUP, so a renewed certificate is
  // served without a restart.
  const tlsCertFile = process.env.NEUSYM_TLS_CERT_FILE?.trim() || undefined;
  const tlsKeyFile = process.env.NEUSYM_TLS_KEY_FILE?.trim() || undefined;
  if ((tlsCertFile === undefined) !== (tlsKeyFile === undefined)) {
    failStart('NEUSYM_TLS_CERT_FILE and NEUSYM_TLS_KEY_FILE must be set together.');
  }
  const readTls = () => (tlsCertFile && tlsKeyFile ? { cert: readFileSync(tlsCertFile), key: readFileSync(tlsKeyFile) } : undefined);
  let tls: ReturnType<typeof readTls>;
  try {
    tls = readTls();
  } catch (err) {
    failStart(`Cannot read the TLS certificate or key: ${messageOf(err)}`, err);
  }

  // Packages the workspace names are also looked up from this package's own folder, which finds
  // them in a checkout and wherever npm installed them beside or under it.
  const fallbackRoot = packageRoot(import.meta.url, SERVER_PACKAGE_NAME);
  // Each generation's domain seeds, for tenants the server meets after boot (onboarding).
  const seedsOf = new WeakMap<Kernel, ResolvedDomainSeeds>();
  // Every generation of the workspace (the first, and each one `POST /admin/reload` or SIGHUP boots)
  // opens the same way and gets the webhook producers registered.
  const supervisor = new KernelSupervisor({
    openWorkspace: async () => {
      const opened = await openServerWorkspace(resolve(wsDir), {
        fallbackRoot,
        ...(seedTenants !== undefined ? { seedTenants } : {}),
        onDeliveryIssue: (issue) => log.error(describeDeliveryIssue(issue), issue.error, { tenantId: issue.tenantId }),
        // The CLI notifier's notices (alerts, approvals asked for, reviews waiting for arbitration)
        // have no other way out of this process.
        onNoticeLine: (line) => log.info(`notice ${line}`),
        // Seeds only add at start: one line says when the store holds something other than the files.
        seedDrift: {
          onDrift: (comparison) =>
            log.info(`${summarizeSeedDrift(comparison)} (neusym seeds status shows them)`, {
              tenantId: comparison.tenantId,
              seedDrift: comparison.drift,
            }),
          onError: (tenantId, err) => log.error('comparing the seeds with the store failed', err, { tenantId }),
        },
      });
      if (webhooks !== undefined) {
        try {
          await registerWebhookProducers(opened.kernel, webhooks);
        } catch (err) {
          await opened.close().catch(() => undefined);
          throw err;
        }
      }
      seedsOf.set(opened.kernel, opened.seeds);
      return opened;
    },
    onRetireError: (err, generation) =>
      log.error(`retired workspace generation ${generation} failed to close`, err, { generation }),
  });
  const ws = await supervisor.start();

  const identity = ws.kernel.getPort<IdentityDriver>(IDENTITY_PORT);
  try {
    assertServerAuthConfigured({
      operatorToken: token,
      identity,
      identityDriver: ws.identityDriver,
      localApiToken: process.env.LOCAL_API_TOKEN,
    });
  } catch (err) {
    await supervisor.close();
    failStart(messageOf(err), err);
  }

  const reloadWorkspace = async () => {
    try {
      const outcome = await supervisor.reload();
      log.info(`neusym-server reloaded the workspace: generation ${outcome.generation} (level: ${outcome.level})`, {
        generation: outcome.generation,
      });
      return outcome;
    } catch (err) {
      log.error('workspace reload failed; the previous generation keeps serving', err);
      throw err;
    }
  };

  const trustedProxies = (process.env.NEUSYM_TRUSTED_PROXIES ?? '')
    .split(',')
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
  const srv = createOperatorServer({
    kernel: ws.kernel,
    workspace: supervisor,
    reloadWorkspace,
    domainSeeds: (kernel) => seedsOf.get(kernel),
    tokens,
    clock: ws.clock,
    ids: ws.ids,
    queueRoles: ws.queueRoles,
    ...(syncRunWaitMs !== undefined ? { syncRunWaitMs } : {}),
    ...(webhooks !== undefined ? { webhooks } : {}),
    ...(tls !== undefined ? { tls } : {}),
    onInternalError: (err, request) =>
      log.error(`${request.method} ${request.path} failed with 500`, err, {
        method: request.method,
        path: request.path,
        requestId: request.requestId,
        traceId: request.traceId,
      }),
    // An access log line per request, with NEUSYM_ACCESS_LOG=1.
    ...(accessLogFrom(process.env.NEUSYM_ACCESS_LOG)
      ? {
          onRequestFinished: (request: ServerRequestRecord) =>
            log.info('request', {
              method: request.method,
              path: request.path,
              status: request.status,
              route: request.route,
              durationMs: request.durationMs,
              requestId: request.requestId,
              traceId: request.traceId,
              tenantId: request.tenantId,
              aborted: request.aborted,
            }),
        }
      : {}),
    ...(process.env.NEUSYM_METRICS_TOKEN?.trim() ? { metricsToken: process.env.NEUSYM_METRICS_TOKEN.trim() } : {}),
    ...(trustedProxies.length > 0 ? { trustedProxies } : {}),
    onReadinessChange: (ready, failures) =>
      ready
        ? log.info('readiness: ready')
        : log.error(`readiness: not ready: ${failures.map((f) => `${f.check} ${f.code}: ${f.message}`).join('; ')}`, undefined, {
            failing: failures.map((f) => f.check).join(','),
          }),
    ...(watch
      ? {
          workerLoop: {
            enabled: true,
            ...(intervalMs !== undefined ? { intervalMs } : {}),
            // The tenants the workspace was seeded for are swept from the start.
            ...(seedTenants !== undefined ? { tenantIds: seedTenants } : {}),
            ...(pruneCompleted !== undefined ? { pruneCompleted } : {}),
            onError: (err: unknown) => log.error('worker tick failed', err),
          },
        }
      : {}),
  });
  let bound: { readonly url: string };
  try {
    bound = await srv.listen(port, host);
  } catch (err) {
    await supervisor.close();
    throw err;
  }
  log.info(`neusym-server listening on ${bound.url} (level: ${ws.level})`, { url: bound.url, level: ws.level });
  if (pruneCompleted !== undefined && !watch) {
    log.info('NEUSYM_QUEUE_PRUNE_AFTER_DAYS is set, but only the --watch worker loop prunes the queue');
  }

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    await srv.close();
    await supervisor.close();
    process.exit(0);
  };
  process.once('SIGINT', () => void shutdown());
  process.once('SIGTERM', () => void shutdown());
  // SIGHUP reloads the workspace in place, as POST /admin/reload does, and the TLS files.
  process.on('SIGHUP', () => {
    if (shuttingDown) return;
    if (tls !== undefined) {
      try {
        srv.setTls(readTls()!);
        log.info('neusym-server reloaded its TLS certificate');
      } catch (err) {
        log.error('TLS certificate reload failed; the previous one keeps serving', err);
      }
    }
    void reloadWorkspace().catch(() => undefined);
  });
}

const isEntrypoint =
  process.argv[1] !== undefined &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
if (isEntrypoint) {
  void main().catch((err) => failStart(messageOf(err), err));
}
