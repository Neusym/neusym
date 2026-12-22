import { approvalAnswers, approvalParamsHash, APPROVALS_PORT, type ApprovalsPort } from '@neusym/contract-approvals';
import { RELEASES_PORT, type ReleasesPort } from '@neusym/contract-releases';
import {
  EVENT_RULES_CHANGED,
  type ActivateRuleTableInput,
  type ActiveRuleTablePointer,
  type DeclarativeRuleTable,
  type RegisterRuleTableInput,
  type RulesChangedPayload,
  type RuleTableVersionRecord,
} from '@neusym/contract-rules';
import { CODE_TRIAL_TARGET_NOT_FOUND, TASKS_PORT, type TasksPort } from '@neusym/contract-tasks';
import type { ActionAuthorizeInput } from '@neusym/contract-tools';
import { compareText, stableHash, type RuntimeContext } from '@neusym/sdk';
import { COLLECTION, MAX_CAS_ATTEMPTS, RULE_TABLE_NAME_RE, RULES_KIT } from './constants.js';
import { activeDocId, headDocId, isCasConflict, toActiveRulePointer, toRuleTableRecord } from './helpers.js';
import { shadowCandidateIdsFor } from './shadow.js';
import type { RulesRuntime, StoredActiveRulePointer, StoredRuleHead, StoredRuleTableVersion } from './types.js';
import { validateRule } from './validation.js';

export const getRuleTable = async (
  rt: RulesRuntime,
  ctx: RuntimeContext,
  ruleTableVersionId: string
): Promise<RuleTableVersionRecord | undefined> => {
  const { handles } = rt;
  if (ruleTableVersionId.startsWith('__')) return undefined;
  const doc = await handles.storeFor(ctx).get<StoredRuleTableVersion>(COLLECTION, ruleTableVersionId);
  if (!doc || doc.data.kind !== 'table') return undefined;
  return toRuleTableRecord(doc.data);
};

export const listRuleTables = async (
  rt: RulesRuntime,
  ctx: RuntimeContext,
  name?: string
): Promise<readonly RuleTableVersionRecord[]> => {
  const { handles } = rt;
  const store = handles.storeFor(ctx);
  const docs =
    name !== undefined
      ? await store.query<StoredRuleTableVersion>(COLLECTION, { index: 'by_name', values: [name] })
      : await store.query<StoredRuleTableVersion>(COLLECTION, { index: 'by_kind', values: ['table'] });
  return docs
    .filter((d) => d.data.kind === 'table')
    .map((d) => toRuleTableRecord(d.data))
    .sort((a, b) => compareText(a.name, b.name) || a.version - b.version);
};

export const registerRuleTable = async (
  rt: RulesRuntime,
  ctx: RuntimeContext,
  input: RegisterRuleTableInput
): Promise<RuleTableVersionRecord> => {
  const { handles } = rt;
  // Coded, so a caller (the operator server) can answer a bad table as a client error.
  try {
    if (typeof input.name !== 'string' || !RULE_TABLE_NAME_RE.test(input.name)) {
      throw new Error(`Rule table name "${String(input.name)}" must match ${RULE_TABLE_NAME_RE}.`);
    }
    if (typeof input.domain !== 'string' || input.domain.trim().length === 0) {
      throw new Error(`Rule table "${input.name}" requires a non-empty domain.`);
    }
    if (!Array.isArray(input.rules)) {
      throw new Error(`Rule table "${input.name}" rules must be an array.`);
    }
    input.rules.forEach((rule, idx) => validateRule(rule, `rules.${input.name}[${idx}]`));
  } catch (err) {
    throw Object.assign(err instanceof Error ? err : new Error(String(err)), { code: 'INVALID_RULE_TABLE' });
  }

  const clonedRules = structuredClone(input.rules);
  const domain = input.domain.trim();
  const specHash = stableHash({ name: input.name, domain, rules: clonedRules });

  const store = handles.storeFor(ctx);
  const hId = headDocId(input.name);
  for (let attempt = 1; ; attempt++) {
    const headDoc = await store.get<StoredRuleHead>(COLLECTION, hId);
    const version = (headDoc?.data.latestVersion ?? 0) + 1;
    const id = `${input.name}@v${version}`;
    const record: RuleTableVersionRecord = {
      id,
      name: input.name,
      domain,
      version,
      rules: clonedRules,
      specHash,
      createdAt: ctx.nowIso(),
      ...(ctx.actorId !== undefined ? { createdBy: ctx.actorId } : {}),
    };
    const nextHead: StoredRuleHead = { kind: 'head', latestVersion: version };
    const stored: StoredRuleTableVersion = { kind: 'table', tenantId: ctx.tenantId, ...record };
    try {
      await store.commit({
        writes: [
          {
            kind: 'put',
            collection: COLLECTION,
            id: hId,
            data: nextHead as unknown as Record<string, unknown>,
            expectedVersion: headDoc?.version ?? 0,
          },
          {
            kind: 'put',
            collection: COLLECTION,
            id,
            data: stored as unknown as Record<string, unknown>,
            expectedVersion: 0,
          },
        ],
        events: [
          {
            type: EVENT_RULES_CHANGED,
            source: RULES_KIT.id,
            traceId: ctx.traceId,
            payload: {
              tableId: id,
              name: input.name,
              domain,
              version,
              action: 'registered',
            } satisfies RulesChangedPayload,
          },
        ],
      });
      return record;
    } catch (err) {
      if (!isCasConflict(err) || attempt >= MAX_CAS_ATTEMPTS) throw err;
    }
  }
};

