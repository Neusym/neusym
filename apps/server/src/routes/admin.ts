import { AUDIT_PORT, type AuditPort } from '@neusym/contract-audit';
import {
  OPERATIONS_PORT,
  type OperationsPort,
  type OperationStatus,
  type ReconcileOperationInput,
} from '@neusym/contract-operations';
import { QUEUE_PORT, type QueueDriver } from '@neusym/contract-queue';
import { SAGA_PORT, type SagaPort, type SagaStatus } from '@neusym/contract-saga';
import { WORKER_ROLE_RE } from '@neusym/contract-tasks';
import { TIMERS_PORT, type TimersPort } from '@neusym/contract-timers';
import { readTaskQueueDepths, WORKERS_PORT, type WorkersPort } from '@neusym/contract-workers';
import type { AuditVerifyResponse, OperationListResponse } from '@neusym/lib-server-protocol';
import {
  collectWaitingSnapshot,
  isRetentionTarget,
  pruneRetention,
  RETENTION_TARGETS,
  type RetentionTarget,
  RetentionTargetUnavailableError,
} from '@neusym/operator';
import { HttpError, parseJsonBody, readRawBody, sendJson } from '../http.js';
import type { RouteHandlers, RouteScope } from './scope.js';

/**
 * The routes that act on the process and the tenant's background work: workers, `UNKNOWN`
 * operations, the audit chain, sagas, retention, what waits on a person, and workspace reload.
 */
