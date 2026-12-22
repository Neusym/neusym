import { ADMISSION_PORT, type AdmissionPort, type AdmissionStatus } from '@neusym/contract-admission';
import { HttpError, parseJsonBody, readRawBody, sendJson } from '../http.js';
import type { RouteHandlers, RouteScope } from './scope.js';

const ADMISSION_STATUSES: readonly AdmissionStatus[] = ['waiting', 'started', 'finished', 'refused', 'cancelled'];

/**
 * The admission queue, for an operator: list it, release work a held source submitted, cancel work.
 * Release and cancel are the principal's own acts (`releasedBy`, `cancelledBy`); no field of the body
 * names who acts.
 */
export function createAdmissionRoutes(scope: RouteScope) {
  const { kernel, makeContext, maxBodyBytes } = scope;
  const port = (): AdmissionPort => {
    const admission = kernel.getPort<AdmissionPort>(ADMISSION_PORT);
    if (!admission) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${ADMISSION_PORT}" is not loaded.`);
    return admission;
  };
  const reasonOf = async (req: Parameters<typeof readRawBody>[0]): Promise<string | undefined> => {
    const raw = await readRawBody(req, maxBodyBytes);
    if (raw.length === 0) return undefined;
    const body = parseJsonBody(raw);
    if (body.reason !== undefined && typeof body.reason !== 'string') {
      throw new HttpError(400, 'INVALID_ADMISSION', 'Field "reason" must be a string.');
    }
    return typeof body.reason === 'string' ? body.reason : undefined;
  };

  return {
    'admission.list': async ({ principal, req, res, parsedUrl }) => {
      const status = parsedUrl.searchParams.get('status')?.trim() || undefined;
      if (status !== undefined && !ADMISSION_STATUSES.includes(status as AdmissionStatus)) {
        throw new HttpError(400, 'INVALID_ADMISSION', `Admission status must be one of ${ADMISSION_STATUSES.join(', ')}, got "${status}".`);
      }
      const group = parsedUrl.searchParams.get('group')?.trim() || undefined;
      const admissions = await port().listAdmissions(makeContext(principal, req), {
        ...(status !== undefined ? { status: status as AdmissionStatus } : {}),
        ...(group !== undefined ? { group } : {}),
      });
      sendJson(res, 200, { admissions });
      return;
    },

    'admission.release': async ({ principal, req, res, params }) => {
      const reason = await reasonOf(req);
      const admission = await port().releaseAdmission(makeContext(principal, req), params.id!, reason !== undefined ? { reason } : {});
      await kernel.settleEvents();
      sendJson(res, 200, { admission });
      return;
    },

    'admission.cancel': async ({ principal, req, res, params }) => {
      const reason = await reasonOf(req);
      const admission = await port().cancelAdmission(makeContext(principal, req), params.id!, reason !== undefined ? { reason } : {});
      await kernel.settleEvents();
      sendJson(res, 200, { admission });
      return;
    },
  } satisfies RouteHandlers;
}
