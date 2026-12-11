import { type ArtifactKind, ARTIFACTS_PORT, type ArtifactsPort } from '@neusym/contract-artifacts';
import { BLACKBOARD_PORT, type BlackboardPort } from '@neusym/contract-blackboard';
import { CONVERGENCE_PORT, type ConvergencePort } from '@neusym/contract-convergence';
import {
  DEFECT_OWNER_LAYERS,
  DEFECT_SEVERITIES,
  type DefectOwnerLayer,
  type DefectSeverity,
  DIAGNOSTICS_PORT,
  type DiagnosticsPort,
  FEEDBACK_SOURCES,
  type FeedbackSource,
  REPORT_GROUPINGS,
  type ReportGrouping,
  RUN_CATEGORIES,
  RUN_DEFECT_SOURCES,
  type RunCategory,
  type RunDefectSource,
} from '@neusym/contract-diagnostics';
import { MEMORY_PORT, type MemoryClaimKind, type MemoryClaimStatus, type MemoryPort } from '@neusym/contract-memory';
import { SECRETS_PORT, type SecretsPort } from '@neusym/contract-secrets';
import { TASKS_PORT, type TasksPort } from '@neusym/contract-tasks';
import { WORKING_STATE_PORT, type WorkingStatePort } from '@neusym/contract-working-state';
import type { RunTraceResponse } from '@neusym/lib-server-protocol';
import { assembleRunTrace, assembleSessionTrace } from '@neusym/operator';
import { HttpError, parseBoundedIntParam, parseJsonBody, readRawBody, sendBytes, sendJson } from '../http.js';
import type { RouteHandlers, RouteScope } from './scope.js';

const VALID_ARTIFACT_KINDS: ReadonlySet<ArtifactKind> = new Set(['draft', 'evidence', 'report', 'data']);

/** Media types outside `text/*` whose content is text. */
const TEXTUAL_MEDIA_TYPES: ReadonlySet<string> = new Set([
  'application/ecmascript',
  'application/graphql',
  'application/javascript',
  'application/rtf',
  'application/sql',
  'application/x-httpd-php',
  'application/x-javascript',
  'application/x-latex',
  'application/x-sh',
  'application/x-tex',
  'application/x-www-form-urlencoded',
]);

/** Subtype words that mark a text format: `xml`, `atom+xml`, `x-ndjson`, `jsonl`, `x-yaml`, `toml`, `csv`... */
const TEXTUAL_SUBTYPE_RE = /(?:^|[.+-])(?:json|jsonl|jsonlines|ndjson|xml|yaml|yml|toml|csv|tsv)(?:$|[.+-])/;

/**
 * Sorts a stored artifact content type into what the content route answers with. The stored type is
 * chosen by whoever saved the artifact, often the model, so it decides only the response type; the
 * route redacts any content that decodes as UTF-8 whatever the type says (see `artifacts.content`).
 */
function classifyArtifactContentType(storedContentType: string): {
  readonly kind: 'text' | 'json' | 'other';
  readonly responseContentType: string;
} {
  const mediaType = storedContentType.split(';')[0]!.trim().toLowerCase();
  if (mediaType === 'application/json' || mediaType.endsWith('+json')) {
    return { kind: 'json', responseContentType: 'application/json' };
  }
  const slash = mediaType.indexOf('/');
  const type = slash > 0 ? mediaType.slice(0, slash) : '';
  const subtype = slash > 0 ? mediaType.slice(slash + 1) : '';
  if (
    type === 'text' ||
    (type === 'message' && subtype.length > 0) ||
    TEXTUAL_MEDIA_TYPES.has(mediaType) ||
    (subtype.length > 0 && TEXTUAL_SUBTYPE_RE.test(subtype))
  ) {
    return { kind: 'text', responseContentType: 'text/plain; charset=utf-8' };
  }
  return { kind: 'other', responseContentType: 'application/octet-stream' };
}

