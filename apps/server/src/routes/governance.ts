import {
  APPROVALS_PORT,
  type ApprovalsPort,
  type ApprovalStatus,
  type DecideApprovalInput,
} from '@neusym/contract-approvals';
import {
  BUDGET_PORT,
  type BudgetLimits,
  type BudgetPort,
  type ModelUsageRecord,
  type ReserveAttemptInput,
} from '@neusym/contract-budget';
import { GRANTS_PORT, type GrantsPort, type GrantStatus } from '@neusym/contract-grants';
import {
  REVERSIBILITY_PORT,
  type ReversibilityPort,
  type ReversibilityEvidenceScope,
  type ReversibilityRule,
  type UndoTier,
} from '@neusym/contract-reversibility';
import { REVIEW_PORT, type ReviewPort, type ReviewStatus, type ReviewSubjectKind } from '@neusym/contract-review';
import { SCOPES_PORT, type ScopesPort } from '@neusym/contract-scopes';
import { type TargetStateReading, TOOLS_PORT, type ToolsPort } from '@neusym/contract-tools';
import { CHOICES_PORT, type ChoicesPort, type ChoiceStatus } from '@neusym/contract-choices';
import type { ApprovalListResponse, KillSwitchResponse, LedgerResponse, TargetStateResponse } from '@neusym/lib-server-protocol';
import type { ActionEffectKind, RuntimeContext } from '@neusym/sdk';
import { HttpError, parseJsonBody, readRawBody, sendJson } from '../http.js';
import type { RouteHandlers, RouteScope } from './scope.js';

const VALID_ACTION_EFFECTS: ReadonlySet<ActionEffectKind> = new Set(['read', 'draft', 'execute', 'commit']);

/**
 * The budget port's reserve refusals, a closed set (each a 409 a relay proxy acts on: wait, stop, or
 * fix its pricing). A code a newer provider adds is reported generically rather than echoed.
 */
function reserveRefusal(code: string, reason: string): HttpError {
  switch (code) {
    case 'BUDGET_COST_EXCEEDED':
    case 'BUDGET_COST_UNPRICED':
    case 'BUDGET_SCOPE_NOT_FOUND':
    case 'BUDGET_TOKENS_EXCEEDED':
    case 'BUDGET_VELOCITY_EXCEEDED':
    case 'FENCE_STALE':
    case 'FENCE_UNVERIFIABLE':
    case 'KILL_SWITCH_ACTIVE':
    case 'TOKENS_RESERVED':
      return new HttpError(409, code, reason);
    default:
      return new HttpError(409, 'BUDGET_RESERVATION_REFUSED', reason);
  }
}

/** Whether `attemptId` still holds a reservation on `scopeId`; a scope without a ledger is a 404. */
async function heldAttempt(budget: BudgetPort, ctx: RuntimeContext, scopeId: string, attemptId: string): Promise<boolean> {
  const ledger = await budget.getScopeBudget(ctx, scopeId);
  if (!ledger) throw new HttpError(404, 'BUDGET_SCOPE_NOT_FOUND', `Budget scope "${scopeId}" was not found.`);
  return ledger.attemptReservations !== undefined && Object.hasOwn(ledger.attemptReservations, attemptId);
}

/**
 * The routes that govern what agents may do and spend: approvals, grants and standing seals,
 * scopes, budgets and the kill switch, reversibility policies, and independent reviews.
 */
