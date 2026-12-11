import {
  HARNESS_REFINEMENT_PORT,
  HARNESS_LAYER_KINDS,
  type HarnessRefinementPort,
  type HarnessLayerKind,
  type RefinementScope,
  type RefinementStatus,
} from '@neusym/contract-harness-refinement';
import { HttpError, parseBoundedIntParam, parseJsonBody, readRawBody, sendJson } from '../http.js';
import type { RouteHandlers, RouteScope } from './scope.js';

const VALID_SCOPES: ReadonlySet<RefinementScope> = new Set(['session', 'global']);
const VALID_STATUSES: ReadonlySet<RefinementStatus> = new Set([
  'queued',
  'applied',
  'proposed',
  'skipped',
  'reverted',
  'failed',
]);
const VALID_LAYERS: ReadonlySet<HarnessLayerKind> = new Set(HARNESS_LAYER_KINDS);

function requirePort(scope: RouteScope): HarnessRefinementPort {
  const port = scope.kernel.getPort<HarnessRefinementPort>(HARNESS_REFINEMENT_PORT);
  if (!port) {
    throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${HARNESS_REFINEMENT_PORT}" is not loaded.`);
  }
  return port;
}

/** Routes for `harness-refinement@1`: list/inspect/request/rollback refinements, components, and session notes. */
export function createHarnessRefinementRoutes(scope: RouteScope) {
  const { maxBodyBytes, makeContext } = scope;
  return {
    'refinements.list': async ({ principal, req, res, parsedUrl }) => {
      const ch = requirePort(scope);
      const scopeRaw = parsedUrl.searchParams.get('scope')?.trim();
      if (scopeRaw && !VALID_SCOPES.has(scopeRaw as RefinementScope)) {
        throw new HttpError(400, 'INVALID_URL', `Invalid scope "${scopeRaw}".`);
      }
      const statusRaw = parsedUrl.searchParams.get('status')?.trim();
      if (statusRaw && !VALID_STATUSES.has(statusRaw as RefinementStatus)) {
        throw new HttpError(400, 'INVALID_URL', `Invalid status "${statusRaw}".`);
      }
      const layerRaw = parsedUrl.searchParams.get('layer')?.trim();
      if (layerRaw && !VALID_LAYERS.has(layerRaw as HarnessLayerKind)) {
        throw new HttpError(400, 'INVALID_URL', `Invalid layer "${layerRaw}".`);
      }
      const sessionId = parsedUrl.searchParams.get('sessionId')?.trim() || undefined;
      const limit = parseBoundedIntParam(parsedUrl.searchParams.get('limit'), 'limit', 1, 200) ?? 50;
      const refinements = await ch.listRefinements(makeContext(principal, req), {
        ...(scopeRaw ? { scope: scopeRaw as RefinementScope } : {}),
        ...(statusRaw ? { status: statusRaw as RefinementStatus } : {}),
        ...(layerRaw ? { layer: layerRaw as HarnessLayerKind } : {}),
        ...(sessionId !== undefined ? { sessionId } : {}),
        limit,
      });
      sendJson(res, 200, { refinements });
    },

    'refinements.request': async ({ principal, req, res }) => {
      const ch = requirePort(scope);
      const raw = await readRawBody(req, maxBodyBytes);
      const body = parseJsonBody(raw);
      const refineScope = body.scope;
      if (typeof refineScope !== 'string' || !VALID_SCOPES.has(refineScope as RefinementScope)) {
        throw new HttpError(400, 'INVALID_REFINEMENT', 'POST /refinements requires scope ("session" or "global").');
      }
      const targetLayer =
        typeof body.targetLayer === 'string' && VALID_LAYERS.has(body.targetLayer as HarnessLayerKind)
          ? (body.targetLayer as HarnessLayerKind)
          : undefined;
      if (body.targetLayer !== undefined && targetLayer === undefined) {
        throw new HttpError(400, 'INVALID_REFINEMENT', `Invalid targetLayer "${String(body.targetLayer)}".`);
      }
      const runIds = Array.isArray(body.runIds) ? body.runIds.map(String) : undefined;
      const defectIds = Array.isArray(body.defectIds) ? body.defectIds.map(String) : undefined;
      const rawNote = body.proposedNote as Record<string, unknown> | undefined;
      const proposedNote =
        rawNote &&
        typeof rawNote === 'object' &&
        typeof rawNote.key === 'string' &&
        typeof rawNote.title === 'string' &&
        typeof rawNote.content === 'string'
          ? {
              key: rawNote.key,
              title: rawNote.title,
              content: rawNote.content,
              ...(typeof rawNote.ttlMs === 'number' ? { ttlMs: rawNote.ttlMs } : {}),
            }
          : undefined;
      const refinement = await ch.requestRefinement(makeContext(principal, req), {
        scope: refineScope as RefinementScope,
        ...(typeof body.sessionId === 'string' ? { sessionId: body.sessionId } : {}),
        ...(targetLayer !== undefined ? { targetLayer } : {}),
        ...(typeof body.targetKey === 'string' ? { targetKey: body.targetKey } : {}),
        ...(typeof body.agentDefName === 'string' ? { agentDefName: body.agentDefName } : {}),
        ...(runIds !== undefined ? { runIds } : {}),
        ...(defectIds !== undefined ? { defectIds } : {}),
        ...(typeof body.reason === 'string' ? { reason: body.reason } : {}),
        ...(proposedNote !== undefined ? { proposedNote } : {}),
        triggerKind: 'manual',
      });
      await scope.kernel.settleEvents();
      sendJson(res, 202, { refinement });
    },

    'refinements.components.list': async ({ principal, req, res, parsedUrl }) => {
      const ch = requirePort(scope);
      const layerRaw = parsedUrl.searchParams.get('layer')?.trim();
      if (layerRaw && !VALID_LAYERS.has(layerRaw as HarnessLayerKind)) {
        throw new HttpError(400, 'INVALID_URL', `Invalid layer "${layerRaw}".`);
      }
      const sessionId = parsedUrl.searchParams.get('sessionId')?.trim() || undefined;
      const activeOnly = parsedUrl.searchParams.get('activeOnly') === 'true';
      const limit = parseBoundedIntParam(parsedUrl.searchParams.get('limit'), 'limit', 1, 200) ?? 100;
      const components = await ch.listComponents(makeContext(principal, req), {
        ...(layerRaw ? { layer: layerRaw as HarnessLayerKind } : {}),
        ...(sessionId !== undefined ? { sessionId } : {}),
        ...(activeOnly ? { activeOnly: true } : {}),
        limit,
      });
      sendJson(res, 200, { components });
    },

    'refinements.notes.list': async ({ principal, req, res, parsedUrl }) => {
      const ch = requirePort(scope);
      const sessionId = parsedUrl.searchParams.get('sessionId')?.trim() || undefined;
      const key = parsedUrl.searchParams.get('key')?.trim() || undefined;
      const activeOnly = parsedUrl.searchParams.get('activeOnly') !== 'false';
      const includeExpired = parsedUrl.searchParams.get('includeExpired') === 'true';
      const limit = parseBoundedIntParam(parsedUrl.searchParams.get('limit'), 'limit', 1, 200) ?? 100;
      const notes = await ch.listPromptNotes(makeContext(principal, req), {
        ...(sessionId !== undefined ? { sessionId } : {}),
        ...(key !== undefined ? { key } : {}),
        activeOnly,
        includeExpired,
        limit,
      });
      sendJson(res, 200, { notes });
    },

    'refinements.sessions.purge': async ({ principal, req, res, params }) => {
      const ch = requirePort(scope);
      if (!ch.purgeSessionOverlays) {
        throw new HttpError(503, 'PORT_UNAVAILABLE', 'Provider does not implement purgeSessionOverlays.');
      }
      const raw = await readRawBody(req, maxBodyBytes);
      const body = raw.length > 0 ? parseJsonBody(raw) : {};
      const reason = typeof body.reason === 'string' && body.reason.trim().length > 0 ? body.reason.trim() : undefined;
      const result = await ch.purgeSessionOverlays(makeContext(principal, req), params.id!, reason);
      await scope.kernel.settleEvents();
      sendJson(res, 200, result);
    },

    'refinements.get': async ({ principal, req, res, params }) => {
      const ch = requirePort(scope);
      const refinement = await ch.getRefinement(makeContext(principal, req), params.id!);
      if (!refinement) {
        throw new HttpError(404, 'HARNESS_REFINEMENT_NOT_FOUND', `Refinement "${params.id}" was not found.`);
      }
      sendJson(res, 200, { refinement });
    },

    'refinements.rollback': async ({ principal, req, res, params }) => {
      const ch = requirePort(scope);
      const ctx = makeContext(principal, req);
      const existing = await ch.getRefinement(ctx, params.id!);
      if (!existing) {
        throw new HttpError(404, 'HARNESS_REFINEMENT_NOT_FOUND', `Refinement "${params.id}" was not found.`);
      }
      const raw = await readRawBody(req, maxBodyBytes);
      const body = raw.length > 0 ? parseJsonBody(raw) : {};
      const reason =
        typeof body.reason === 'string' && body.reason.trim().length > 0
          ? body.reason.trim()
          : 'Operator rollback via API';
      const refinement =
        existing.scope === 'global'
          ? ch.rollbackGlobal
            ? await ch.rollbackGlobal(ctx, { refinementId: existing.id, reason })
            : (() => {
                throw new HttpError(503, 'PORT_UNAVAILABLE', 'Provider does not implement rollbackGlobal.');
              })()
          : await ch.rollbackSessionRefinement(ctx, { refinementId: existing.id, reason });
      await scope.kernel.settleEvents();
      sendJson(res, 200, { refinement });
    },
  } satisfies RouteHandlers;
}
