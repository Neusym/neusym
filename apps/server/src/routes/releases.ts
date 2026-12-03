import { type ConstraintEntry, CONSTRAINTS_PORT, type ConstraintsPort } from '@neusym/contract-constraints';
import {
  type CreateTrialCaseInput,
  type EvalExpectation,
  EVALS_PORT,
  type EvalsPort,
  type EvalTargetRef,
  type StartTrialRunOptions,
} from '@neusym/contract-evals';
import { EXECUTOR_PORT, type ExecutorPort } from '@neusym/contract-executor';
import { MODEL_ROUTER_PORT, type ModelRouterPort } from '@neusym/contract-model-router';
import { PROPOSAL_STATES, PROPOSALS_PORT, type ProposalsPort, type ProposalState } from '@neusym/contract-proposals';
import {
  type CanaryPolicy,
  type ReleaseGateCriteria,
  RELEASES_PORT,
  type ReleasesPort,
  type ReleaseState,
  type StartCanaryInput,
} from '@neusym/contract-releases';
import { type DeclarativeRule, RULES_PORT, type RulesPort } from '@neusym/contract-rules';
import { SKILLS_PORT, type SkillScriptSpec, type SkillsPort } from '@neusym/contract-skills';
import type { AgentDefCreatedResponse, AgentDefListResponse, ReleaseListResponse } from '@neusym/lib-server-protocol';
import { assertReleaseGateAllowsDirectActivation } from '@neusym/operator';
import { HttpError, parseJsonBody, readRawBody, sendJson } from '../http.js';
import type { RouteHandlers, RouteScope } from './scope.js';

const EVAL_SUITE_NAME_RE = /^[A-Za-z0-9._-]{1,64}$/;

const VALID_TARGET_KINDS: ReadonlySet<EvalTargetRef['kind']> = new Set([
  'agent_def',
  'skill',
  'rule_table',
  'model_route',
  'constraint_set',
]);

function parseOptionalTargetRef(raw: unknown, errorCode: string, label: string): EvalTargetRef | undefined {
  if (raw === undefined) return undefined;
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new HttpError(400, errorCode, `${label} must be an object with kind and id.`);
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.kind !== 'string' || !VALID_TARGET_KINDS.has(obj.kind as EvalTargetRef['kind'])) {
    throw new HttpError(400, errorCode, `${label}.kind must be agent_def, skill, rule_table, model_route, or constraint_set.`);
  }
  if (typeof obj.id !== 'string' || obj.id.trim().length === 0) {
    throw new HttpError(400, errorCode, `${label}.id must be a non-empty string.`);
  }
  return {
    kind: obj.kind as EvalTargetRef['kind'],
    id: obj.id.trim(),
    ...(typeof obj.name === 'string' && obj.name.trim().length > 0 ? { name: obj.name.trim() } : {}),
  };
}

/**
 * How a refused direct activation (`RELEASE_GATE_REQUIRED`, while `releases@1` is loaded) tells the
 * caller to make the version live instead.
 */
const RELEASE_PROMOTE_HINT = 'POST /releases/:id/promote';

/**
 * The routes of the versioned things that steer agents and how a version goes live: agent
 * definitions, skills, rule tables, model routes and constraint sets (activated directly only while
 * no releases@1 is loaded), releases with their eval gate and canary, eval suites and trials, and
 * proposals.
 */