export function createGovernanceRoutes(scope: RouteScope) {
  const { kernel, ids, maxBodyBytes, makeContext, liveTargetStateHash } = scope;
  return {
    'approvals.list': async ({ principal, req, res, parsedUrl }) => {
      const approvals = kernel.getPort<ApprovalsPort>(APPROVALS_PORT);
      if (!approvals) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${APPROVALS_PORT}" is not loaded.`);
      const ctx = makeContext(principal, req);
      const status = parsedUrl.searchParams.get('status') as ApprovalStatus | null;
      const goalId = parsedUrl.searchParams.get('goalId');
      const taskId = parsedUrl.searchParams.get('taskId');
      const list = await approvals.listApprovals(ctx, {
        ...(status ? { status } : {}),
        ...(goalId ? { goalId } : {}),
        ...(taskId ? { taskId } : {}),
      });
      sendJson(res, 200, { approvals: list } satisfies ApprovalListResponse);
      return;
    },

    'approvals.get': async ({ principal, req, res, params }) => {
      const approvals = kernel.getPort<ApprovalsPort>(APPROVALS_PORT);
      if (!approvals) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${APPROVALS_PORT}" is not loaded.`);
      const ctx = makeContext(principal, req);
      const approval = await approvals.getApproval(ctx, params.id!);
      if (!approval) throw new HttpError(404, 'APPROVAL_NOT_FOUND', `Approval "${params.id}" was not found.`);
      let targetState:
        | { readonly state: unknown; readonly hash: string; readonly changed: boolean }
        | undefined;
      let targetStateUnavailable = false;
      if (approval.status === 'pending' && approval.targetStateHash !== undefined) {
        const tools = kernel.getPort<ToolsPort>(TOOLS_PORT);
        if (tools?.readTargetState) {
          try {
            const reading: TargetStateReading | undefined = await tools.readTargetState(
              ctx,
              approval.toolName,
              { ...approval.args }
            );
            if (reading) {
              targetState = {
                state: reading.state,
                hash: reading.hash,
                changed: reading.hash !== approval.targetStateHash,
              };
            }
          } catch {
            targetStateUnavailable = true;
          }
        }
      }
      sendJson(res, 200, {
        approval,
        ...(targetState !== undefined ? { targetState } : {}),
        ...(targetStateUnavailable ? { targetStateUnavailable: true } : {}),
      });
      return;
    },

    'approvals.target_state': async ({ principal, req, res, params }) => {
      const approvals = kernel.getPort<ApprovalsPort>(APPROVALS_PORT);
      if (!approvals) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${APPROVALS_PORT}" is not loaded.`);
      const tools = kernel.getPort<ToolsPort>(TOOLS_PORT);
      if (!tools?.readTargetState) {
        throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${TOOLS_PORT}" with readTargetState is not loaded.`);
      }
      const ctx = makeContext(principal, req);
      const approval = await approvals.getApproval(ctx, params.id!);
      if (!approval) throw new HttpError(404, 'APPROVAL_NOT_FOUND', `Approval "${params.id}" was not found.`);
      const reading = await tools.readTargetState(ctx, approval.toolName, { ...approval.args });
      sendJson(res, 200, {
        approvalId: approval.id,
        toolName: approval.toolName,
        expectedHash: approval.targetStateHash ?? null,
        targetState: reading
          ? {
              state: reading.state,
              hash: reading.hash,
              changed: approval.targetStateHash !== undefined ? reading.hash !== approval.targetStateHash : false,
            }
          : null,
      } satisfies TargetStateResponse);
      return;
    },

    'approvals.decide': async ({ principal, req, res, params }) => {
      const approvals = kernel.getPort<ApprovalsPort>(APPROVALS_PORT);
      if (!approvals) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${APPROVALS_PORT}" is not loaded.`);
      const body = parseJsonBody(await readRawBody(req, maxBodyBytes));
      const ctx = makeContext(principal, req);
      const shownHash = typeof body.currentTargetStateHash === 'string' ? body.currentTargetStateHash : undefined;
      const currentTargetStateHash =
        body.decision === 'approved' ? await liveTargetStateHash(ctx, params.id!, shownHash) : shownHash;
      const input: DecideApprovalInput = {
        decision: body.decision as 'approved' | 'rejected',
        ...(typeof body.reason === 'string' ? { reason: body.reason } : {}),
        ...(currentTargetStateHash !== undefined ? { currentTargetStateHash } : {}),
      };
      const approval = await approvals.decideApproval(ctx, params.id!, input);
      await kernel.settleEvents();
      sendJson(res, 200, { approval });
      return;
    },

    // choices@1: a question with closed options, answered as the caller's own actor.
    'choices.list': async ({ principal, req, res, parsedUrl }) => {
      const choices = kernel.getPort<ChoicesPort>(CHOICES_PORT);
      if (!choices) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${CHOICES_PORT}" is not loaded.`);
      const status = parsedUrl.searchParams.get('status')?.trim() || undefined;
      if (status !== undefined && status !== 'pending' && status !== 'answered' && status !== 'expired' && status !== 'cancelled') {
        throw new HttpError(400, 'INVALID_CHOICE_REQUEST', `Invalid choice status "${status}".`);
      }
      const taskId = parsedUrl.searchParams.get('taskId')?.trim() || undefined;
      const goalId = parsedUrl.searchParams.get('goalId')?.trim() || undefined;
      const list = await choices.listChoices(makeContext(principal, req), {
        ...(status !== undefined ? { status: status as ChoiceStatus } : {}),
        ...(taskId !== undefined ? { taskId } : {}),
        ...(goalId !== undefined ? { goalId } : {}),
      });
      sendJson(res, 200, { choices: list });
      return;
    },

    'choices.get': async ({ principal, req, res, params }) => {
      const choices = kernel.getPort<ChoicesPort>(CHOICES_PORT);
      if (!choices) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${CHOICES_PORT}" is not loaded.`);
      const choice = await choices.getChoice(makeContext(principal, req), params.id!);
      if (!choice) throw new HttpError(404, 'CHOICE_NOT_FOUND', `Choice "${params.id}" was not found.`);
      sendJson(res, 200, { choice });
      return;
    },

    'choices.answer': async ({ principal, req, res, params }) => {
      const choices = kernel.getPort<ChoicesPort>(CHOICES_PORT);
      if (!choices) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${CHOICES_PORT}" is not loaded.`);
      const body = parseJsonBody(await readRawBody(req, maxBodyBytes));
      if (typeof body.optionId !== 'string' || body.optionId.trim().length === 0) {
        throw new HttpError(400, 'INVALID_CHOICE_REQUEST', 'Field "optionId" must be a non-empty string.');
      }
      if (body.note !== undefined && typeof body.note !== 'string') {
        throw new HttpError(400, 'INVALID_CHOICE_REQUEST', 'Field "note" must be a string.');
      }
      // The answer is the principal's own: no field of the body names who answers.
      const choice = await choices.answerChoice(makeContext(principal, req), params.id!, {
        optionId: body.optionId.trim(),
        ...(typeof body.note === 'string' ? { note: body.note } : {}),
      });
      await kernel.settleEvents();
      sendJson(res, 200, { choice });
      return;
    },

    // budget@1
    'budget.kill_switch.get': async ({ principal, req, res }) => {
      const budget = kernel.getPort<BudgetPort>(BUDGET_PORT);
      if (!budget) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${BUDGET_PORT}" is not loaded.`);
      const enabled = await budget.isKillSwitchEnabled(makeContext(principal, req));
      sendJson(res, 200, { tenantId: principal.tenantId, enabled } satisfies KillSwitchResponse);
      return;
    },

    'budget.kill_switch.set': async ({ principal, req, res }) => {
      const budget = kernel.getPort<BudgetPort>(BUDGET_PORT);
      if (!budget) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${BUDGET_PORT}" is not loaded.`);
      const body = parseJsonBody(await readRawBody(req, maxBodyBytes));
      if (typeof body.enabled !== 'boolean') {
        throw new HttpError(400, 'INVALID_KILL_SWITCH', 'Field "enabled" must be a boolean.');
      }
      const reason = typeof body.reason === 'string' ? body.reason : undefined;
      await budget.setKillSwitch(makeContext(principal, req), body.enabled, reason);
      await kernel.settleEvents();
      sendJson(res, 200, {
        tenantId: principal.tenantId,
        enabled: body.enabled,
        ...(reason !== undefined ? { reason } : {}),
      } satisfies KillSwitchResponse);
      return;
    },

    'budget.scope.get': async ({ principal, req, res, params }) => {
      const budget = kernel.getPort<BudgetPort>(BUDGET_PORT);
      if (!budget) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${BUDGET_PORT}" is not loaded.`);
      const ledger = await budget.getScopeBudget(makeContext(principal, req), params.scopeId!);
      if (!ledger) {
        throw new HttpError(
          404,
          'BUDGET_SCOPE_NOT_FOUND',
          `Budget scope "${params.scopeId}" was not found.`
        );
      }
      sendJson(res, 200, { ledger } satisfies LedgerResponse);
      return;
    },

    'budget.scope.set': async ({ principal, req, res, params }) => {
      const budget = kernel.getPort<BudgetPort>(BUDGET_PORT);
      if (!budget) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${BUDGET_PORT}" is not loaded.`);
      const body = parseJsonBody(await readRawBody(req, maxBodyBytes));
      const source =
        body.limits !== undefined && body.limits !== null && typeof body.limits === 'object' && !Array.isArray(body.limits)
          ? (body.limits as Record<string, unknown>)
          : body;
      // setScopeBudget replaces every limit, so an empty or misspelled body would leave the scope
      // unlimited: refuse unknown keys and require at least one limit.
      const knownLimitKeys = new Set(['maxSteps', 'maxActions', 'maxTokens', 'maxCostUsd', 'maxDurationMs']);
      const unknownKeys = Object.keys(source).filter((k) => !knownLimitKeys.has(k) && !(source === body && k === 'limits'));
      if (unknownKeys.length > 0) {
        throw new HttpError(400, 'INVALID_BUDGET', `Unknown budget field(s): ${unknownKeys.join(', ')}.`);
      }
      const limits: BudgetLimits = {};
      for (const key of ['maxSteps', 'maxActions', 'maxTokens'] as const) {
        if (source[key] !== undefined) {
          if (typeof source[key] !== 'number' || !Number.isInteger(source[key]) || (source[key] as number) < 0) {
            throw new HttpError(400, 'INVALID_BUDGET', `Budget "${key}" must be a non-negative integer.`);
          }
          limits[key] = source[key] as number;
        }
      }
      if (source.maxDurationMs !== undefined) {
        if (typeof source.maxDurationMs !== 'number' || !Number.isInteger(source.maxDurationMs) || source.maxDurationMs < 1) {
          throw new HttpError(400, 'INVALID_BUDGET', 'Budget "maxDurationMs" must be a positive integer.');
        }
        limits.maxDurationMs = source.maxDurationMs;
      }
      if (source.maxCostUsd !== undefined) {
        if (typeof source.maxCostUsd !== 'number' || !Number.isFinite(source.maxCostUsd) || source.maxCostUsd < 0) {
          throw new HttpError(400, 'INVALID_BUDGET', 'Budget "maxCostUsd" must be a non-negative finite number.');
        }
        limits.maxCostUsd = source.maxCostUsd;
      }
      if (Object.keys(limits).length === 0) {
        throw new HttpError(
          400,
          'INVALID_BUDGET',
          'A scope budget needs at least one of maxSteps, maxActions, maxTokens, maxCostUsd or maxDurationMs.'
        );
      }
      const ledger = await budget.setScopeBudget(makeContext(principal, req), params.scopeId!, limits);
      await kernel.settleEvents();
      sendJson(res, 200, { ledger });
      return;
    },

    'budget.attempts.reserve': async ({ principal, req, res }) => {
      const budget = kernel.getPort<BudgetPort>(BUDGET_PORT);
      if (!budget?.reserveAttempt) {
        throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${BUDGET_PORT}" does not support reserveAttempt.`);
      }
      const body = parseJsonBody(await readRawBody(req, maxBodyBytes));
      if (typeof body.scopeId !== 'string' || body.scopeId.trim().length === 0) {
        throw new HttpError(400, 'INVALID_BUDGET', 'Field "scopeId" must be a non-empty string.');
      }
      if (typeof body.attemptId !== 'string' || body.attemptId.trim().length === 0) {
        throw new HttpError(400, 'INVALID_BUDGET', 'Field "attemptId" must be a non-empty string.');
      }
      if (typeof body.maxTokens !== 'number' || !Number.isInteger(body.maxTokens) || body.maxTokens < 1) {
        throw new HttpError(400, 'INVALID_BUDGET', 'Field "maxTokens" must be a positive integer.');
      }
      if (body.maxCostUsd !== undefined && (typeof body.maxCostUsd !== 'number' || !Number.isFinite(body.maxCostUsd) || body.maxCostUsd < 0)) {
        throw new HttpError(400, 'INVALID_BUDGET', 'Field "maxCostUsd" must be a non-negative finite number.');
      }
      if (body.claimEpoch !== undefined && (typeof body.claimEpoch !== 'number' || !Number.isInteger(body.claimEpoch) || body.claimEpoch < 0)) {
        throw new HttpError(400, 'INVALID_BUDGET', 'Field "claimEpoch" must be a non-negative integer.');
      }
      if (body.claimEpoch !== undefined && (typeof body.runId !== 'string' || body.runId.trim().length === 0)) {
        throw new HttpError(400, 'INVALID_BUDGET', 'Field "runId" is required when "claimEpoch" is provided.');
      }
      if (body.ttlMs !== undefined && (typeof body.ttlMs !== 'number' || !Number.isInteger(body.ttlMs) || body.ttlMs < 1)) {
        throw new HttpError(400, 'INVALID_BUDGET', 'Field "ttlMs" must be a positive integer.');
      }
      const input: ReserveAttemptInput = {
        scopeId: body.scopeId.trim(),
        attemptId: body.attemptId.trim(),
        ...(typeof body.runId === 'string' && body.runId.trim().length > 0 ? { runId: body.runId.trim() } : {}),
        ...(typeof body.claimEpoch === 'number' ? { claimEpoch: body.claimEpoch } : {}),
        maxTokens: body.maxTokens,
        ...(typeof body.maxCostUsd === 'number' ? { maxCostUsd: body.maxCostUsd } : {}),
        ...(typeof body.modelId === 'string' && body.modelId.trim().length > 0 ? { modelId: body.modelId.trim() } : {}),
        ...(typeof body.ttlMs === 'number' ? { ttlMs: body.ttlMs } : {}),
      };
      const result = await budget.reserveAttempt(makeContext(principal, req), input);
      await kernel.settleEvents();
      if (result.ok) {
        sendJson(res, 200, result);
      } else {
        const refusal = reserveRefusal(result.code, result.reason);
        sendJson(res, refusal.status, { ...result, error: refusal.code, message: refusal.message });
      }
      return;
    },

    'budget.attempts.settle': async ({ principal, req, res, params }) => {
      const budget = kernel.getPort<BudgetPort>(BUDGET_PORT);
      if (!budget?.settleAttempt) {
        throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${BUDGET_PORT}" does not support settleAttempt.`);
      }
      const body = parseJsonBody(await readRawBody(req, maxBodyBytes));
      if (typeof body.scopeId !== 'string' || body.scopeId.trim().length === 0) {
        throw new HttpError(400, 'INVALID_BUDGET', 'Field "scopeId" must be a non-empty string.');
      }
      const uSrc =
        body.usage !== undefined && body.usage !== null && typeof body.usage === 'object' && !Array.isArray(body.usage)
          ? (body.usage as Record<string, unknown>)
          : body;
      if (
        typeof uSrc.inputTokens !== 'number' ||
        !Number.isFinite(uSrc.inputTokens) ||
        uSrc.inputTokens < 0 ||
        typeof uSrc.outputTokens !== 'number' ||
        !Number.isFinite(uSrc.outputTokens) ||
        uSrc.outputTokens < 0 ||
        typeof uSrc.costUsd !== 'number' ||
        !Number.isFinite(uSrc.costUsd) ||
        uSrc.costUsd < 0
      ) {
        throw new HttpError(
          400,
          'INVALID_BUDGET',
          'Fields "inputTokens", "outputTokens", and "costUsd" must be non-negative finite numbers.'
        );
      }
      const usage: ModelUsageRecord = {
        inputTokens: uSrc.inputTokens,
        outputTokens: uSrc.outputTokens,
        costUsd: uSrc.costUsd,
      };
      const ledger = await budget.settleAttempt(
        makeContext(principal, req),
        body.scopeId.trim(),
        params.attemptId!,
        usage
      );
      await kernel.settleEvents();
      sendJson(res, 200, { ledger: ledger ?? null });
      return;
    },

    'budget.attempts.uncertain': async ({ principal, req, res, params }) => {
      const budget = kernel.getPort<BudgetPort>(BUDGET_PORT);
      if (!budget?.markAttemptUncertain) {
        throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${BUDGET_PORT}" does not support markAttemptUncertain.`);
      }
      const body = parseJsonBody(await readRawBody(req, maxBodyBytes));
      if (typeof body.scopeId !== 'string' || body.scopeId.trim().length === 0) {
        throw new HttpError(400, 'INVALID_BUDGET', 'Field "scopeId" must be a non-empty string.');
      }
      if (typeof body.reason !== 'string' || body.reason.trim().length === 0) {
        throw new HttpError(400, 'INVALID_BUDGET', 'Field "reason" must be a non-empty string.');
      }
      const scopeId = body.scopeId.trim();
      const held = await heldAttempt(budget, makeContext(principal, req), scopeId, params.attemptId!);
      if (!held) {
        throw new HttpError(404, 'ATTEMPT_NOT_FOUND', `Attempt "${params.attemptId}" holds no reservation on scope "${scopeId}".`);
      }
      await budget.markAttemptUncertain(
        makeContext(principal, req),
        scopeId,
        params.attemptId!,
        body.reason.trim()
      );
      await kernel.settleEvents();
      sendJson(res, 200, { scopeId, attemptId: params.attemptId!, state: 'uncertain' });
      return;
    },

    'budget.attempts.release': async ({ principal, req, res, params }) => {
      const budget = kernel.getPort<BudgetPort>(BUDGET_PORT);
      if (!budget?.releaseAttempt) {
        throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${BUDGET_PORT}" does not support releaseAttempt.`);
      }
      const body = parseJsonBody(await readRawBody(req, maxBodyBytes));
      if (typeof body.scopeId !== 'string' || body.scopeId.trim().length === 0) {
        throw new HttpError(400, 'INVALID_BUDGET', 'Field "scopeId" must be a non-empty string.');
      }
      const scopeId = body.scopeId.trim();
      // Idempotent for a relay that retries: an attempt holding nothing (already settled or released)
      // answers released: false; only an unknown scope is a 404.
      const held = await heldAttempt(budget, makeContext(principal, req), scopeId, params.attemptId!);
      if (held) await budget.releaseAttempt(makeContext(principal, req), scopeId, params.attemptId!);
      await kernel.settleEvents();
      sendJson(res, 200, { scopeId, attemptId: params.attemptId!, released: held });
      return;
    },

    // grants@1
    'grants.list': async ({ principal, req, res, parsedUrl }) => {
      const grants = kernel.getPort<GrantsPort>(GRANTS_PORT);
      if (!grants) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${GRANTS_PORT}" is not loaded.`);
      const goalId = parsedUrl.searchParams.get('goalId')?.trim() || undefined;
      const statusRaw = parsedUrl.searchParams.get('status');
      if (
        statusRaw !== null &&
        statusRaw !== 'active' &&
        statusRaw !== 'revoked' &&
        statusRaw !== 'spent' &&
        statusRaw !== 'expired'
      ) {
        throw new HttpError(400, 'INVALID_URL', `Invalid grant status "${statusRaw}".`);
      }
      const includeSeals = parsedUrl.searchParams.get('includeSeals') === 'true';
      const ctx = makeContext(principal, req);
      const list = await grants.listGrants(ctx, {
        ...(goalId !== undefined ? { goalId } : {}),
        ...(statusRaw !== null ? { status: statusRaw as GrantStatus } : {}),
      });
      const standingSeals = includeSeals && grants.listStandingSeals ? await grants.listStandingSeals(ctx) : undefined;
      sendJson(res, 200, {
        grants: list,
        ...(standingSeals !== undefined ? { standingSeals } : {}),
      });
      return;
    },

    'grants.issue': async ({ principal, req, res }) => {
      const grants = kernel.getPort<GrantsPort>(GRANTS_PORT);
      if (!grants) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${GRANTS_PORT}" is not loaded.`);
      const body = parseJsonBody(await readRawBody(req, maxBodyBytes));
      if (
        !Array.isArray(body.tools) ||
        body.tools.length === 0 ||
        body.tools.some((t) => typeof t !== 'string' || t.trim().length === 0)
      ) {
        throw new HttpError(400, 'INVALID_GRANT', 'Field "tools" must be a non-empty array of strings.');
      }
      let effects: ActionEffectKind[] | undefined;
      if (body.effects !== undefined) {
        if (
          !Array.isArray(body.effects) ||
          body.effects.length === 0 ||
          body.effects.some((e) => typeof e !== 'string' || !VALID_ACTION_EFFECTS.has(e as ActionEffectKind))
        ) {
          throw new HttpError(400, 'INVALID_GRANT', 'Field "effects" must be a non-empty array of valid action effects.');
        }
        effects = [...new Set(body.effects as ActionEffectKind[])];
      }
      for (const intKey of ['goalRevision', 'maxUses'] as const) {
        if (body[intKey] !== undefined && (typeof body[intKey] !== 'number' || !Number.isInteger(body[intKey]) || (body[intKey] as number) < 1)) {
          throw new HttpError(400, 'INVALID_GRANT', `Field "${intKey}" must be a positive integer.`);
        }
      }
      if (body.expiresAtMs !== undefined && (typeof body.expiresAtMs !== 'number' || !Number.isFinite(body.expiresAtMs))) {
        throw new HttpError(400, 'INVALID_GRANT', 'Field "expiresAtMs" must be a finite number.');
      }
      const grant = await grants.issueGrant(makeContext(principal, req), {
        ...(typeof body.id === 'string' && body.id.trim().length > 0 ? { id: body.id.trim() } : {}),
        ...(typeof body.policyVersion === 'string' && body.policyVersion.trim().length > 0
          ? { policyVersion: body.policyVersion.trim() }
          : {}),
        ...(typeof body.actorId === 'string' && body.actorId.trim().length > 0 ? { actorId: body.actorId.trim() } : {}),
        ...(typeof body.goalId === 'string' && body.goalId.trim().length > 0 ? { goalId: body.goalId.trim() } : {}),
        ...(typeof body.goalRevision === 'number' ? { goalRevision: body.goalRevision } : {}),
        ...(typeof body.paramsHash === 'string' && body.paramsHash.trim().length > 0
          ? { paramsHash: body.paramsHash.trim() }
          : {}),
        ...(typeof body.opKey === 'string' && body.opKey.trim().length > 0 ? { opKey: body.opKey.trim() } : {}),
        ...(typeof body.taskId === 'string' && body.taskId.trim().length > 0 ? { taskId: body.taskId.trim() } : {}),
        tools: (body.tools as string[]).map((t) => t.trim()),
        ...(effects !== undefined ? { effects } : {}),
        ...(typeof body.maxUses === 'number' ? { maxUses: body.maxUses } : {}),
        ...(typeof body.expiresAtMs === 'number' ? { expiresAtMs: body.expiresAtMs } : {}),
      });
      await kernel.settleEvents();
      sendJson(res, 201, { grant });
      return;
    },

    'grants.revoke': async ({ principal, req, res, params }) => {
      const grants = kernel.getPort<GrantsPort>(GRANTS_PORT);
      if (!grants) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${GRANTS_PORT}" is not loaded.`);
      const body = parseJsonBody(await readRawBody(req, maxBodyBytes));
      const ctx = makeContext(principal, req);
      const existing = await grants.getGrant(ctx, params.id!);
      if (!existing) {
        throw new HttpError(404, 'GRANT_NOT_FOUND', `Grant "${params.id}" was not found.`);
      }
      const reason = typeof body.reason === 'string' && body.reason.trim().length > 0 ? body.reason.trim() : undefined;
      const grant = await grants.revokeGrant(ctx, params.id!, reason);
      await kernel.settleEvents();
      sendJson(res, 200, { grant });
      return;
    },

    'grants.standing_seals.issue': async ({ principal, req, res }) => {
      const grants = kernel.getPort<GrantsPort>(GRANTS_PORT);
      if (!grants) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${GRANTS_PORT}" is not loaded.`);
      const body = parseJsonBody(await readRawBody(req, maxBodyBytes));
      if (typeof body.workKind !== 'string' || body.workKind.trim().length === 0) {
        throw new HttpError(400, 'INVALID_STANDING_SEAL', 'Field "workKind" must be a non-empty string.');
      }
      if (
        !Array.isArray(body.tools) ||
        body.tools.length === 0 ||
        body.tools.some((t) => typeof t !== 'string' || t.trim().length === 0)
      ) {
        throw new HttpError(400, 'INVALID_STANDING_SEAL', 'Field "tools" must be a non-empty array of strings.');
      }
      let effects: ActionEffectKind[] | undefined;
      if (body.effects !== undefined) {
        if (
          !Array.isArray(body.effects) ||
          body.effects.length === 0 ||
          body.effects.some((e) => typeof e !== 'string' || !VALID_ACTION_EFFECTS.has(e as ActionEffectKind))
        ) {
          throw new HttpError(
            400,
            'INVALID_STANDING_SEAL',
            'Field "effects" must be a non-empty array of valid action effects.'
          );
        }
        effects = [...new Set(body.effects as ActionEffectKind[])];
      }
      const standingSeal = await grants.issueStandingSeal(makeContext(principal, req), {
        ...(typeof body.id === 'string' && body.id.trim().length > 0 ? { id: body.id.trim() } : {}),
        workKind: body.workKind.trim(),
        ...(typeof body.policyVersion === 'string' && body.policyVersion.trim().length > 0
          ? { policyVersion: body.policyVersion.trim() }
          : {}),
        tools: (body.tools as string[]).map((t) => t.trim()),
        ...(effects !== undefined ? { effects } : {}),
      });
      await kernel.settleEvents();
      sendJson(res, 201, { standingSeal });
      return;
    },

    'grants.standing_seals.revoke': async ({ principal, req, res, params }) => {
      const grants = kernel.getPort<GrantsPort>(GRANTS_PORT);
      if (!grants) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${GRANTS_PORT}" is not loaded.`);
      const ctx = makeContext(principal, req);
      if (grants.getStandingSeal) {
        const existing = await grants.getStandingSeal(ctx, params.id!);
        if (!existing) {
          throw new HttpError(404, 'STANDING_SEAL_NOT_FOUND', `Standing seal "${params.id}" was not found.`);
        }
      }
      const standingSeal = await grants.revokeStandingSeal(ctx, params.id!);
      await kernel.settleEvents();
      sendJson(res, 200, { standingSeal });
      return;
    },

    // scopes@1
    'scopes.list': async ({ principal, req, res, parsedUrl }) => {
      const scopes = kernel.getPort<ScopesPort>(SCOPES_PORT);
      if (!scopes) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${SCOPES_PORT}" is not loaded.`);
      const actorId = parsedUrl.searchParams.get('actorId')?.trim() || undefined;
      if (!actorId) {
        throw new HttpError(400, 'INVALID_URL', 'GET /scopes requires query parameter "actorId".');
      }
      const list = await scopes.listActorScopes(makeContext(principal, req), actorId);
      sendJson(res, 200, { scopes: list });
      return;
    },

    'scopes.grant': async ({ principal, req, res }) => {
      const scopes = kernel.getPort<ScopesPort>(SCOPES_PORT);
      if (!scopes) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${SCOPES_PORT}" is not loaded.`);
      const body = parseJsonBody(await readRawBody(req, maxBodyBytes));
      if (typeof body.actorId !== 'string' || body.actorId.trim().length === 0) {
        throw new HttpError(400, 'INVALID_SCOPE', 'Field "actorId" must be a non-empty string.');
      }
      let allowedProducers: string[] | undefined;
      if (body.allowedProducers !== undefined) {
        if (
          !Array.isArray(body.allowedProducers) ||
          body.allowedProducers.some((p) => typeof p !== 'string' || p.trim().length === 0)
        ) {
          throw new HttpError(400, 'INVALID_SCOPE', 'Field "allowedProducers" must be an array of non-empty strings.');
        }
        allowedProducers = (body.allowedProducers as string[]).map((p) => p.trim());
      }
      const id = typeof body.id === 'string' && body.id.trim().length > 0 ? body.id.trim() : ids.next('scope');
      const scope = await scopes.grantScope(makeContext(principal, req), {
        id,
        tenantId: principal.tenantId,
        actorId: body.actorId.trim(),
        ...(allowedProducers !== undefined ? { allowedProducers } : {}),
      });
      await kernel.settleEvents();
      sendJson(res, 201, { scope });
      return;
    },

    'scopes.revoke': async ({ principal, req, res, params }) => {
      const scopes = kernel.getPort<ScopesPort>(SCOPES_PORT);
      if (!scopes) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${SCOPES_PORT}" is not loaded.`);
      await scopes.revokeScope(makeContext(principal, req), params.id!);
      await kernel.settleEvents();
      sendJson(res, 200, { scopeId: params.id!, revoked: true });
      return;
    },

    'reviews.list': async ({ principal, req, res, parsedUrl }) => {
      const review = kernel.getPort<ReviewPort>(REVIEW_PORT);
      if (!review) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${REVIEW_PORT}" is not loaded.`);
      const statusRaw = parsedUrl.searchParams.get('status')?.trim() || undefined;
      const subjectId = parsedUrl.searchParams.get('subjectId')?.trim() || undefined;
      if (
        statusRaw !== undefined &&
        statusRaw !== 'pending' &&
        statusRaw !== 'approved' &&
        statusRaw !== 'rejected' &&
        statusRaw !== 'disagreed'
      ) {
        throw new HttpError(400, 'INVALID_REVIEW', `Invalid review status "${statusRaw}".`);
      }
      const reviews = await review.listReviews(makeContext(principal, req), {
        ...(statusRaw !== undefined ? { status: statusRaw as ReviewStatus } : {}),
        ...(subjectId !== undefined ? { subjectId } : {}),
      });
      sendJson(res, 200, { reviews });
      return;
    },

    'reviews.request': async ({ principal, req, res }) => {
      const review = kernel.getPort<ReviewPort>(REVIEW_PORT);
      if (!review) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${REVIEW_PORT}" is not loaded.`);
      const body = parseJsonBody(await readRawBody(req, maxBodyBytes));
      if (body.subjectKind !== 'task' && body.subjectKind !== 'action' && body.subjectKind !== 'artifact') {
        throw new HttpError(400, 'INVALID_REVIEW', 'Field "subjectKind" must be task, action, or artifact.');
      }
      if (typeof body.subjectId !== 'string' || body.subjectId.trim().length === 0) {
        throw new HttpError(400, 'INVALID_REVIEW', 'Field "subjectId" must be a non-empty string.');
      }
      const created = await review.requestReview(makeContext(principal, req), {
        subjectKind: body.subjectKind as ReviewSubjectKind,
        subjectId: body.subjectId.trim(),
        ...(Array.isArray(body.artifactIds) ? { artifactIds: body.artifactIds as readonly string[] } : {}),
        ...(Array.isArray(body.evidenceArtifactIds)
          ? { evidenceArtifactIds: body.evidenceArtifactIds as readonly string[] }
          : {}),
        ...(body.args !== undefined &&
        body.args !== null &&
        typeof body.args === 'object' &&
        !Array.isArray(body.args)
          ? { args: body.args as Readonly<Record<string, unknown>> }
          : {}),
        ...(typeof body.argsHash === 'string' ? { argsHash: body.argsHash } : {}),
        ...(typeof body.parentTaskId === 'string' ? { parentTaskId: body.parentTaskId } : {}),
        ...(typeof body.goalId === 'string' ? { goalId: body.goalId } : {}),
        ...(typeof body.instructions === 'string' ? { instructions: body.instructions } : {}),
        ...(typeof body.reviewerCount === 'number' ? { reviewerCount: body.reviewerCount } : {}),
        ...(typeof body.arbiterId === 'string' ? { arbiterId: body.arbiterId } : {}),
      });
      await kernel.settleEvents();
      sendJson(res, 201, { review: created });
      return;
    },

    'reviews.get': async ({ principal, req, res, params }) => {
      const review = kernel.getPort<ReviewPort>(REVIEW_PORT);
      if (!review) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${REVIEW_PORT}" is not loaded.`);
      const found = await review.getReview(makeContext(principal, req), params.id!);
      if (!found) throw new HttpError(404, 'REVIEW_NOT_FOUND', `Review "${params.id}" was not found.`);
      sendJson(res, 200, { review: found });
      return;
    },

    'reviews.resolve': async ({ principal, req, res, params }) => {
      const review = kernel.getPort<ReviewPort>(REVIEW_PORT);
      if (!review) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${REVIEW_PORT}" is not loaded.`);
      const body = parseJsonBody(await readRawBody(req, maxBodyBytes));
      if (body.decision !== 'approved' && body.decision !== 'rejected') {
        throw new HttpError(400, 'INVALID_REVIEW', 'Field "decision" must be "approved" or "rejected".');
      }
      const resolved = await review.resolveDisagreement(makeContext(principal, req), params.id!, {
        decision: body.decision,
        ...(typeof body.note === 'string' ? { note: body.note } : {}),
      });
      await kernel.settleEvents();
      sendJson(res, 200, { review: resolved });
      return;
    },

    'reversibility.policies.list': async ({ principal, req, res, parsedUrl }) => {
      const rev = kernel.getPort<ReversibilityPort>(REVERSIBILITY_PORT);
      if (!rev) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${REVERSIBILITY_PORT}" is not loaded.`);
      const activeOnly = parsedUrl.searchParams.get('activeOnly') === 'true';
      const policies = await rev.listPolicies(makeContext(principal, req), activeOnly ? { activeOnly: true } : {});
      sendJson(res, 200, { policies });
      return;
    },

    'reversibility.policies.upsert': async ({ principal, req, res }) => {
      const rev = kernel.getPort<ReversibilityPort>(REVERSIBILITY_PORT);
      if (!rev) throw new HttpError(503, 'PORT_UNAVAILABLE', `Port "${REVERSIBILITY_PORT}" is not loaded.`);
      const body = parseJsonBody(await readRawBody(req, maxBodyBytes));
      if (typeof body.name !== 'string' || body.name.trim().length === 0) {
        throw new HttpError(400, 'INVALID_REVERSIBILITY_POLICY', 'Field "name" must be a non-empty string.');
      }
      if (!Array.isArray(body.rules)) {
        throw new HttpError(400, 'INVALID_REVERSIBILITY_POLICY', 'Field "rules" must be an array.');
      }
      const policy = await rev.upsertPolicy(makeContext(principal, req), {
        name: body.name.trim(),
        ...(typeof body.active === 'boolean' ? { active: body.active } : {}),
        ...(body.defaultTierByEffect !== undefined
          ? { defaultTierByEffect: body.defaultTierByEffect as Readonly<Partial<Record<ActionEffectKind, UndoTier>>> }
          : {}),
        rules: body.rules as readonly ReversibilityRule[],
        ...(body.labelTierMap !== undefined
          ? { labelTierMap: body.labelTierMap as Readonly<Record<string, UndoTier>> }
          : {}),
        ...(typeof body.unknownLabelTier === 'string' ? { unknownLabelTier: body.unknownLabelTier as UndoTier } : {}),
        ...(Array.isArray(body.requireTrustedEvidenceTiers)
          ? { requireTrustedEvidenceTiers: body.requireTrustedEvidenceTiers as readonly UndoTier[] }
          : {}),
        ...(Array.isArray(body.requiredTraceToolsForCleanup)
          ? { requiredTraceToolsForCleanup: body.requiredTraceToolsForCleanup as readonly string[] }
          : {}),
        ...(typeof body.evidenceScope === 'string' ? { evidenceScope: body.evidenceScope as ReversibilityEvidenceScope } : {}),
        ...(Array.isArray(body.evidenceTools) ? { evidenceTools: body.evidenceTools as readonly string[] } : {}),
        ...(Array.isArray(body.appliesToTools) ? { appliesToTools: body.appliesToTools as readonly string[] } : {}),
      });
      await kernel.settleEvents();
      sendJson(res, 201, { policy });
      return;
    },
  } satisfies RouteHandlers;
}