export function createAdminRoutes(scope: RouteScope) {
  const { options, kernel, maxBodyBytes, makeContext, useKernel } = scope;
  return {
    'workers.drain': async ({ req, res }) => {
      const workers = kernel.getPort<WorkersPort>(WORKERS_PORT);
      if (!workers?.drain) {
        throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${WORKERS_PORT}" with drain is not loaded.`);
      }
      const raw = await readRawBody(req, maxBodyBytes);
      const body = raw.trim().length > 0 ? parseJsonBody(raw) : {};
      const timeoutMs =
        typeof body.timeoutMs === 'number' && Number.isFinite(body.timeoutMs) && body.timeoutMs >= 0
          ? Math.floor(body.timeoutMs)
          : undefined;
      const result = await workers.drain(timeoutMs !== undefined ? { timeoutMs } : undefined);
      sendJson(res, 200, result);
      return;
    },

    'workers.run_pending': async ({ principal, res }) => {
      const workers = kernel.getPort<WorkersPort>(WORKERS_PORT);
      if (!workers) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${WORKERS_PORT}" is not loaded.`);
      // Strictly scoped to the authenticated operator's tenant so one tenant never triggers timers
      // or leases jobs belonging to another tenant.
      await kernel.settleEvents();
      await kernel.drainEvents(principal.tenantId);
      const timers = kernel.getPort<TimersPort>(TIMERS_PORT);
      const fired = timers ? await timers.fireDue({ tenantId: principal.tenantId }) : undefined;
      if (fired && fired.leased > 0) {
        await kernel.settleEvents();
        await kernel.drainEvents(principal.tenantId);
      }
      const summary = await workers.runPending({ tenantId: principal.tenantId });
      await kernel.settleEvents();
      const tenantOutcomes = summary.outcomes.filter((o) => o.tenantId === principal.tenantId);
      sendJson(res, 200, {
        summary: {
          leased: tenantOutcomes.length,
          outcomes: tenantOutcomes,
        },
        ...(fired
          ? { timers: { outcomes: fired.outcomes.filter((o) => o.tenantId === principal.tenantId) } }
          : {}),
      });
      return;
    },

    'operations.list': async ({ principal, req, res, parsedUrl }) => {
      const operations = kernel.getPort<OperationsPort>(OPERATIONS_PORT);
      if (!operations) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${OPERATIONS_PORT}" is not loaded.`);
      const ctx = makeContext(principal, req);
      const status = parsedUrl.searchParams.get('status') as OperationStatus | null;
      const taskId = parsedUrl.searchParams.get('taskId');
      const list = await operations.listOperations(ctx, {
        ...(status ? { status } : {}),
        ...(taskId ? { taskId } : {}),
      });
      sendJson(res, 200, { operations: list } satisfies OperationListResponse);
      return;
    },

    'operations.sweep_unknown': async ({ principal, req, res }) => {
      const operations = kernel.getPort<OperationsPort>(OPERATIONS_PORT);
      if (!operations?.sweepUnknown) {
        throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${OPERATIONS_PORT}" with sweepUnknown is not loaded.`);
      }
      const raw = await readRawBody(req, maxBodyBytes);
      const body = raw.trim().length > 0 ? parseJsonBody(raw) : {};
      const limit = typeof body.limit === 'number' && Number.isInteger(body.limit) && body.limit > 0 ? body.limit : undefined;
      const ctx = makeContext(principal, req);
      const result = await operations.sweepUnknown(ctx, limit !== undefined ? { limit } : undefined);
      await kernel.settleEvents();
      sendJson(res, 200, result);
      return;
    },

    'operations.reconcile': async ({ principal, req, res, params }) => {
      const operations = kernel.getPort<OperationsPort>(OPERATIONS_PORT);
      if (!operations) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${OPERATIONS_PORT}" is not loaded.`);
      const body = parseJsonBody(await readRawBody(req, maxBodyBytes));
      const input: ReconcileOperationInput = {
        status: body.status as 'CONFIRMED' | 'REJECTED',
        ...(body.result !== undefined && typeof body.result === 'object' && body.result !== null
          ? { result: body.result as Readonly<Record<string, unknown>> }
          : {}),
        ...(typeof body.errorCode === 'string' ? { errorCode: body.errorCode } : {}),
        ...(typeof body.errorMessage === 'string' ? { errorMessage: body.errorMessage } : {}),
        ...(typeof body.note === 'string' ? { note: body.note } : {}),
      };
      const ctx = makeContext(principal, req);
      const operation = await operations.reconcileOperation(ctx, params.opKey!, input);
      await kernel.settleEvents();
      sendJson(res, 200, { operation });
      return;
    },

    'audit.verify': async ({ principal, req, res, parsedUrl }) => {
      const audit = kernel.getPort<AuditPort>(AUDIT_PORT);
      if (!audit) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${AUDIT_PORT}" is not loaded.`);
      const ctx = makeContext(principal, req);
      // review #95: `?anchor=<seq>:<hash>` (repeatable) names heads the caller kept outside the store.
      const anchors = parsedUrl.searchParams.getAll('anchor').map((raw) => {
        const match = /^([1-9]\d{0,15}):([0-9a-f]{64})$/.exec(raw);
        if (!match) throw new HttpError(400, 'INVALID_ANCHOR', 'An anchor is "<seq>:<64 hex digits>".');
        return { tenantId: principal.tenantId, seq: Number(match[1]), hash: match[2]! };
      });
      const verification = await audit.verifyChain(ctx, anchors.length > 0 ? { anchors } : undefined);
      sendJson(res, 200, { verification, auditChainVerified: verification.valid } satisfies AuditVerifyResponse);
      return;
    },

    'audit.anchor': async ({ principal, req, res }) => {
      const audit = kernel.getPort<AuditPort>(AUDIT_PORT);
      if (!audit) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${AUDIT_PORT}" is not loaded.`);
      const anchor = await audit.getAnchor(makeContext(principal, req));
      sendJson(res, 200, { anchor: anchor ?? null });
      return;
    },

    'audit.list': async ({ principal, req, res, parsedUrl }) => {
      const audit = kernel.getPort<AuditPort>(AUDIT_PORT);
      if (!audit) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${AUDIT_PORT}" is not loaded.`);
      const ctx = makeContext(principal, req);
      const taskId = parsedUrl.searchParams.get('taskId');
      const eventType = parsedUrl.searchParams.get('eventType');
      const limitRaw = parsedUrl.searchParams.get('limit');
      const entries = await audit.listEntries(ctx, {
        ...(taskId ? { taskId } : {}),
        ...(eventType ? { eventType } : {}),
        ...(limitRaw && /^\d+$/.test(limitRaw) ? { limit: Number(limitRaw) } : {}),
      });
      sendJson(res, 200, { entries });
      return;
    },

    'workers.queues': async ({ principal, res, parsedUrl }) => {
      // Per-role queues (plan Step 1.3): a task whose role no workspace serves waits on its queue
      // for good. The depths are the caller's tenant's only.
      const queue = kernel.getPort<QueueDriver>(QUEUE_PORT);
      if (!queue) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${QUEUE_PORT}" is not loaded.`);
      const asked = parsedUrl.searchParams.getAll('role');
      const bad = asked.find((role) => !WORKER_ROLE_RE.test(role));
      if (bad !== undefined) {
        throw new HttpError(400, 'INVALID_WORKER_ROLE', `Role ${JSON.stringify(bad)} must match ${WORKER_ROLE_RE.source}.`);
      }
      const queues = await readTaskQueueDepths(queue, principal.tenantId, [...(options.queueRoles ?? []), ...asked]);
      sendJson(res, 200, { tenantId: principal.tenantId, queues });
      return;
    },

    'waiting.list': async ({ principal, req, res }) => {
      const ctx = makeContext(principal, req);
      const snapshot = await collectWaitingSnapshot(kernel, ctx);
      sendJson(res, 200, snapshot);
      return;
    },

    // saga@1
    'sagas.list': async ({ principal, req, res, parsedUrl }) => {
      const sagaPort = kernel.getPort<SagaPort>(SAGA_PORT);
      if (!sagaPort) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${SAGA_PORT}" is not loaded.`);
      const statusRaw = parsedUrl.searchParams.get('status')?.trim();
      const status: SagaStatus | undefined =
        statusRaw === 'active' ||
        statusRaw === 'completed' ||
        statusRaw === 'compensating' ||
        statusRaw === 'compensated' ||
        statusRaw === 'needs_reconciliation' ||
        statusRaw === 'compensation_failed'
          ? statusRaw
          : undefined;
      const rootTaskId = parsedUrl.searchParams.get('rootTaskId')?.trim() || undefined;
      const sagas = await sagaPort.listSagas(makeContext(principal, req), {
        ...(status !== undefined ? { status } : {}),
        ...(rootTaskId !== undefined ? { rootTaskId } : {}),
      });
      sendJson(res, 200, { sagas });
      return;
    },

    'sagas.get': async ({ principal, req, res, params }) => {
      const sagaPort = kernel.getPort<SagaPort>(SAGA_PORT);
      if (!sagaPort) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${SAGA_PORT}" is not loaded.`);
      const loaded = await sagaPort.getSaga(makeContext(principal, req), params.id!);
      if (!loaded) throw new HttpError(404, 'SAGA_NOT_FOUND', `Saga "${params.id!}" not found.`);
      sendJson(res, 200, loaded);
      return;
    },

    'sagas.resume_stalled': async ({ principal, req, res }) => {
      const sagaPort = kernel.getPort<SagaPort>(SAGA_PORT);
      if (!sagaPort?.resumeStalledCompensations) {
        throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${SAGA_PORT}" with resumeStalledCompensations is not loaded.`);
      }
      const raw = await readRawBody(req, maxBodyBytes);
      const body = raw.trim().length > 0 ? parseJsonBody(raw) : {};
      const limit = typeof body.limit === 'number' && Number.isInteger(body.limit) && body.limit > 0 ? body.limit : undefined;
      const result = await sagaPort.resumeStalledCompensations(
        makeContext(principal, req),
        limit !== undefined ? { limit } : undefined
      );
      await kernel.settleEvents();
      sendJson(res, 200, result);
      return;
    },

    'sagas.compensate': async ({ principal, req, res, params }) => {
      const sagaPort = kernel.getPort<SagaPort>(SAGA_PORT);
      if (!sagaPort) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${SAGA_PORT}" is not loaded.`);
      const raw = await readRawBody(req, maxBodyBytes);
      const body = raw.trim().length > 0 ? parseJsonBody(raw) : {};
      const reason = typeof body.reason === 'string' && body.reason.trim().length > 0 ? body.reason.trim() : undefined;
      const result = await sagaPort.compensateSaga(
        makeContext(principal, req),
        params.id!,
        reason !== undefined ? { reason } : undefined
      );
      await kernel.settleEvents();
      sendJson(res, 200, result);
      return;
    },

    'retention.prune': async ({ principal, req, res }) => {
      const body = parseJsonBody(await readRawBody(req, maxBodyBytes));
      const hasDays = body.olderThanDays !== undefined;
      const hasBefore = body.beforeIso !== undefined;
      if (hasDays && hasBefore) {
        throw new HttpError(400, 'INVALID_RETENTION', 'Provide either "olderThanDays" or "beforeIso", not both.');
      }
      if (!hasDays && !hasBefore) {
        throw new HttpError(400, 'INVALID_RETENTION', 'Field "olderThanDays" or "beforeIso" is required.');
      }
      const ctx = makeContext(principal, req);
      let beforeIso: string;
      if (hasBefore) {
        if (typeof body.beforeIso !== 'string' || !Number.isFinite(Date.parse(body.beforeIso))) {
          throw new HttpError(400, 'INVALID_RETENTION', 'Field "beforeIso" must be a valid ISO-8601 timestamp.');
        }
        beforeIso = new Date(Date.parse(body.beforeIso)).toISOString();
      } else {
        if (typeof body.olderThanDays !== 'number' || !Number.isFinite(body.olderThanDays) || body.olderThanDays < 0) {
          throw new HttpError(400, 'INVALID_RETENTION', 'Field "olderThanDays" must be a non-negative finite number.');
        }
        beforeIso = new Date(ctx.nowMs() - body.olderThanDays * 24 * 60 * 60 * 1000).toISOString();
      }

      let targets: RetentionTarget[] | undefined;
      if (body.targets !== undefined) {
        if (!Array.isArray(body.targets) || body.targets.length === 0 || !body.targets.every(isRetentionTarget)) {
          throw new HttpError(
            400,
            'INVALID_RETENTION',
            `Field "targets" must be a non-empty array of ${RETENTION_TARGETS.join(', ')}.`
          );
        }
        targets = body.targets;
      }
      try {
        sendJson(res, 200, await pruneRetention(kernel, ctx, { beforeIso, ...(targets ? { targets } : {}) }));
      } catch (err) {
        if (err instanceof RetentionTargetUnavailableError) throw new HttpError(503, 'PORT_UNAVAILABLE', err.message);
        throw err;
      }
      return;
    },

    'admin.reload': async ({ res }) => {
      if (!options.reloadWorkspace) {
        throw new HttpError(501, 'RELOAD_NOT_CONFIGURED', 'Workspace hot-reload is not configured on this server.');
      }
      try {
        const outcome = await options.reloadWorkspace();
        useKernel(outcome.kernel);
        sendJson(res, 200, {
          reloaded: true,
          generation: outcome.generation,
          level: outcome.level,
          kits: outcome.kits,
        });
        return;
      } catch {
        // The cause names files, packages or a driver's error: it goes to the host's log (neusym-server
        // logs it in `reloadWorkspace`), never to the client.
        throw new HttpError(
          400,
          'RELOAD_FAILED',
          'Workspace hot-reload failed cleanly; previous generation remains active.'
        );
      }
    },
  } satisfies RouteHandlers;
}