export function createReleaseRoutes(scope: RouteScope) {
  const { options, kernel, maxBodyBytes, makeContext } = scope;
  return {
    // proposals@1
    'proposals.list': async ({ principal, req, res, parsedUrl }) => {
      const proposals = kernel.getPort<ProposalsPort>(PROPOSALS_PORT);
      if (!proposals) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${PROPOSALS_PORT}" is not loaded.`);
      const agentDefName = parsedUrl.searchParams.get('agentDefName');
      const stateRaw = parsedUrl.searchParams.get('state');
      if (stateRaw !== null && !PROPOSAL_STATES.includes(stateRaw as ProposalState)) {
        throw new HttpError(400, 'INVALID_PROPOSAL', `Invalid proposal state "${stateRaw}".`);
      }
      const list = await proposals.listProposals(makeContext(principal, req), {
        ...(agentDefName ? { agentDefName } : {}),
        ...(stateRaw ? { state: stateRaw as ProposalState } : {}),
      });
      sendJson(res, 200, { proposals: list });
      return;
    },

    'proposals.get': async ({ principal, req, res, params }) => {
      const proposals = kernel.getPort<ProposalsPort>(PROPOSALS_PORT);
      if (!proposals) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${PROPOSALS_PORT}" is not loaded.`);
      const proposal = await proposals.getProposal(makeContext(principal, req), params.id!);
      if (!proposal) throw new HttpError(404, 'PROPOSAL_NOT_FOUND', `Proposal "${params.id}" was not found.`);
      sendJson(res, 200, { proposal });
      return;
    },

    'proposals.route_defects': async ({ principal, req, res, parsedUrl }) => {
      const proposals = kernel.getPort<ProposalsPort>(PROPOSALS_PORT);
      if (!proposals?.routeDefectsToTargets) {
        throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${PROPOSALS_PORT}" does not route defects to targets.`);
      }
      const rawLimit = parsedUrl.searchParams.get('limit');
      const limit = rawLimit === null ? undefined : Number(rawLimit);
      if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) {
        throw new HttpError(400, 'INVALID_URL', 'Query parameter "limit" must be a positive integer.');
      }
      const routes = await proposals.routeDefectsToTargets(makeContext(principal, req), limit !== undefined ? { limit } : {});
      sendJson(res, 200, { routes });
      return;
    },

    'proposals.draft': async ({ principal, req, res }) => {
      const proposals = kernel.getPort<ProposalsPort>(PROPOSALS_PORT);
      if (!proposals) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${PROPOSALS_PORT}" is not loaded.`);
      const body = parseJsonBody(await readRawBody(req, maxBodyBytes));
      if (typeof body.agentDefName !== 'string' || body.agentDefName.trim().length === 0) {
        throw new HttpError(400, 'INVALID_PROPOSAL', 'agentDefName must be a non-empty string.');
      }
      const maxRuns =
        typeof body.maxRuns === 'number' && Number.isInteger(body.maxRuns) && body.maxRuns > 0
          ? body.maxRuns
          : undefined;
      let trialLimits:
        | { readonly maxCostUsd: number; readonly maxTokens?: number; readonly maxSteps?: number }
        | undefined;
      if (body.trialLimits !== undefined) {
        if (body.trialLimits === null || typeof body.trialLimits !== 'object' || Array.isArray(body.trialLimits)) {
          throw new HttpError(400, 'INVALID_PROPOSAL', 'trialLimits must be an object.');
        }
        const tl = body.trialLimits as Record<string, unknown>;
        if (typeof tl.maxCostUsd !== 'number' || !Number.isFinite(tl.maxCostUsd) || tl.maxCostUsd <= 0) {
          throw new HttpError(400, 'INVALID_PROPOSAL', 'trialLimits.maxCostUsd must be a positive finite number.');
        }
        if (tl.maxTokens !== undefined && (typeof tl.maxTokens !== 'number' || !Number.isInteger(tl.maxTokens) || tl.maxTokens <= 0)) {
          throw new HttpError(400, 'INVALID_PROPOSAL', 'trialLimits.maxTokens must be a positive integer.');
        }
        if (tl.maxSteps !== undefined && (typeof tl.maxSteps !== 'number' || !Number.isInteger(tl.maxSteps) || tl.maxSteps <= 0)) {
          throw new HttpError(400, 'INVALID_PROPOSAL', 'trialLimits.maxSteps must be a positive integer.');
        }
        trialLimits = {
          maxCostUsd: tl.maxCostUsd,
          ...(typeof tl.maxTokens === 'number' ? { maxTokens: tl.maxTokens } : {}),
          ...(typeof tl.maxSteps === 'number' ? { maxSteps: tl.maxSteps } : {}),
        };
      }
      const trialDeadlineMs =
        typeof body.trialDeadlineMs === 'number' && Number.isFinite(body.trialDeadlineMs) && body.trialDeadlineMs > 0
          ? body.trialDeadlineMs
          : undefined;
      const targetKind =
        body.targetKind === 'agent_def' ||
        body.targetKind === 'skill' ||
        body.targetKind === 'rule_table' ||
        body.targetKind === 'model_route' ||
        body.targetKind === 'constraint_set'
          ? body.targetKind
          : undefined;
      if (body.targetKind !== undefined && targetKind === undefined) {
        throw new HttpError(
          400,
          'INVALID_PROPOSAL',
          'targetKind must be agent_def, skill, rule_table, model_route, or constraint_set.'
        );
      }
      const targetName =
        typeof body.targetName === 'string' && body.targetName.trim().length > 0
          ? body.targetName.trim()
          : undefined;
      const proposal = await proposals.draftProposal(makeContext(principal, req), {
        agentDefName: body.agentDefName.trim(),
        ...(targetKind !== undefined ? { targetKind } : {}),
        ...(targetName !== undefined ? { targetName } : {}),
        ...(maxRuns !== undefined ? { maxRuns } : {}),
        ...(trialLimits !== undefined ? { trialLimits } : {}),
        ...(trialDeadlineMs !== undefined ? { trialDeadlineMs } : {}),
      });
      await kernel.settleEvents();
      sendJson(res, 201, { proposal });
      return;
    },

    'proposals.reject': async ({ principal, req, res, params }) => {
      const proposals = kernel.getPort<ProposalsPort>(PROPOSALS_PORT);
      if (!proposals) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${PROPOSALS_PORT}" is not loaded.`);
      const body = parseJsonBody(await readRawBody(req, maxBodyBytes));
      if (typeof body.reason !== 'string' || body.reason.trim().length === 0) {
        throw new HttpError(400, 'INVALID_PROPOSAL', 'Rejection reason must be a non-empty string.');
      }
      const proposal = await proposals.rejectProposal(makeContext(principal, req), {
        proposalId: params.id!,
        reason: body.reason.trim(),
      });
      await kernel.settleEvents();
      sendJson(res, 200, { proposal });
      return;
    },

    // releases@1
    'releases.list': async ({ principal, req, res, parsedUrl }) => {
      const releases = kernel.getPort<ReleasesPort>(RELEASES_PORT);
      if (!releases) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${RELEASES_PORT}" is not loaded.`);
      const name = parsedUrl.searchParams.get('name');
      const stateRaw = parsedUrl.searchParams.get('state');
      const validStates: readonly ReleaseState[] = [
        'candidate',
        'evaluating',
        'active',
        'blocked',
        'superseded',
        'rolled_back',
        'revoked',
      ];
      if (stateRaw !== null && !validStates.includes(stateRaw as ReleaseState)) {
        throw new HttpError(400, 'INVALID_RELEASE', `Invalid release state "${stateRaw}".`);
      }
      const list = await releases.listReleases(makeContext(principal, req), {
        ...(name ? { name } : {}),
        ...(stateRaw ? { state: stateRaw as ReleaseState } : {}),
      });
      sendJson(res, 200, { releases: list } satisfies ReleaseListResponse);
      return;
    },

    'releases.active': async ({ principal, req, res, parsedUrl }) => {
      const releases = kernel.getPort<ReleasesPort>(RELEASES_PORT);
      if (!releases) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${RELEASES_PORT}" is not loaded.`);
      const name = parsedUrl.searchParams.get('name') ?? undefined;
      const release = await releases.getActiveRelease(makeContext(principal, req), name);
      sendJson(res, 200, { release: release ?? null });
      return;
    },

    'releases.get': async ({ principal, req, res, params }) => {
      const releases = kernel.getPort<ReleasesPort>(RELEASES_PORT);
      if (!releases) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${RELEASES_PORT}" is not loaded.`);
      const release = await releases.getRelease(makeContext(principal, req), params.id!);
      if (!release) throw new HttpError(404, 'RELEASE_NOT_FOUND', `Release "${params.id}" was not found.`);
      sendJson(res, 200, { release });
      return;
    },

    'releases.create': async ({ principal, req, res }) => {
      const releases = kernel.getPort<ReleasesPort>(RELEASES_PORT);
      if (!releases) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${RELEASES_PORT}" is not loaded.`);
      const body = parseJsonBody(await readRawBody(req, maxBodyBytes));
      let target:
        | {
            readonly kind: 'agent_def' | 'skill' | 'rule_table' | 'model_route' | 'constraint_set';
            readonly id: string;
            readonly name?: string;
          }
        | undefined;
      if (body.target !== undefined) {
        if (body.target === null || typeof body.target !== 'object' || Array.isArray(body.target)) {
          throw new HttpError(400, 'INVALID_RELEASE', 'target must be an object.');
        }
        const t = body.target as Record<string, unknown>;
        if (
          t.kind !== 'agent_def' &&
          t.kind !== 'skill' &&
          t.kind !== 'rule_table' &&
          t.kind !== 'model_route' &&
          t.kind !== 'constraint_set'
        ) {
          throw new HttpError(
            400,
            'INVALID_RELEASE',
            'target.kind must be agent_def, skill, rule_table, model_route, or constraint_set.'
          );
        }
        if (typeof t.id !== 'string' || t.id.trim().length === 0) {
          throw new HttpError(400, 'INVALID_RELEASE', 'target.id must be a non-empty string.');
        }
        target = {
          kind: t.kind,
          id: t.id.trim(),
          ...(typeof t.name === 'string' && t.name.trim().length > 0 ? { name: t.name.trim() } : {}),
        };
      }
      const agentDefId =
        typeof body.agentDefId === 'string' && body.agentDefId.trim().length > 0
          ? body.agentDefId.trim()
          : undefined;
      if (target === undefined && agentDefId === undefined) {
        throw new HttpError(400, 'INVALID_RELEASE', 'agentDefId or target must be provided.');
      }
      const release = await releases.createCandidate(makeContext(principal, req), {
        ...(agentDefId !== undefined ? { agentDefId } : {}),
        ...(target !== undefined ? { target } : {}),
        ...(typeof body.name === 'string' && body.name.trim().length > 0 ? { name: body.name.trim() } : {}),
        ...(typeof body.minCompatibleVersion === 'number' && Number.isInteger(body.minCompatibleVersion)
          ? { minCompatibleVersion: body.minCompatibleVersion }
          : {}),
        ...(typeof body.description === 'string' ? { description: body.description } : {}),
      });
      await kernel.settleEvents();
      sendJson(res, 201, { release });
      return;
    },

    'releases.rollback': async ({ principal, req, res }) => {
      const releases = kernel.getPort<ReleasesPort>(RELEASES_PORT);
      if (!releases) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${RELEASES_PORT}" is not loaded.`);
      const body = parseJsonBody(await readRawBody(req, maxBodyBytes));
      const release = await releases.rollback(makeContext(principal, req), {
        ...(typeof body.name === 'string' ? { name: body.name } : {}),
        ...(typeof body.toReleaseId === 'string' ? { toReleaseId: body.toReleaseId } : {}),
        ...(typeof body.reason === 'string' ? { reason: body.reason } : {}),
      });
      await kernel.settleEvents();
      sendJson(res, 200, { release });
      return;
    },

    'releases.evaluate': async ({ principal, req, res, params }) => {
      const releases = kernel.getPort<ReleasesPort>(RELEASES_PORT);
      if (!releases) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${RELEASES_PORT}" is not loaded.`);
      const body = parseJsonBody(await readRawBody(req, maxBodyBytes));
      if (typeof body.suite !== 'string' || body.suite.trim().length === 0) {
        throw new HttpError(400, 'INVALID_RELEASE', 'suite must be a non-empty string.');
      }
      let trialLimits:
        | { readonly maxCostUsd: number; readonly maxTokens?: number; readonly maxSteps?: number }
        | undefined;
      if (body.trialLimits !== undefined) {
        if (body.trialLimits === null || typeof body.trialLimits !== 'object' || Array.isArray(body.trialLimits)) {
          throw new HttpError(400, 'INVALID_RELEASE', 'trialLimits must be an object.');
        }
        const tl = body.trialLimits as Record<string, unknown>;
        if (typeof tl.maxCostUsd !== 'number' || !Number.isFinite(tl.maxCostUsd) || tl.maxCostUsd <= 0) {
          throw new HttpError(400, 'INVALID_RELEASE', 'trialLimits.maxCostUsd must be a positive finite number.');
        }
        if (tl.maxTokens !== undefined && (typeof tl.maxTokens !== 'number' || !Number.isInteger(tl.maxTokens) || tl.maxTokens <= 0)) {
          throw new HttpError(400, 'INVALID_RELEASE', 'trialLimits.maxTokens must be a positive integer.');
        }
        if (tl.maxSteps !== undefined && (typeof tl.maxSteps !== 'number' || !Number.isInteger(tl.maxSteps) || tl.maxSteps <= 0)) {
          throw new HttpError(400, 'INVALID_RELEASE', 'trialLimits.maxSteps must be a positive integer.');
        }
        trialLimits = {
          maxCostUsd: tl.maxCostUsd,
          ...(typeof tl.maxTokens === 'number' ? { maxTokens: tl.maxTokens } : {}),
          ...(typeof tl.maxSteps === 'number' ? { maxSteps: tl.maxSteps } : {}),
        };
      }
      const release = await releases.evaluateRelease(makeContext(principal, req), {
        releaseId: params.id!,
        suite: body.suite.trim(),
        ...(typeof body.repeats === 'number' && Number.isInteger(body.repeats) && body.repeats > 0
          ? { repeats: body.repeats }
          : {}),
        ...(body.criteria && typeof body.criteria === 'object' && !Array.isArray(body.criteria)
          ? { criteria: body.criteria as ReleaseGateCriteria }
          : {}),
        ...(typeof body.maxJudgeCostUsd === 'number' && Number.isFinite(body.maxJudgeCostUsd)
          ? { maxJudgeCostUsd: body.maxJudgeCostUsd }
          : {}),
        ...(trialLimits !== undefined ? { trialLimits } : {}),
        ...(typeof body.pairWith === 'string' && body.pairWith.trim().length > 0
          ? { pairWith: body.pairWith.trim() }
          : {}),
        ...(typeof body.deadlineMs === 'number' && Number.isFinite(body.deadlineMs) && body.deadlineMs > 0
          ? { deadlineMs: body.deadlineMs }
          : {}),
      });
      await kernel.settleEvents();
      sendJson(res, 200, { release });
      return;
    },

    'releases.promote': async ({ principal, req, res, params }) => {
      const releases = kernel.getPort<ReleasesPort>(RELEASES_PORT);
      if (!releases) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${RELEASES_PORT}" is not loaded.`);
      const body = parseJsonBody(await readRawBody(req, maxBodyBytes));
      const release = await releases.promote(makeContext(principal, req), {
        releaseId: params.id!,
        ...(typeof body.evalRunId === 'string' ? { evalRunId: body.evalRunId } : {}),
        ...(body.criteria && typeof body.criteria === 'object' && !Array.isArray(body.criteria)
          ? { criteria: body.criteria as ReleaseGateCriteria }
          : {}),
        ...(body.allowCostIncrease === true ? { allowCostIncrease: true } : {}),
        ...(body.bootstrap === true ? { bootstrap: true } : {}),
      });
      await kernel.settleEvents();
      sendJson(res, 200, { release });
      return;
    },

    'releases.revoke': async ({ principal, req, res, params }) => {
      const releases = kernel.getPort<ReleasesPort>(RELEASES_PORT);
      if (!releases) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${RELEASES_PORT}" is not loaded.`);
      const body = parseJsonBody(await readRawBody(req, maxBodyBytes));
      if (typeof body.reason !== 'string' || body.reason.trim().length === 0) {
        throw new HttpError(400, 'INVALID_RELEASE', 'Revoke reason must be a non-empty string.');
      }
      const release = await releases.revokeRelease(makeContext(principal, req), {
        releaseId: params.id!,
        reason: body.reason.trim(),
      });
      await kernel.settleEvents();
      sendJson(res, 200, { release });
      return;
    },

    'releases.canary.start': async ({ principal, req, res, params }) => {
      const releases = kernel.getPort<ReleasesPort>(RELEASES_PORT);
      if (!releases?.startCanary) {
        throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${RELEASES_PORT}" with startCanary is not loaded.`);
      }
      const raw = await readRawBody(req, maxBodyBytes);
      const body = raw.trim().length > 0 ? parseJsonBody(raw) : {};
      const input: StartCanaryInput = {
        releaseId: params.id!,
        ...(typeof body.evalRunId === 'string' ? { evalRunId: body.evalRunId } : {}),
        ...(body.criteria !== null && typeof body.criteria === 'object' ? { criteria: body.criteria as ReleaseGateCriteria } : {}),
        ...(body.allowCostIncrease === true ? { allowCostIncrease: true } : {}),
        ...(body.policy !== null && typeof body.policy === 'object' ? { policy: body.policy as Partial<CanaryPolicy> } : {}),
      };
      const release = await releases.startCanary(makeContext(principal, req), input);
      await kernel.settleEvents();
      sendJson(res, 200, { release });
      return;
    },

    'releases.canary.get': async ({ principal, req, res, params }) => {
      const releases = kernel.getPort<ReleasesPort>(RELEASES_PORT);
      if (!releases) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${RELEASES_PORT}" is not loaded.`);
      const [release] = await releases.listReleases(makeContext(principal, req), { name: params.name!, state: 'canary' });
      if (!release) throw new HttpError(404, 'RELEASE_NOT_FOUND', `Release name "${params.name}" has no release in canary.`);
      sendJson(res, 200, { release });
      return;
    },

    'releases.canary.abort': async ({ principal, req, res, params }) => {
      const releases = kernel.getPort<ReleasesPort>(RELEASES_PORT);
      if (!releases?.abortCanary) {
        throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${RELEASES_PORT}" with abortCanary is not loaded.`);
      }
      const body = parseJsonBody(await readRawBody(req, maxBodyBytes));
      if (typeof body.reason !== 'string' || body.reason.trim().length === 0) {
        throw new HttpError(400, 'INVALID_RELEASE', 'Canary abort reason must be a non-empty string.');
      }
      const release = await releases.abortCanary(makeContext(principal, req), { name: params.name!, reason: body.reason.trim() });
      await kernel.settleEvents();
      sendJson(res, 200, { release });
      return;
    },

    // evals@1
    'evals.suites.list': async ({ principal, req, res }) => {
      const evals = kernel.getPort<EvalsPort>(EVALS_PORT);
      if (!evals) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${EVALS_PORT}" is not loaded.`);
      const suites = await evals.listSuites(makeContext(principal, req));
      sendJson(res, 200, { suites });
      return;
    },

    'evals.suites.configure': async ({ principal, req, res, params }) => {
      const evals = kernel.getPort<EvalsPort>(EVALS_PORT);
      if (!evals?.configureSuite) {
        throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${EVALS_PORT}" does not support configureSuite.`);
      }
      const suiteName = params.suite!;
      if (!EVAL_SUITE_NAME_RE.test(suiteName)) {
        throw new HttpError(
          400,
          'INVALID_EVAL_SUITE',
          `Suite name "${suiteName}" must be 1-64 letters, digits, ".", "_" or "-".`
        );
      }
      const body = parseJsonBody(await readRawBody(req, maxBodyBytes));
      if (body.kind !== undefined && body.kind !== 'replay' && body.kind !== 'trial') {
        throw new HttpError(400, 'INVALID_EVAL_SUITE', 'Suite kind must be "replay" or "trial".');
      }
      if (body.heldOut !== undefined && typeof body.heldOut !== 'boolean') {
        throw new HttpError(400, 'INVALID_EVAL_SUITE', 'Suite heldOut must be a boolean.');
      }
      if (body.locked !== undefined && typeof body.locked !== 'boolean') {
        throw new HttpError(400, 'INVALID_EVAL_SUITE', 'Suite locked must be a boolean.');
      }
      if (body.description !== undefined && typeof body.description !== 'string') {
        throw new HttpError(400, 'INVALID_EVAL_SUITE', 'Suite description must be a string.');
      }
      const suite = await evals.configureSuite(makeContext(principal, req), suiteName, {
        ...(body.kind !== undefined ? { kind: body.kind } : {}),
        ...(typeof body.heldOut === 'boolean' ? { heldOut: body.heldOut } : {}),
        ...(typeof body.locked === 'boolean' ? { locked: body.locked } : {}),
        ...(typeof body.description === 'string' ? { description: body.description } : {}),
      });
      await kernel.settleEvents();
      sendJson(res, 200, { suite });
      return;
    },

    'evals.cases.list': async ({ principal, req, res, params }) => {
      const evals = kernel.getPort<EvalsPort>(EVALS_PORT);
      if (!evals) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${EVALS_PORT}" is not loaded.`);
      const cases = await evals.listCases(makeContext(principal, req), params.suite!);
      sendJson(res, 200, { cases });
      return;
    },

    'evals.capture': async ({ principal, req, res }) => {
      const evals = kernel.getPort<EvalsPort>(EVALS_PORT);
      if (!evals) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${EVALS_PORT}" is not loaded.`);
      const body = parseJsonBody(await readRawBody(req, maxBodyBytes));
      if (typeof body.suite !== 'string' || body.suite.trim().length === 0) {
        throw new HttpError(400, 'INVALID_EVAL_CAPTURE', 'suite must be a non-empty string.');
      }
      if (typeof body.runId !== 'string' && typeof body.taskId !== 'string') {
        throw new HttpError(400, 'INVALID_EVAL_CAPTURE', 'Either runId or taskId is required.');
      }
      const evalCase = await evals.captureCase(makeContext(principal, req), {
        suite: body.suite.trim(),
        ...(typeof body.runId === 'string' ? { runId: body.runId } : {}),
        ...(typeof body.taskId === 'string' ? { taskId: body.taskId } : {}),
        ...(typeof body.name === 'string' ? { name: body.name } : {}),
        ...(body.heldOut === true ? { heldOut: true } : {}),
        ...(body.expect && typeof body.expect === 'object' && !Array.isArray(body.expect)
          ? { expect: body.expect as EvalExpectation }
          : {}),
      });
      await kernel.settleEvents();
      sendJson(res, 201, { evalCase });
      return;
    },

    'evals.suites.run': async ({ principal, req, res, params }) => {
      const evals = kernel.getPort<EvalsPort>(EVALS_PORT);
      if (!evals) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${EVALS_PORT}" is not loaded.`);
      const body = parseJsonBody(await readRawBody(req, maxBodyBytes));
      const report = await evals.runSuite(makeContext(principal, req), params.suite!, {
        ...(typeof body.repeats === 'number' && Number.isInteger(body.repeats) && body.repeats > 0
          ? { repeats: body.repeats }
          : {}),
        ...(typeof body.agentDefId === 'string' ? { agentDefId: body.agentDefId } : {}),
        ...(typeof body.maxJudgeCostUsd === 'number' && Number.isFinite(body.maxJudgeCostUsd)
          ? { maxJudgeCostUsd: body.maxJudgeCostUsd }
          : {}),
      });
      await kernel.settleEvents();
      sendJson(res, 200, { report });
      return;
    },

    'evals.runs.get': async ({ principal, req, res, params }) => {
      const evals = kernel.getPort<EvalsPort>(EVALS_PORT);
      if (!evals) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${EVALS_PORT}" is not loaded.`);
      const report = await evals.getReport(makeContext(principal, req), params.id!);
      if (!report) throw new HttpError(404, 'EVAL_RUN_NOT_FOUND', `Eval run "${params.id}" was not found.`);
      sendJson(res, 200, { report });
      return;
    },

    'evals.trial_cases.list': async ({ principal, req, res, params }) => {
      const evals = kernel.getPort<EvalsPort>(EVALS_PORT);
      if (!evals?.listTrialCases) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${EVALS_PORT}" does not support trial suites.`);
      const cases = await evals.listTrialCases(makeContext(principal, req), params.suite!);
      sendJson(res, 200, { cases });
      return;
    },

    'evals.trial_cases.create': async ({ principal, req, res, params }) => {
      const evals = kernel.getPort<EvalsPort>(EVALS_PORT);
      if (!evals?.createTrialCase) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${EVALS_PORT}" does not support trial suites.`);
      const body = parseJsonBody(await readRawBody(req, maxBodyBytes));
      if (typeof body.name !== 'string' || body.name.trim().length === 0) {
        throw new HttpError(400, 'INVALID_EVAL_TRIAL', 'Trial case name must be a non-empty string.');
      }
      const rawInput = body.input as Record<string, unknown> | undefined;
      if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput) || typeof rawInput.prompt !== 'string') {
        throw new HttpError(400, 'INVALID_EVAL_TRIAL', 'Trial case input.prompt must be a string.');
      }
      const rawCheck = body.check as Record<string, unknown> | undefined;
      if (!rawCheck || typeof rawCheck !== 'object' || Array.isArray(rawCheck)) {
        throw new HttpError(400, 'INVALID_EVAL_TRIAL', 'Trial case check must be an object.');
      }
      const trialCase = await evals.createTrialCase(
        makeContext(principal, req),
        params.suite!,
        {
          name: body.name,
          input: rawInput as unknown as CreateTrialCaseInput['input'],
          check: rawCheck as unknown as CreateTrialCaseInput['check'],
          ...(typeof body.sourceRunId === 'string' && body.sourceRunId.trim().length > 0
            ? { sourceRunId: body.sourceRunId.trim() }
            : {}),
        }
      );
      await kernel.settleEvents();
      sendJson(res, 201, { trialCase });
      return;
    },

    'evals.trial_runs.start': async ({ principal, req, res, params }) => {
      const evals = kernel.getPort<EvalsPort>(EVALS_PORT);
      if (!evals?.startTrialRun) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${EVALS_PORT}" does not support trial runs.`);
      const body = parseJsonBody(await readRawBody(req, maxBodyBytes));
      const rawLimits = body.limits as Record<string, unknown> | undefined;
      if (!rawLimits || typeof rawLimits !== 'object' || Array.isArray(rawLimits) || typeof rawLimits.maxCostUsd !== 'number') {
        throw new HttpError(400, 'EVAL_TRIAL_BUDGET_REQUIRED', 'startTrialRun requires limits.maxCostUsd.');
      }
      const target = parseOptionalTargetRef(body.target, 'INVALID_EVAL_TRIAL', 'target');
      const pairWithTarget = parseOptionalTargetRef(body.pairWithTarget, 'INVALID_EVAL_TRIAL', 'pairWithTarget');
      const options: StartTrialRunOptions = {
        limits: {
          maxCostUsd: rawLimits.maxCostUsd,
          ...(typeof rawLimits.maxTokens === 'number' ? { maxTokens: rawLimits.maxTokens } : {}),
          ...(typeof rawLimits.maxSteps === 'number' ? { maxSteps: rawLimits.maxSteps } : {}),
        },
        ...(typeof body.repeats === 'number' ? { repeats: body.repeats } : {}),
        ...(typeof body.agentDefId === 'string' ? { agentDefId: body.agentDefId } : {}),
        ...(target !== undefined ? { target } : {}),
        ...(typeof body.pairWith === 'string' ? { pairWith: body.pairWith } : {}),
        ...(pairWithTarget !== undefined ? { pairWithTarget } : {}),
        ...(typeof body.deadlineMs === 'number' ? { deadlineMs: body.deadlineMs } : {}),
        ...(typeof body.costIncreaseThresholdRatio === 'number'
          ? { costIncreaseThresholdRatio: body.costIncreaseThresholdRatio }
          : {}),
        ...(typeof body.maxJudgeCostUsd === 'number' ? { maxJudgeCostUsd: body.maxJudgeCostUsd } : {}),
      };
      const report = await evals.startTrialRun(makeContext(principal, req), params.suite!, options);
      await kernel.settleEvents();
      sendJson(res, 202, { report });
      return;
    },

    'evals.trial_runs.cancel': async ({ principal, req, res, params }) => {
      const evals = kernel.getPort<EvalsPort>(EVALS_PORT);
      if (!evals?.cancelTrialRun) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${EVALS_PORT}" does not support trial runs.`);
      const report = await evals.cancelTrialRun(makeContext(principal, req), params.id!);
      await kernel.settleEvents();
      sendJson(res, 200, { report });
      return;
    },

    // versioned targets (executor@1, skills@1, rules@1, model-router@1)
    'agent_defs.list': async ({ principal, req, res, parsedUrl }) => {
      const executor = kernel.getPort<ExecutorPort>(EXECUTOR_PORT);
      if (!executor?.listAgentDefs || !executor.getActiveAgentDef) {
        throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${EXECUTOR_PORT}" does not support agent definitions.`);
      }
      const name = parsedUrl.searchParams.get('name')?.trim() || undefined;
      const ctx = makeContext(principal, req);
      const agentDefs = await executor.listAgentDefs(ctx, name);
      const active = await executor.getActiveAgentDef(ctx, name);
      sendJson(res, 200, { agentDefs, active: active ?? null } satisfies AgentDefListResponse);
      return;
    },

    'agent_defs.register': async ({ principal, req, res }) => {
      const executor = kernel.getPort<ExecutorPort>(EXECUTOR_PORT);
      if (!executor?.registerAgentDef || !executor.setActiveAgentDef) {
        throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${EXECUTOR_PORT}" does not support agent definitions.`);
      }
      const body = parseJsonBody(await readRawBody(req, maxBodyBytes));
      if (typeof body.instructions !== 'string' || body.instructions.trim().length === 0) {
        throw new HttpError(400, 'INVALID_AGENT_DEF', 'Field "instructions" must be a non-empty string.');
      }
      let toolAllowlist: string[] | undefined;
      if (body.toolAllowlist !== undefined) {
        if (
          !Array.isArray(body.toolAllowlist) ||
          body.toolAllowlist.some((t) => typeof t !== 'string' || t.trim().length === 0)
        ) {
          throw new HttpError(400, 'INVALID_AGENT_DEF', 'Field "toolAllowlist" must be an array of non-empty strings.');
        }
        toolAllowlist = (body.toolAllowlist as string[]).map((t) => t.trim());
      }
      if (body.maxSteps !== undefined && (typeof body.maxSteps !== 'number' || !Number.isInteger(body.maxSteps) || body.maxSteps < 1)) {
        throw new HttpError(400, 'INVALID_AGENT_DEF', 'Field "maxSteps" must be a positive integer.');
      }
      if (body.temperature !== undefined && (typeof body.temperature !== 'number' || !Number.isFinite(body.temperature) || body.temperature < 0 || body.temperature > 2)) {
        throw new HttpError(400, 'INVALID_AGENT_DEF', 'Field "temperature" must be a finite number in [0, 2].');
      }
      if (body.activate === true) {
        assertReleaseGateAllowsDirectActivation(kernel, { kind: 'agent_def', promoteHint: RELEASE_PROMOTE_HINT });
      }
      const ctx = makeContext(principal, req);
      const agentDef = await executor.registerAgentDef(ctx, {
        ...(typeof body.name === 'string' && body.name.trim().length > 0 ? { name: body.name.trim() } : {}),
        instructions: body.instructions,
        ...(typeof body.model === 'string' && body.model.trim().length > 0 ? { model: body.model.trim() } : {}),
        ...(toolAllowlist !== undefined ? { toolAllowlist } : {}),
        ...(typeof body.maxSteps === 'number' ? { maxSteps: body.maxSteps } : {}),
        ...(typeof body.temperature === 'number' ? { temperature: body.temperature } : {}),
      });
      const active =
        body.activate === true
          ? await executor.setActiveAgentDef(ctx, {
              agentDefId: agentDef.id,
              ...(body.setAsDefault === true ? { setAsDefault: true } : {}),
            })
          : undefined;
      await kernel.settleEvents();
      sendJson(res, 201, { agentDef, ...(active ? { active } : {}) } satisfies AgentDefCreatedResponse);
      return;
    },

    'skills.list': async ({ principal, req, res, parsedUrl }) => {
      const skills = kernel.getPort<SkillsPort>(SKILLS_PORT);
      if (!skills) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${SKILLS_PORT}" is not loaded.`);
      const name = parsedUrl.searchParams.get('name')?.trim() || undefined;
      const ctx = makeContext(principal, req);
      const list = await skills.listSkills(ctx, name);
      const activeSkills = await skills.listActiveSkills(ctx);
      sendJson(res, 200, { skills: list, activeSkills });
      return;
    },

    'skills.register': async ({ principal, req, res }) => {
      const skills = kernel.getPort<SkillsPort>(SKILLS_PORT);
      if (!skills) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${SKILLS_PORT}" is not loaded.`);
      const body = parseJsonBody(await readRawBody(req, maxBodyBytes));
      for (const reqKey of ['name', 'workKind', 'title', 'instructions'] as const) {
        if (typeof body[reqKey] !== 'string' || (body[reqKey] as string).trim().length === 0) {
          throw new HttpError(400, 'INVALID_SKILL', `Field "${reqKey}" must be a non-empty string.`);
        }
      }
      let triggers: string[] | undefined;
      if (body.triggers !== undefined) {
        if (!Array.isArray(body.triggers) || body.triggers.some((t) => typeof t !== 'string' || t.trim().length === 0)) {
          throw new HttpError(400, 'INVALID_SKILL', 'Field "triggers" must be an array of non-empty strings.');
        }
        triggers = (body.triggers as string[]).map((t) => t.trim());
      }
      let script: SkillScriptSpec | undefined;
      if (body.script !== undefined) {
        if (
          body.script === null ||
          typeof body.script !== 'object' ||
          Array.isArray(body.script) ||
          typeof (body.script as Record<string, unknown>).command !== 'string' ||
          ((body.script as Record<string, unknown>).command as string).trim().length === 0
        ) {
          throw new HttpError(400, 'INVALID_SKILL', 'Field "script" must be an object with non-empty "command".');
        }
        script = body.script as SkillScriptSpec;
      }
      if (body.activate === true) {
        assertReleaseGateAllowsDirectActivation(kernel, { kind: 'skill', promoteHint: RELEASE_PROMOTE_HINT });
      }
      const ctx = makeContext(principal, req);
      const skill = await skills.registerSkill(ctx, {
        name: (body.name as string).trim(),
        workKind: (body.workKind as string).trim(),
        title: (body.title as string).trim(),
        instructions: body.instructions as string,
        ...(triggers !== undefined ? { triggers } : {}),
        ...(script !== undefined ? { script } : {}),
      });
      const active = body.activate === true ? await skills.setActiveSkill(ctx, { skillVersionId: skill.id }) : undefined;
      await kernel.settleEvents();
      sendJson(res, 201, { skill, ...(active ? { active } : {}) });
      return;
    },

    'rules.list': async ({ principal, req, res, parsedUrl }) => {
      const rules = kernel.getPort<RulesPort>(RULES_PORT);
      if (!rules) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${RULES_PORT}" is not loaded.`);
      const name = parsedUrl.searchParams.get('name')?.trim() || undefined;
      const ctx = makeContext(principal, req);
      const ruleTables = await rules.listRuleTables(ctx, name);
      const activeRuleTables = await rules.listActiveRuleTables(ctx);
      sendJson(res, 200, { ruleTables, activeRuleTables });
      return;
    },

    'rules.register': async ({ principal, req, res }) => {
      const rules = kernel.getPort<RulesPort>(RULES_PORT);
      if (!rules) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${RULES_PORT}" is not loaded.`);
      const body = parseJsonBody(await readRawBody(req, maxBodyBytes));
      if (typeof body.name !== 'string' || body.name.trim().length === 0) {
        throw new HttpError(400, 'INVALID_RULE_TABLE', 'Field "name" must be a non-empty string.');
      }
      if (typeof body.domain !== 'string' || body.domain.trim().length === 0) {
        throw new HttpError(400, 'INVALID_RULE_TABLE', 'Field "domain" must be a non-empty string.');
      }
      if (!Array.isArray(body.rules) || body.rules.some((r) => r === null || typeof r !== 'object' || Array.isArray(r))) {
        throw new HttpError(400, 'INVALID_RULE_TABLE', 'Field "rules" must be an array of rule objects.');
      }
      if (body.activate === true) {
        assertReleaseGateAllowsDirectActivation(kernel, { kind: 'rule_table', promoteHint: RELEASE_PROMOTE_HINT });
      }
      const ctx = makeContext(principal, req);
      // The kit's coded INVALID_RULE_TABLE refusal maps to 400; anything else stays an internal error.
      const ruleTable = await rules.registerRuleTable(ctx, {
        name: body.name.trim(),
        domain: body.domain.trim(),
        rules: body.rules as readonly DeclarativeRule[],
      });
      const active =
        body.activate === true ? await rules.setActiveRuleTable(ctx, { ruleTableVersionId: ruleTable.id }) : undefined;
      await kernel.settleEvents();
      sendJson(res, 201, { ruleTable, ...(active ? { active } : {}) });
      return;
    },

    'model_routes.list': async ({ principal, req, res, parsedUrl }) => {
      const router = kernel.getPort<ModelRouterPort>(MODEL_ROUTER_PORT);
      if (!router) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${MODEL_ROUTER_PORT}" is not loaded.`);
      const name = parsedUrl.searchParams.get('name')?.trim() || undefined;
      const ctx = makeContext(principal, req);
      const routes = await router.listRoutes(ctx);
      const routeVersions = router.listRouteVersions ? await router.listRouteVersions(ctx, name) : [];
      const active =
        name !== undefined && router.getActiveRouteVersion ? await router.getActiveRouteVersion(ctx, name) : undefined;
      sendJson(res, 200, {
        routes,
        routeVersions,
        ...(name !== undefined ? { active: active ?? null } : {}),
      });
      return;
    },

    'model_routes.register': async ({ principal, req, res }) => {
      const router = kernel.getPort<ModelRouterPort>(MODEL_ROUTER_PORT);
      if (!router?.registerRouteVersion || !router.setActiveRouteVersion) {
        throw new HttpError(
          503,
          'PORT_UNAVAILABLE',
          `Port "${MODEL_ROUTER_PORT}" does not support versioned model routes.`
        );
      }
      const body = parseJsonBody(await readRawBody(req, maxBodyBytes));
      if (typeof body.name !== 'string' || body.name.trim().length === 0) {
        throw new HttpError(400, 'INVALID_MODEL_ROUTE', 'Field "name" must be a non-empty string.');
      }
      if (
        !Array.isArray(body.candidates) ||
        body.candidates.length === 0 ||
        body.candidates.some((c) => typeof c !== 'string' || c.trim().length === 0)
      ) {
        throw new HttpError(400, 'INVALID_MODEL_ROUTE', 'Field "candidates" must be a non-empty array of strings.');
      }
      for (const key of ['maxInputUsdPerMillion', 'maxOutputUsdPerMillion'] as const) {
        if (body[key] !== undefined && (typeof body[key] !== 'number' || !Number.isFinite(body[key]) || (body[key] as number) <= 0)) {
          throw new HttpError(400, 'INVALID_MODEL_ROUTE', `Field "${key}" must be a positive finite number.`);
        }
      }
      if (body.activate === true) {
        assertReleaseGateAllowsDirectActivation(kernel, { kind: 'model_route', promoteHint: RELEASE_PROMOTE_HINT });
      }
      const ctx = makeContext(principal, req);
      const routeVersion = await router.registerRouteVersion(ctx, {
        name: body.name.trim(),
        candidates: (body.candidates as string[]).map((c) => c.trim()),
        ...(typeof body.maxInputUsdPerMillion === 'number'
          ? { maxInputUsdPerMillion: body.maxInputUsdPerMillion }
          : {}),
        ...(typeof body.maxOutputUsdPerMillion === 'number'
          ? { maxOutputUsdPerMillion: body.maxOutputUsdPerMillion }
          : {}),
        ...(typeof body.requireTools === 'boolean' ? { requireTools: body.requireTools } : {}),
        ...(typeof body.requireJsonSchema === 'boolean' ? { requireJsonSchema: body.requireJsonSchema } : {}),
      });
      const active =
        body.activate === true
          ? await router.setActiveRouteVersion(ctx, { routeVersionId: routeVersion.id })
          : undefined;
      await kernel.settleEvents();
      sendJson(res, 201, { routeVersion, ...(active ? { active } : {}) });
      return;
    },

    'constraints.list': async ({ principal, req, res, parsedUrl }) => {
      const constraints = kernel.getPort<ConstraintsPort>(CONSTRAINTS_PORT);
      if (!constraints) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${CONSTRAINTS_PORT}" is not loaded.`);
      const name = parsedUrl.searchParams.get('name')?.trim() || undefined;
      const ctx = makeContext(principal, req);
      const constraintSets = await constraints.listConstraintSets(ctx, name);
      const active =
        name !== undefined ? await constraints.getActiveConstraintSet(ctx, name) : await constraints.listActiveConstraintSets(ctx);
      sendJson(res, 200, { constraintSets, active: active ?? null });
      return;
    },

    'constraints.register': async ({ principal, req, res }) => {
      const constraints = kernel.getPort<ConstraintsPort>(CONSTRAINTS_PORT);
      if (!constraints) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${CONSTRAINTS_PORT}" is not loaded.`);
      const body = parseJsonBody(await readRawBody(req, maxBodyBytes));
      if (typeof body.name !== 'string' || body.name.trim().length === 0) {
        throw new HttpError(400, 'INVALID_CONSTRAINT_SET', 'Field "name" must be a non-empty string.');
      }
      if (!Array.isArray(body.entries) || body.entries.length === 0) {
        throw new HttpError(400, 'INVALID_CONSTRAINT_SET', 'Field "entries" must be a non-empty array.');
      }
      if (body.activate === true) {
        assertReleaseGateAllowsDirectActivation(kernel, { kind: 'constraint_set', promoteHint: RELEASE_PROMOTE_HINT });
      }
      const ctx = makeContext(principal, req);
      const constraintSet = await constraints.registerConstraintSet(ctx, {
        name: body.name.trim(),
        ...(typeof body.domain === 'string' && body.domain.trim().length > 0 ? { domain: body.domain.trim() } : {}),
        entries: body.entries as readonly ConstraintEntry[],
      });
      const active =
        body.activate === true
          ? await constraints.setActiveConstraintSet(ctx, { constraintSetVersionId: constraintSet.id })
          : undefined;
      await kernel.settleEvents();
      sendJson(res, 201, { constraintSet, ...(active ? { active } : {}) });
      return;
    },

    'constraints.activate': async ({ principal, req, res }) => {
      const constraints = kernel.getPort<ConstraintsPort>(CONSTRAINTS_PORT);
      if (!constraints) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${CONSTRAINTS_PORT}" is not loaded.`);
      assertReleaseGateAllowsDirectActivation(kernel, { kind: 'constraint_set', promoteHint: RELEASE_PROMOTE_HINT });
      const body = parseJsonBody(await readRawBody(req, maxBodyBytes));
      if (typeof body.constraintSetVersionId !== 'string' || body.constraintSetVersionId.trim().length === 0) {
        throw new HttpError(400, 'INVALID_CONSTRAINT_SET', 'Field "constraintSetVersionId" must be a non-empty string.');
      }
      const active = await constraints.setActiveConstraintSet(makeContext(principal, req), {
        constraintSetVersionId: body.constraintSetVersionId.trim(),
        ...(typeof body.releaseId === 'string' && body.releaseId.trim().length > 0
          ? { releaseId: body.releaseId.trim() }
          : {}),
      });
      await kernel.settleEvents();
      sendJson(res, 200, { active });
      return;
    },
  } satisfies RouteHandlers;
}
