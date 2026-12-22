import { isNoticeKind, NOTIFIER_PORT } from '@neusym/contract-notifier';
import {
  acknowledgeKeptNotice,
  isNoticeStatus,
  listKeptNotices,
  NOTICE_STATUSES,
  NoticesUnavailableError,
} from '@neusym/operator';
import { HttpError, sendJson } from '../http.js';
import type { RouteHandlers, RouteScope } from './scope.js';

/**
 * The tenant's notices, for an operator: they are served only through a notifier whose inbox
 * outlives the process (`durable`, such as `notifier-file`). One kept in this process's memory
 * (`notifier-cli`) would show the notices of whichever process answered and lose them at restart,
 * so the routes say so instead (`501 NOTICES_NOT_KEPT`).
 */
export function createNoticeRoutes(scope: RouteScope) {
  const { kernel } = scope;

  const unavailable = (err: unknown): unknown => {
    if (!(err instanceof NoticesUnavailableError)) return err;
    if (err.code === 'NOTIFIER_NOT_LOADED') return new HttpError(503, 'PORT_UNAVAILABLE', `Port "${NOTIFIER_PORT}" is not loaded.`);
    return new HttpError(501, 'NOTICES_NOT_KEPT', err.message);
  };

  return {
    'notices.list': async ({ principal, res, parsedUrl }) => {
      const status = parsedUrl.searchParams.get('status')?.trim() || undefined;
      if (status !== undefined && !isNoticeStatus(status)) {
        throw new HttpError(400, 'INVALID_NOTICE_FILTER', `Notice status must be ${NOTICE_STATUSES.join(' or ')}, got "${status}".`);
      }
      const kind = parsedUrl.searchParams.get('kind')?.trim() || undefined;
      if (kind !== undefined && !isNoticeKind(kind)) {
        throw new HttpError(400, 'INVALID_NOTICE_FILTER', `Unknown notice kind "${kind}".`);
      }
      try {
        const notices = await listKeptNotices(kernel, principal.tenantId, {
          ...(status !== undefined ? { status } : {}),
          ...(kind !== undefined ? { kind } : {}),
        });
        sendJson(res, 200, { notices });
      } catch (err) {
        throw unavailable(err);
      }
      return;
    },

    'notices.ack': async ({ principal, res, params }) => {
      const noticeId = params.id!;
      let result: Awaited<ReturnType<typeof acknowledgeKeptNotice>>;
      try {
        result = await acknowledgeKeptNotice(kernel, principal.tenantId, noticeId);
      } catch (err) {
        throw unavailable(err);
      }
      if (result.outcome === 'not_found') throw new HttpError(404, 'NOTICE_NOT_FOUND', `Notice "${noticeId}" was not found.`);
      if (result.outcome === 'already_acknowledged') {
        throw new HttpError(409, 'NOTICE_ALREADY_ACKNOWLEDGED', `Notice "${noticeId}" was already acknowledged.`);
      }
      sendJson(res, 200, { notice: result.notice });
      return;
    },
  } satisfies RouteHandlers;
}