export const getActiveRuleTable = async (
  rt: RulesRuntime,
  ctx: RuntimeContext,
  name: string
): Promise<ActiveRuleTablePointer | undefined> => {
  const { handles } = rt;
  const doc = await handles.storeFor(ctx).get<StoredActiveRulePointer>(COLLECTION, activeDocId(name));
  if (!doc || doc.data.kind !== 'active') return undefined;
  return toActiveRulePointer(doc.data);
};

export const setActiveRuleTable = async (
  rt: RulesRuntime,
  ctx: RuntimeContext,
  input: ActivateRuleTableInput
): Promise<ActiveRuleTablePointer> => {
  const { handles } = rt;
  const table = await getRuleTable(rt, ctx, input.ruleTableVersionId);
  if (!table) {
    throw new Error(`Rule table version "${input.ruleTableVersionId}" was not found.`);
  }
  const store = handles.storeFor(ctx);
  const aId = activeDocId(table.name);
  for (let attempt = 1; ; attempt++) {
    const existing = await store.get<StoredActiveRulePointer>(COLLECTION, aId);
    const storedPtr: StoredActiveRulePointer = {
      kind: 'active',
      tenantId: ctx.tenantId,
      pointerName: table.name,
      ruleTableVersionId: table.id,
      version: table.version,
      ...(input.releaseId !== undefined ? { releaseId: input.releaseId } : {}),
      activatedAt: ctx.nowIso(),
      ...(ctx.actorId !== undefined ? { activatedBy: ctx.actorId } : {}),
    };
    try {
      await store.commit({
        writes: [
          {
            kind: 'put',
            collection: COLLECTION,
            id: aId,
            data: storedPtr as unknown as Record<string, unknown>,
            expectedVersion: existing?.version ?? 0,
          },
        ],
        events: [
          {
            type: EVENT_RULES_CHANGED,
            source: RULES_KIT.id,
            traceId: ctx.traceId,
            payload: {
              tableId: table.id,
              name: table.name,
              domain: table.domain,
              version: table.version,
              action: 'activated',
            } satisfies RulesChangedPayload,
          },
        ],
      });
      return toActiveRulePointer(storedPtr);
    } catch (err) {
      if (!isCasConflict(err) || attempt >= MAX_CAS_ATTEMPTS) throw err;
    }
  }
};

/**
 * Removes the tenant's active pointer for `name` (one CAS delete plus a `deactivated` change event)
 * and returns it; `undefined` when nothing was active. The versions stay on record.
 */
export const deactivateRuleTable = async (
  rt: RulesRuntime,
  ctx: RuntimeContext,
  name: string
): Promise<ActiveRuleTablePointer | undefined> => {
  const { handles } = rt;
  const store = handles.storeFor(ctx);
  const aId = activeDocId(name);
  for (let attempt = 1; ; attempt++) {
    const existing = await store.get<StoredActiveRulePointer>(COLLECTION, aId);
    if (!existing || existing.data.kind !== 'active') return undefined;
    const removed = toActiveRulePointer(existing.data);
    const table = await getRuleTable(rt, ctx, removed.ruleTableVersionId);
    try {
      await store.commit({
        writes: [{ kind: 'delete', collection: COLLECTION, id: aId, expectedVersion: existing.version }],
        events: [
          {
            type: EVENT_RULES_CHANGED,
            source: RULES_KIT.id,
            traceId: ctx.traceId,
            payload: {
              tableId: removed.ruleTableVersionId,
              name: removed.name,
              domain: table?.domain ?? '',
              version: removed.version,
              action: 'deactivated',
            } satisfies RulesChangedPayload,
          },
        ],
      });
      return removed;
    } catch (err) {
      if (!isCasConflict(err) || attempt >= MAX_CAS_ATTEMPTS) throw err;
    }
  }
};