/** The bytes as text when they are well-formed UTF-8, else undefined. */
function decodeUtf8Strict(bytes: Uint8Array): string | undefined {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

/**
 * The routes over what the agents produced and learned: artifacts (their content served inert),
 * memory claims, the blackboard, working states, convergence, and diagnostics of runs, sessions,
 * feedback and defects.
 */
export function createKnowledgeRoutes(scope: RouteScope) {
  const { kernel, maxBodyBytes, maxArtifactResponseBytes, makeContext, isPrivilegedPrincipal } = scope;
  return {
    // artifacts@1
    'artifacts.list': async ({ principal, req, res, parsedUrl }) => {
      const artifacts = kernel.getPort<ArtifactsPort>(ARTIFACTS_PORT);
      if (!artifacts) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${ARTIFACTS_PORT}" is not loaded.`);
      const taskId = parsedUrl.searchParams.get('taskId')?.trim() || undefined;
      const goalId = parsedUrl.searchParams.get('goalId')?.trim() || undefined;
      const key = parsedUrl.searchParams.get('key')?.trim() || undefined;
      if (!taskId && !goalId && !key) {
        throw new HttpError(400, 'INVALID_URL', 'GET /artifacts requires at least one of taskId, goalId, or key.');
      }
      const kindRaw = parsedUrl.searchParams.get('kind');
      if (kindRaw !== null && !VALID_ARTIFACT_KINDS.has(kindRaw as ArtifactKind)) {
        throw new HttpError(400, 'INVALID_URL', `Invalid artifact kind "${kindRaw}".`);
      }
      const limit = parseBoundedIntParam(parsedUrl.searchParams.get('limit'), 'limit', 1, 200) ?? 50;
      const afterId = parsedUrl.searchParams.get('afterId')?.trim() || undefined;
      const list = await artifacts.listArtifacts(makeContext(principal, req), {
        ...(taskId !== undefined ? { taskId } : {}),
        ...(goalId !== undefined ? { goalId } : {}),
        ...(key !== undefined ? { key } : {}),
        ...(kindRaw !== null ? { kind: kindRaw as ArtifactKind } : {}),
        limit,
        ...(afterId !== undefined ? { afterId } : {}),
      });
      sendJson(res, 200, { artifacts: list });
      return;
    },

    'artifacts.get': async ({ principal, req, res, params }) => {
      const artifacts = kernel.getPort<ArtifactsPort>(ARTIFACTS_PORT);
      if (!artifacts) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${ARTIFACTS_PORT}" is not loaded.`);
      const artifact = await artifacts.getArtifact(makeContext(principal, req), params.id!);
      if (!artifact) {
        throw new HttpError(404, 'ARTIFACT_NOT_FOUND', `Artifact "${params.id}" was not found.`);
      }
      sendJson(res, 200, { artifact });
      return;
    },

    'artifacts.content': async ({ principal, req, res, params }) => {
      const artifacts = kernel.getPort<ArtifactsPort>(ARTIFACTS_PORT);
      if (!artifacts) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${ARTIFACTS_PORT}" is not loaded.`);
      const ctx = makeContext(principal, req);
      const artifact = await artifacts.getArtifact(ctx, params.id!);
      if (!artifact) {
        throw new HttpError(404, 'ARTIFACT_NOT_FOUND', `Artifact "${params.id}" was not found.`);
      }
      if (artifact.sizeBytes > maxArtifactResponseBytes) {
        throw new HttpError(
          413,
          'ARTIFACT_TOO_LARGE',
          `Artifact "${params.id}" (${artifact.sizeBytes} bytes) exceeds limit of ${maxArtifactResponseBytes} bytes.`
        );
      }
      const { kind, responseContentType } = classifyArtifactContentType(artifact.contentType);
      const secrets = kernel.getPort<SecretsPort>(SECRETS_PORT);
      const secretsUnavailable = () =>
        new HttpError(503, 'PORT_UNAVAILABLE', `Port "${SECRETS_PORT}" is not loaded.`);
      if (kind !== 'other' && !secrets) throw secretsUnavailable();

      const loaded = await artifacts.getArtifactContent(ctx, params.id!);
      if (!loaded) {
        throw new HttpError(404, 'ARTIFACT_NOT_FOUND', `Artifact "${params.id}" content was not found.`);
      }
      if (loaded.content.byteLength > maxArtifactResponseBytes) {
        throw new HttpError(
          413,
          'ARTIFACT_TOO_LARGE',
          `Artifact "${params.id}" exceeds limit of ${maxArtifactResponseBytes} bytes.`
        );
      }
      // The stored type is the saver's choice (often the model's), so it cannot by itself exempt
      // content from redaction: content of any type that decodes as UTF-8 is text and is redacted.
      // Only bytes that are not UTF-8 go out as they are, since rewriting them would corrupt them.
      const rawText =
        kind !== 'other'
          ? (loaded.text ?? new TextDecoder().decode(loaded.content))
          : decodeUtf8Strict(loaded.content);
      if (rawText !== undefined) {
        if (!secrets) throw secretsUnavailable();
        await secrets.warmTenant?.(ctx);
        const redacted = secrets.redactText(ctx, rawText);
        sendBytes(res, 200, Buffer.from(redacted, 'utf8'), responseContentType, {
          'content-disposition': 'attachment',
        });
        return;
      }
      sendBytes(res, 200, loaded.content, responseContentType, {
        'content-disposition': 'attachment',
      });
      return;
    },

    // diagnostics@1
    'diagnostics.runs.list': async ({ principal, req, res, parsedUrl }) => {
      const diagnostics = kernel.getPort<DiagnosticsPort>(DIAGNOSTICS_PORT);
      if (!diagnostics) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${DIAGNOSTICS_PORT}" is not loaded.`);
      const status = parsedUrl.searchParams.get('status') ?? undefined;
      const category = parsedUrl.searchParams.get('category') ?? undefined;
      const feedback = parsedUrl.searchParams.get('feedback') ?? undefined;
      const limitRaw = parsedUrl.searchParams.get('limit');
      const includeShadow = parsedUrl.searchParams.get('includeShadow') === 'true';
      const includeTrials = parsedUrl.searchParams.get('includeTrials') === 'true';
      const runs = await diagnostics.listRuns(makeContext(principal, req), {
        ...(status ? { status } : {}),
        ...(category && RUN_CATEGORIES.includes(category as RunCategory)
          ? { category: category as RunCategory }
          : {}),
        ...(feedback === 'up' || feedback === 'down' ? { feedback } : {}),
        ...(limitRaw && /^\d+$/.test(limitRaw) ? { limit: Number(limitRaw) } : {}),
        includeShadow,
        ...(includeTrials ? { includeTrials: true } : {}),
      });
      sendJson(res, 200, { runs });
      return;
    },

    'diagnostics.runs.get': async ({ principal, req, res, params }) => {
      const diagnostics = kernel.getPort<DiagnosticsPort>(DIAGNOSTICS_PORT);
      if (!diagnostics) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${DIAGNOSTICS_PORT}" is not loaded.`);
      const ctx = makeContext(principal, req);
      const summary = await diagnostics.getRun(ctx, params.id!);
      if (!summary) throw new HttpError(404, 'RUN_NOT_FOUND', `Run "${params.id}" was not found.`);
      const feedback = await diagnostics.listFeedback(ctx, params.id!);
      sendJson(res, 200, { summary, feedback });
      return;
    },

    'diagnostics.runs.trace.get': async ({ principal, req, res, params, parsedUrl }) => {
      const diagnostics = kernel.getPort<DiagnosticsPort>(DIAGNOSTICS_PORT);
      if (!diagnostics) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${DIAGNOSTICS_PORT}" is not loaded.`);
      const ctx = makeContext(principal, req);
      const includeTrajectory = parsedUrl.searchParams.get('includeTrajectory') !== 'false';
      const eventLimit = parseBoundedIntParam(parsedUrl.searchParams.get('eventLimit'), 'eventLimit', 1, 2000);
      const spanLimit = parseBoundedIntParam(parsedUrl.searchParams.get('spanLimit'), 'spanLimit', 1, 5000);
      const trace = await assembleRunTrace(kernel, ctx, params.id!, {
        includeTrajectory,
        ...(eventLimit !== undefined ? { eventLimit } : {}),
        ...(spanLimit !== undefined ? { spanLimit } : {}),
      });
      if (!trace) throw new HttpError(404, 'RUN_NOT_FOUND', `Run "${params.id}" was not found.`);
      sendJson(res, 200, { trace } satisfies RunTraceResponse);
      return;
    },

    'diagnostics.reports.get': async ({ principal, req, res, parsedUrl }) => {
      const diagnostics = kernel.getPort<DiagnosticsPort>(DIAGNOSTICS_PORT);
      if (!diagnostics) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${DIAGNOSTICS_PORT}" is not loaded.`);
      const by = parsedUrl.searchParams.get('by') ?? 'category';
      if (!REPORT_GROUPINGS.includes(by as ReportGrouping)) {
        throw new HttpError(400, 'INVALID_REPORT_GROUPING', `Invalid report grouping "${by}".`);
      }
      const includeShadow = parsedUrl.searchParams.get('includeShadow') === 'true';
      const includeTrials = parsedUrl.searchParams.get('includeTrials') === 'true';
      const releaseId = parsedUrl.searchParams.get('releaseId')?.trim() || undefined;
      const report = await diagnostics.report(makeContext(principal, req), by as ReportGrouping, {
        includeShadow,
        ...(includeTrials ? { includeTrials: true } : {}),
        ...(releaseId !== undefined ? { releaseId } : {}),
      });
      sendJson(res, 200, { report });
      return;
    },

    'diagnostics.feedback.create': async ({ principal, req, res }) => {
      const diagnostics = kernel.getPort<DiagnosticsPort>(DIAGNOSTICS_PORT);
      if (!diagnostics) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${DIAGNOSTICS_PORT}" is not loaded.`);
      const body = parseJsonBody(await readRawBody(req, maxBodyBytes));
      if (body.rating !== 'up' && body.rating !== 'down') {
        throw new HttpError(400, 'INVALID_FEEDBACK', 'Feedback rating must be "up" or "down".');
      }
      if (typeof body.runId !== 'string' && typeof body.taskId !== 'string') {
        throw new HttpError(400, 'INVALID_FEEDBACK', 'Either runId or taskId is required.');
      }
      const privileged = isPrivilegedPrincipal(principal);
      if (!privileged) {
        // Clients cannot inject self-learning proposal corrections or spoof feedback source.
        if (typeof body.correction === 'string' && body.correction.trim().length > 0) {
          throw new HttpError(
            403,
            'FORBIDDEN',
            'Only operators or approvers may submit proposal-eligible correction text.'
          );
        }
        if (body.source !== undefined && body.source !== 'person') {
          throw new HttpError(403, 'FORBIDDEN', 'Only operators or approvers may specify a custom feedback source.');
        }
      }
      const source = typeof body.source === 'string' ? body.source : 'person';
      if (!FEEDBACK_SOURCES.includes(source as FeedbackSource)) {
        throw new HttpError(400, 'INVALID_FEEDBACK', `Invalid feedback source "${source}".`);
      }
      const ctx = makeContext(principal, req);
      if (!privileged) {
        // Clients may only rate runs belonging to their own tasks (prevents cross-actor rating & poisoning).
        const tasks = kernel.getPort<TasksPort>(TASKS_PORT);
        if (!tasks) {
          throw new HttpError(403, 'FORBIDDEN', 'Cannot verify task ownership for client feedback.');
        }
        let ownerTaskId = typeof body.taskId === 'string' ? body.taskId : undefined;
        if (typeof body.runId === 'string') {
          const run = await tasks.getRun(ctx, body.runId);
          if (!run) throw new HttpError(404, 'RUN_NOT_FOUND', `Run "${body.runId}" was not found.`);
          ownerTaskId = run.taskId;
        }
        const ownerTask = ownerTaskId ? await tasks.getTask(ctx, ownerTaskId) : undefined;
        if (!ownerTask) {
          throw new HttpError(404, 'TASK_NOT_FOUND', `Task "${ownerTaskId ?? ''}" was not found.`);
        }
        if (ownerTask.actorId !== principal.actorId) {
          throw new HttpError(403, 'FORBIDDEN', `Actor "${principal.actorId}" cannot submit feedback on another actor's run.`);
        }
      }
      const labels = Array.isArray(body.labels)
        ? body.labels.filter((l): l is string => typeof l === 'string')
        : undefined;
      const record = await diagnostics.recordFeedback(ctx, {
        ...(typeof body.runId === 'string' ? { runId: body.runId } : {}),
        ...(typeof body.taskId === 'string' ? { taskId: body.taskId } : {}),
        rating: body.rating,
        ...(typeof body.comment === 'string' ? { comment: body.comment } : {}),
        ...(privileged && typeof body.correction === 'string' ? { correction: body.correction } : {}),
        ...(labels !== undefined ? { labels } : {}),
        source: source as FeedbackSource,
      });
      await kernel.settleEvents();
      sendJson(res, 201, { feedback: record });
      return;
    },

    'diagnostics.sessions.list': async ({ principal, req, res, parsedUrl }) => {
      const diagnostics = kernel.getPort<DiagnosticsPort>(DIAGNOSTICS_PORT);
      if (!diagnostics) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${DIAGNOSTICS_PORT}" is not loaded.`);
      const limitRaw = parsedUrl.searchParams.get('limit');
      const sessions = await diagnostics.listSessions(
        makeContext(principal, req),
        limitRaw && /^\d+$/.test(limitRaw) ? { limit: Number(limitRaw) } : {}
      );
      sendJson(res, 200, { sessions });
      return;
    },

    'diagnostics.sessions.get': async ({ principal, req, res, params }) => {
      const diagnostics = kernel.getPort<DiagnosticsPort>(DIAGNOSTICS_PORT);
      if (!diagnostics) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${DIAGNOSTICS_PORT}" is not loaded.`);
      const session = await diagnostics.getSession(makeContext(principal, req), params.id!);
      if (!session) throw new HttpError(404, 'SESSION_NOT_FOUND', `Session "${params.id}" was not found.`);
      sendJson(res, 200, { session });
      return;
    },

    'diagnostics.sessions.trace.get': async ({ principal, req, res, params, parsedUrl }) => {
      const diagnostics = kernel.getPort<DiagnosticsPort>(DIAGNOSTICS_PORT);
      if (!diagnostics) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${DIAGNOSTICS_PORT}" is not loaded.`);
      const ctx = makeContext(principal, req);
      const includeTrajectory = parsedUrl.searchParams.get('includeTrajectory') !== 'false';
      const eventLimit = parseBoundedIntParam(parsedUrl.searchParams.get('eventLimit'), 'eventLimit', 1, 2000);
      const spanLimit = parseBoundedIntParam(parsedUrl.searchParams.get('spanLimit'), 'spanLimit', 1, 5000);
      const trace = await assembleSessionTrace(kernel, ctx, params.id!, {
        includeTrajectory,
        ...(eventLimit !== undefined ? { eventLimit } : {}),
        ...(spanLimit !== undefined ? { spanLimit } : {}),
      });
      if (!trace) throw new HttpError(404, 'SESSION_NOT_FOUND', `Session "${params.id}" was not found.`);
      sendJson(res, 200, { trace });
      return;
    },

    'diagnostics.defect_definitions.list': async ({ principal, req, res }) => {
      const diagnostics = kernel.getPort<DiagnosticsPort>(DIAGNOSTICS_PORT);
      if (!diagnostics?.listDefectDefinitions) {
        throw new HttpError(
          503,
          'PORT_UNAVAILABLE',
          `Port "${DIAGNOSTICS_PORT}" does not support defect definitions.`
        );
      }
      const definitions = await diagnostics.listDefectDefinitions(makeContext(principal, req));
      sendJson(res, 200, { definitions });
      return;
    },

    'diagnostics.defect_definitions.register': async ({ principal, req, res }) => {
      const diagnostics = kernel.getPort<DiagnosticsPort>(DIAGNOSTICS_PORT);
      if (!diagnostics?.registerDefectDefinition) {
        throw new HttpError(
          503,
          'PORT_UNAVAILABLE',
          `Port "${DIAGNOSTICS_PORT}" does not support defect definitions.`
        );
      }
      const body = parseJsonBody(await readRawBody(req, maxBodyBytes));
      if (typeof body.id !== 'string' || body.id.trim().length === 0) {
        throw new HttpError(400, 'INVALID_DEFECT_DEFINITION', 'Defect definition id must be a non-empty string.');
      }
      if (typeof body.title !== 'string' || body.title.trim().length === 0) {
        throw new HttpError(400, 'INVALID_DEFECT_DEFINITION', 'Defect definition title must be a non-empty string.');
      }
      if (typeof body.severity !== 'string' || !DEFECT_SEVERITIES.includes(body.severity as DefectSeverity)) {
        throw new HttpError(
          400,
          'INVALID_DEFECT_DEFINITION',
          `Defect severity must be one of ${DEFECT_SEVERITIES.join(', ')}.`
        );
      }
      if (
        body.ownerLayer !== undefined &&
        (typeof body.ownerLayer !== 'string' || !DEFECT_OWNER_LAYERS.includes(body.ownerLayer as DefectOwnerLayer))
      ) {
        throw new HttpError(
          400,
          'INVALID_DEFECT_DEFINITION',
          `Defect ownerLayer must be one of ${DEFECT_OWNER_LAYERS.join(', ')}.`
        );
      }
      if (body.remediationTarget !== undefined && typeof body.remediationTarget !== 'string') {
        throw new HttpError(400, 'INVALID_DEFECT_DEFINITION', 'remediationTarget must be a string when provided.');
      }
      if (body.description !== undefined && typeof body.description !== 'string') {
        throw new HttpError(400, 'INVALID_DEFECT_DEFINITION', 'description must be a string when provided.');
      }
      const definition = await diagnostics.registerDefectDefinition(makeContext(principal, req), {
        id: body.id.trim(),
        title: body.title.trim(),
        severity: body.severity as DefectSeverity,
        ...(typeof body.ownerLayer === 'string' ? { ownerLayer: body.ownerLayer as DefectOwnerLayer } : {}),
        ...(typeof body.remediationTarget === 'string' ? { remediationTarget: body.remediationTarget } : {}),
        ...(typeof body.description === 'string' ? { description: body.description } : {}),
      });
      await kernel.settleEvents();
      sendJson(res, 201, { definition });
      return;
    },

    'diagnostics.defects.list': async ({ principal, req, res, parsedUrl }) => {
      const diagnostics = kernel.getPort<DiagnosticsPort>(DIAGNOSTICS_PORT);
      if (!diagnostics?.listRunDefects) {
        throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${DIAGNOSTICS_PORT}" does not support run defects.`);
      }
      const runId = parsedUrl.searchParams.get('runId')?.trim() || undefined;
      const defectId = parsedUrl.searchParams.get('defectId')?.trim() || undefined;
      const afterId = parsedUrl.searchParams.get('afterId')?.trim() || undefined;
      const limit = parseBoundedIntParam(parsedUrl.searchParams.get('limit'), 'limit', 1, 1000);
      const defects = await diagnostics.listRunDefects(makeContext(principal, req), {
        ...(runId !== undefined ? { runId } : {}),
        ...(defectId !== undefined ? { defectId } : {}),
        ...(limit !== undefined ? { limit } : {}),
        ...(afterId !== undefined ? { afterId } : {}),
      });
      sendJson(res, 200, { defects });
      return;
    },

    'diagnostics.defects.tag': async ({ principal, req, res }) => {
      const diagnostics = kernel.getPort<DiagnosticsPort>(DIAGNOSTICS_PORT);
      if (!diagnostics?.tagRunDefect) {
        throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${DIAGNOSTICS_PORT}" does not support run defects.`);
      }
      const body = parseJsonBody(await readRawBody(req, maxBodyBytes));
      if (typeof body.runId !== 'string' || body.runId.trim().length === 0) {
        throw new HttpError(400, 'INVALID_DEFECT', 'runId must be a non-empty string.');
      }
      if (typeof body.defectId !== 'string' || body.defectId.trim().length === 0) {
        throw new HttpError(400, 'INVALID_DEFECT', 'defectId must be a non-empty string.');
      }
      const source = body.source === undefined ? 'person' : body.source;
      if (typeof source !== 'string' || !RUN_DEFECT_SOURCES.includes(source as RunDefectSource)) {
        throw new HttpError(
          400,
          'INVALID_DEFECT',
          `Run defect source must be one of ${RUN_DEFECT_SOURCES.join(', ')}.`
        );
      }
      if (body.summary !== undefined && typeof body.summary !== 'string') {
        throw new HttpError(400, 'INVALID_DEFECT', 'summary must be a string when provided.');
      }
      if (body.evidenceArtifactId !== undefined && typeof body.evidenceArtifactId !== 'string') {
        throw new HttpError(400, 'INVALID_DEFECT', 'evidenceArtifactId must be a string when provided.');
      }
      if (body.dedupeKey !== undefined && typeof body.dedupeKey !== 'string') {
        throw new HttpError(400, 'INVALID_DEFECT', 'dedupeKey must be a string when provided.');
      }
      const ctx = makeContext(principal, req);
      const runId = body.runId.trim();
      const existingRun = await diagnostics.getRun(ctx, runId);
      if (!existingRun) {
        throw new HttpError(404, 'RUN_NOT_FOUND', `Run "${runId}" was not found.`);
      }
      const defect = await diagnostics.tagRunDefect(ctx, {
        runId,
        defectId: body.defectId.trim(),
        source: source as RunDefectSource,
        ...(typeof body.summary === 'string' ? { summary: body.summary } : {}),
        ...(typeof body.evidenceArtifactId === 'string' ? { evidenceArtifactId: body.evidenceArtifactId } : {}),
        ...(typeof body.dedupeKey === 'string' ? { dedupeKey: body.dedupeKey } : {}),
      });
      await kernel.settleEvents();
      sendJson(res, 201, { defect });
      return;
    },

    // blackboard@1
    'blackboard.leases.list': async ({ principal, req, res, parsedUrl }) => {
      const blackboard = kernel.getPort<BlackboardPort>(BLACKBOARD_PORT);
      if (!blackboard) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${BLACKBOARD_PORT}" is not loaded.`);
      const resourceScope = parsedUrl.searchParams.get('resourceScope')?.trim() || undefined;
      const holderTaskId = parsedUrl.searchParams.get('holderTaskId')?.trim() || undefined;
      const limit = parseBoundedIntParam(parsedUrl.searchParams.get('limit'), 'limit', 1, 1000);
      const leases = await blackboard.listLeases(makeContext(principal, req), {
        ...(resourceScope !== undefined ? { resourceScope } : {}),
        ...(holderTaskId !== undefined ? { holderTaskId } : {}),
        ...(limit !== undefined ? { limit } : {}),
      });
      sendJson(res, 200, { leases });
      return;
    },

    'blackboard.contracts.list': async ({ principal, req, res, parsedUrl }) => {
      const blackboard = kernel.getPort<BlackboardPort>(BLACKBOARD_PORT);
      if (!blackboard) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${BLACKBOARD_PORT}" is not loaded.`);
      const resourceScope = parsedUrl.searchParams.get('resourceScope')?.trim() || undefined;
      const contractKey = parsedUrl.searchParams.get('contractKey')?.trim() || undefined;
      const frozenOnly = parsedUrl.searchParams.get('frozenOnly') === 'true' ? true : undefined;
      const limit = parseBoundedIntParam(parsedUrl.searchParams.get('limit'), 'limit', 1, 1000);
      const contracts = await blackboard.listContracts(makeContext(principal, req), {
        ...(resourceScope !== undefined ? { resourceScope } : {}),
        ...(contractKey !== undefined ? { contractKey } : {}),
        ...(frozenOnly !== undefined ? { frozenOnly } : {}),
        ...(limit !== undefined ? { limit } : {}),
      });
      sendJson(res, 200, { contracts });
      return;
    },

    'blackboard.notes.list': async ({ principal, req, res, parsedUrl }) => {
      const blackboard = kernel.getPort<BlackboardPort>(BLACKBOARD_PORT);
      if (!blackboard) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${BLACKBOARD_PORT}" is not loaded.`);
      const resourceScope = parsedUrl.searchParams.get('resourceScope')?.trim() || undefined;
      const kindRaw = parsedUrl.searchParams.get('kind')?.trim();
      const kind =
        kindRaw === 'symbol_map' || kindRaw === 'constraint' || kindRaw === 'interface_spec' || kindRaw === 'discovery'
          ? kindRaw
          : undefined;
      const limit = parseBoundedIntParam(parsedUrl.searchParams.get('limit'), 'limit', 1, 1000);
      const notes = await blackboard.listNotes(makeContext(principal, req), {
        ...(resourceScope !== undefined ? { resourceScope } : {}),
        ...(kind !== undefined ? { kind } : {}),
        ...(limit !== undefined ? { limit } : {}),
      });
      sendJson(res, 200, { notes });
      return;
    },

    // memory@1
    'memory.claims.list': async ({ principal, req, res, parsedUrl }) => {
      const memory = kernel.getPort<MemoryPort>(MEMORY_PORT);
      if (!memory) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${MEMORY_PORT}" is not loaded.`);
      const query = parsedUrl.searchParams.get('query') ?? undefined;
      const sourceId = parsedUrl.searchParams.get('sourceId') ?? undefined;
      const limitRaw = parsedUrl.searchParams.get('limit');
      const kinds = parsedUrl.searchParams
        .getAll('kind')
        .filter((k): k is MemoryClaimKind => k === 'fact' || k === 'episode' || k === 'preference');
      const statuses = parsedUrl.searchParams
        .getAll('status')
        .filter((s): s is MemoryClaimStatus => s === 'candidate' || s === 'verified' || s === 'invalidated');
      const claims = await memory.queryClaims(makeContext(principal, req), {
        ...(query !== undefined ? { query } : {}),
        ...(kinds.length > 0 ? { kinds } : {}),
        ...(statuses.length > 0 ? { statuses } : {}),
        ...(sourceId !== undefined ? { sourceId } : {}),
        ...(limitRaw && /^\d+$/.test(limitRaw) ? { limit: Number(limitRaw) } : {}),
      });
      sendJson(res, 200, { claims });
      return;
    },

    'memory.claims.get': async ({ principal, req, res, params }) => {
      const memory = kernel.getPort<MemoryPort>(MEMORY_PORT);
      if (!memory) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${MEMORY_PORT}" is not loaded.`);
      const claim = await memory.getClaim(makeContext(principal, req), params.id!);
      if (!claim) throw new HttpError(404, 'MEMORY_CLAIM_NOT_FOUND', `Memory claim "${params.id}" was not found.`);
      sendJson(res, 200, { claim });
      return;
    },

    'memory.claims.verify': async ({ principal, req, res, params }) => {
      const memory = kernel.getPort<MemoryPort>(MEMORY_PORT);
      if (!memory) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${MEMORY_PORT}" is not loaded.`);
      const claim = await memory.verifyClaim(makeContext(principal, req), params.id!);
      await kernel.settleEvents();
      sendJson(res, 200, { claim });
      return;
    },

    'memory.claims.invalidate': async ({ principal, req, res, params }) => {
      const memory = kernel.getPort<MemoryPort>(MEMORY_PORT);
      if (!memory) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${MEMORY_PORT}" is not loaded.`);
      const body = parseJsonBody(await readRawBody(req, maxBodyBytes));
      const reason = typeof body.reason === 'string' ? body.reason : undefined;
      const claim = await memory.invalidateClaim(makeContext(principal, req), params.id!, reason);
      await kernel.settleEvents();
      sendJson(res, 200, { claim });
      return;
    },

    'working_states.get': async ({ principal, req, res, params }) => {
      const ws = kernel.getPort<WorkingStatePort>(WORKING_STATE_PORT);
      if (!ws) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${WORKING_STATE_PORT}" is not loaded.`);
      const scopeId = params.scopeId!;
      const state = await ws.getState(makeContext(principal, req), scopeId);
      if (!state) {
        throw new HttpError(404, 'WORKING_STATE_NOT_FOUND', `Working state "${scopeId}" was not found.`);
      }
      sendJson(res, 200, { workingState: state });
      return;
    },

    'working_states.update': async ({ principal, req, res, params }) => {
      const ws = kernel.getPort<WorkingStatePort>(WORKING_STATE_PORT);
      if (!ws) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${WORKING_STATE_PORT}" is not loaded.`);
      const scopeId = params.scopeId!;
      const body = parseJsonBody(await readRawBody(req, maxBodyBytes));
      const ctx = makeContext(principal, req);
      let state;
      if (body.fence !== undefined || body.setFrame === true) {
        if (body.fence !== undefined && (!Array.isArray(body.fence) || body.fence.some((f) => typeof f !== 'string'))) {
          throw new HttpError(400, 'INVALID_WORKING_STATE', 'Field "fence" must be an array of strings.');
        }
        state = await ws.setFrame(ctx, {
          scopeId,
          ...(typeof body.goalId === 'string' ? { goalId: body.goalId } : {}),
          ...(typeof body.taskId === 'string' ? { taskId: body.taskId } : {}),
          ...(typeof body.goalSummary === 'string' ? { goalSummary: body.goalSummary } : {}),
          ...(Array.isArray(body.fence) ? { fence: body.fence as readonly string[] } : {}),
        });
      } else {
        state = await ws.updateState(ctx, {
          scopeId,
          ...(typeof body.goalId === 'string' ? { goalId: body.goalId } : {}),
          ...(typeof body.taskId === 'string' ? { taskId: body.taskId } : {}),
          ...(typeof body.goalSummary === 'string' ? { goalSummary: body.goalSummary } : {}),
          ...(Array.isArray(body.known) ? { known: body.known as readonly string[] } : {}),
          ...(Array.isArray(body.addKnown) ? { addKnown: body.addKnown as readonly string[] } : {}),
          ...(Array.isArray(body.next) ? { next: body.next as readonly string[] } : {}),
          ...(Array.isArray(body.appendNever) ? { appendNever: body.appendNever as readonly string[] } : {}),
          fromModel: false,
        });
      }
      await kernel.settleEvents();
      sendJson(res, 200, { workingState: state });
      return;
    },

    'convergence.get': async ({ principal, req, res, params }) => {
      const conv = kernel.getPort<ConvergencePort>(CONVERGENCE_PORT);
      if (!conv) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${CONVERGENCE_PORT}" is not loaded.`);
      const scopeId = params.scopeId!;
      const ledger = await conv.getLedger(makeContext(principal, req), scopeId);
      if (!ledger) {
        throw new HttpError(404, 'CONVERGENCE_NOT_FOUND', `Convergence ledger "${scopeId}" was not found.`);
      }
      sendJson(res, 200, { ledger });
      return;
    },

    'convergence.reset': async ({ principal, req, res, params }) => {
      const conv = kernel.getPort<ConvergencePort>(CONVERGENCE_PORT);
      if (!conv) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${CONVERGENCE_PORT}" is not loaded.`);
      const scopeId = params.scopeId!;
      const ledger = await conv.resetScope(makeContext(principal, req), scopeId);
      if (!ledger) {
        throw new HttpError(404, 'CONVERGENCE_NOT_FOUND', `Convergence ledger "${scopeId}" was not found.`);
      }
      await kernel.settleEvents();
      sendJson(res, 200, { ledger });
      return;
    },
  } satisfies RouteHandlers;
}