export const listActiveRuleTables = async (rt: RulesRuntime, ctx: RuntimeContext): Promise<readonly RuleTableVersionRecord[]> => {
  const { handles } = rt;
  const store = handles.storeFor(ctx);
  const pointers = await store.query<StoredActiveRulePointer>(COLLECTION, {
    index: 'by_kind',
    values: ['active'],
  });
  const active: RuleTableVersionRecord[] = [];
  for (const ptrDoc of pointers) {
    if (ptrDoc.data.kind !== 'active') continue;
    const table = await getRuleTable(rt, ctx, ptrDoc.data.ruleTableVersionId);
    if (table) active.push(table);
  }
  return active.sort((a, b) => compareText(a.name, b.name));
};

export const effectiveTablesFor = async (
  rt: RulesRuntime,
  ctx: RuntimeContext,
  fallbackTaskId?: string
): Promise<readonly DeclarativeRuleTable[]> => {
  const { handles, staticTables } = rt;
  // Stored versions replace each other by name (active, then a trial or shadow candidate), but
  // never a workspace-configured table: those are the workspace's floor and always apply, and a
  // stored table of the same name is evaluated beside it (deny still wins).
  const merged = new Map<string, DeclarativeRuleTable>();
  for (const active of await listActiveRuleTables(rt, ctx)) {
    merged.set(active.name, { id: active.name, domain: active.domain, rules: active.rules });
  }
  if ((ctx.mode ?? 'live') === 'shadow') {
    for (const overrideId of await shadowCandidateIdsFor(rt, ctx)) {
      const cand = await getRuleTable(rt, ctx, overrideId);
      if (cand) {
        merged.set(cand.name, { id: cand.name, domain: cand.domain, rules: cand.rules });
      }
    }
  } else {
    // task.complete names the task being completed; it may differ from the calling task.
    const taskId = fallbackTaskId ?? ctx.taskId;
    if (taskId !== undefined) {
      const tasks = handles.getPort<TasksPort>(TASKS_PORT);
      if (tasks) {
        const task = await tasks.getTask(ctx, taskId);
        const trialTarget = task?.evalTrial?.target;
        if (trialTarget?.kind === 'rule_table') {
          const cand = await getRuleTable(rt, ctx, trialTarget.id);
          if (!cand) {
            throw Object.assign(
              new Error(`Trial target rule_table "${trialTarget.id}" was not found.`),
              { code: CODE_TRIAL_TARGET_NOT_FOUND }
            );
          }
          merged.set(cand.name, { id: cand.name, domain: cand.domain, rules: cand.rules });
        }
        // A live task a rule-table canary's stage takes runs the candidate (the release manager
        // records that it did, so the canary is judged on such tasks only).
        if (task?.evalTrial === undefined && (ctx.mode ?? 'live') === 'live') {
          const releases = handles.getPort<ReleasesPort>(RELEASES_PORT);
          for (const a of (await releases?.resolveCanaryTargetsForTask?.(ctx, taskId, 'rule_table')) ?? []) {
            const cand = await getRuleTable(rt, ctx, a.target.id);
            if (cand) merged.set(cand.name, { id: cand.name, domain: cand.domain, rules: cand.rules });
          }
        }
      }
    }
  }
  return [...staticTables, ...merged.values()];
};

/**
 * review #60: whether exactly this commit call is already approved and the approval is still unused,
 * so a rule asking for approval with `code` is satisfied (approvals@1's guard consumes it). Without
 * this the rule asked again on every retry and the call never ran. A person's approval satisfies any
 * rule; a decision rule's only one whose code it was allowed to decide.
 */
export const isApprovedCall = async (rt: RulesRuntime, ctx: RuntimeContext, proposal: ActionAuthorizeInput, code: string): Promise<boolean> => {
  const { handles } = rt;
  const approvals = handles.getPort<ApprovalsPort>(APPROVALS_PORT);
  if (!approvals || proposal.effect === 'read') return false;
  const paramsHash = approvalParamsHash(proposal.toolName, proposal.args ?? {});
  const nowMs = ctx.nowMs();
  const approved = await approvals.listApprovals(ctx, {
    status: 'approved',
    ...(ctx.taskId !== undefined ? { taskId: ctx.taskId } : {}),
  });
  return approved.some(
    (a) =>
      a.toolName === proposal.toolName &&
      approvalAnswers(a, code) &&
      (a.effect ?? 'commit') === proposal.effect &&
      a.paramsHash === paramsHash &&
      (a.usedCount ?? 0) === 0 &&
      (a.expiresAtMs === undefined || nowMs < a.expiresAtMs) &&
      (a.goalId === undefined || a.goalId === proposal.goalId) &&
      (a.opKey === undefined || a.opKey === proposal.opKey) &&
      (a.taskId === undefined || a.taskId === ctx.taskId) &&
      (a.requestedBy === undefined || a.requestedBy === ctx.actorId) &&
      (a.targetStateHash === undefined || a.targetStateHash === proposal.targetStateHash)
  );
};
