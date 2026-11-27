import {
  APPROVALS_CONTRACT,
  APPROVALS_PORT,
  approvalParamsHash,
  type ApprovalsPort,
} from '@nsym/contract-approvals';
import {
  INTAKE_POINTS,
  POINT_TRIGGER_ADMIT,
  type TriggerAdmitInput,
} from '@nsym/contract-intake';
import {
  EVENT_RULES_CHANGED,
  RULES_CONTRACT,
  RULES_EVENTS,
  RULES_PORT,
  type ActivateRuleTableInput,
  type ActiveRuleTablePointer,
  type DeclarativeRule,
  type DeclarativeRuleCondition,
  type DeclarativeRuleTable,
  type RegisterRuleTableInput,
  type RulesChangedPayload,
  type RulesPort,
  type RuleTableVersionRecord,
} from '@nsym/contract-rules';
import {
  CODE_TRIAL_TARGET_NOT_FOUND,
  POINT_TASK_COMPLETE,
  TASKS_CONTRACT,
  TASKS_POINTS,
  TASKS_PORT,
  type TaskCompleteInput,
  type TasksPort,
} from '@nsym/contract-tasks';
import {
  POINT_ACTION_AUTHORIZE,
  TOOLS_POINTS,
  type ActionAuthorizeInput,
} from '@nsym/contract-tools';
import {
  compareText,
  readOwnDottedPath,
  stableHash,
  StoreError,
  type GuardVote,
  type KitDefinition,
  type KitManifest,
  type RuntimeContext,
} from '@nsym/sdk';
import kitJson from '../kit.json' with { type: 'json' };

export type { DeclarativeRule, DeclarativeRuleCondition, DeclarativeRuleTable };
export const RULES_KIT: KitManifest = kitJson as KitManifest;

const COLLECTION = 'rule_tables' as const;
const RULE_TABLE_NAME_RE = /^[A-Za-z0-9._-]{1,64}$/;
const VALID_RULE_POINTS: ReadonlySet<string> = new Set([POINT_TRIGGER_ADMIT, POINT_ACTION_AUTHORIZE, POINT_TASK_COMPLETE]);
const VALID_RULE_DECISIONS: ReadonlySet<string> = new Set(['deny', 'require_approval']);
const MAX_CAS_ATTEMPTS = 5;
const headDocId = (name: string): string => `__head__:${name}`;
const activeDocId = (name: string): string => `__active__:${name}`;

interface StoredRuleHead {
  readonly kind: 'head';
  readonly latestVersion: number;
}

interface StoredRuleTableVersion extends RuleTableVersionRecord {
  readonly kind: 'table';
  readonly tenantId: string;
}

interface StoredActiveRulePointer {
  readonly kind: 'active';
  readonly tenantId: string;
  readonly pointerName: string;
  readonly ruleTableVersionId: string;
  readonly version: number;
  readonly releaseId?: string;
  readonly activatedAt: string;
  readonly activatedBy?: string;
}

function toRuleTableRecord(doc: StoredRuleTableVersion): RuleTableVersionRecord {
  const { kind: _kind, tenantId: _tenantId, ...record } = doc;
  return record;
}

function toActiveRulePointer(doc: StoredActiveRulePointer): ActiveRuleTablePointer {
  return {
    name: doc.pointerName,
    ruleTableVersionId: doc.ruleTableVersionId,
    version: doc.version,
    ...(doc.releaseId !== undefined ? { releaseId: doc.releaseId } : {}),
    activatedAt: doc.activatedAt,
    ...(doc.activatedBy !== undefined ? { activatedBy: doc.activatedBy } : {}),
  };
}

function isCasConflict(err: unknown): boolean {
  return err instanceof StoreError && err.code === 'CAS_CONFLICT';
}

function validateRule(rule: DeclarativeRule, path: string): void {
  if (!rule || typeof rule !== 'object') throw new Error(`${path}: rule must be an object.`);
  if (typeof rule.id !== 'string' || rule.id.trim().length === 0) throw new Error(`${path}.id: non-empty string required.`);
  if (!VALID_RULE_POINTS.has(rule.point)) {
    throw new Error(`${path}.point: "${String(rule.point)}" is not a supported guard point.`);
  }
  if (!VALID_RULE_DECISIONS.has(rule.decision)) {
    throw new Error(`${path}.decision: "${String(rule.decision)}" must be "deny" or "require_approval".`);
  }
  if (typeof rule.code !== 'string' || rule.code.trim().length === 0) throw new Error(`${path}.code: non-empty string required.`);
  if (typeof rule.reason !== 'string' || rule.reason.trim().length === 0) throw new Error(`${path}.reason: non-empty string required.`);
  validateCondition(rule.when, `${path}.when`);
}

const VALID_CONDITION_KEYS: ReadonlySet<string> = new Set([
  'source',
  'actorId',
  'actorIn',
  'promptIncludes',
  'promptExcludes',
  'toolName',
  'effect',
  'goalId',
  'argEquals',
  'argGt',
  'argGte',
  'argLt',
  'argLte',
  'argIn',
  'argNotIn',
  'argMissing',
  'outputIncludes',
  'outputMissing',
  'minEvidenceIds',
  'all',
  'any',
  'not',
]);

const MAX_CONDITION_DEPTH = 16;

function validateCondition(when: unknown, path: string, depth = 0): void {
  if (when === undefined) return;
  if (depth > MAX_CONDITION_DEPTH) {
    throw new Error(`${path}: rule condition nesting exceeds maximum depth (${MAX_CONDITION_DEPTH}).`);
  }
  if (when === null || typeof when !== 'object' || Array.isArray(when)) {
    throw new Error(`${path}: rule condition must be an object.`);
  }
  const obj = when as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!VALID_CONDITION_KEYS.has(key)) {
      throw new Error(`${path}.${key}: unknown rule condition key.`);
    }
  }
  for (const strKey of ['source', 'actorId', 'promptIncludes', 'promptExcludes', 'toolName', 'effect', 'goalId', 'outputIncludes', 'outputMissing']) {
    if (obj[strKey] !== undefined && (typeof obj[strKey] !== 'string' || (obj[strKey] as string).length === 0)) {
      throw new Error(`${path}.${strKey}: expected non-empty string.`);
    }
  }
  for (const arrStrKey of ['actorIn', 'argMissing']) {
    if (obj[arrStrKey] !== undefined) {
      if (
        !Array.isArray(obj[arrStrKey]) ||
        (obj[arrStrKey] as unknown[]).some((v) => typeof v !== 'string' || v.length === 0)
      ) {
        throw new Error(`${path}.${arrStrKey}: expected array of non-empty strings.`);
      }
    }
  }
  for (const numMapKey of ['argGt', 'argGte', 'argLt', 'argLte']) {
    if (obj[numMapKey] !== undefined) {
      const map = obj[numMapKey];
      if (map === null || typeof map !== 'object' || Array.isArray(map)) {
        throw new Error(`${path}.${numMapKey}: expected object mapping paths to numbers.`);
      }
      for (const [k, v] of Object.entries(map as Record<string, unknown>)) {
        if (typeof v !== 'number' || !Number.isFinite(v)) {
          throw new Error(`${path}.${numMapKey}.${k}: expected finite number.`);
        }
      }
    }
  }
  for (const arrMapKey of ['argIn', 'argNotIn']) {
    if (obj[arrMapKey] !== undefined) {
      const map = obj[arrMapKey];
      if (map === null || typeof map !== 'object' || Array.isArray(map)) {
        throw new Error(`${path}.${arrMapKey}: expected object mapping paths to arrays.`);
      }
      for (const [k, v] of Object.entries(map as Record<string, unknown>)) {
        if (!Array.isArray(v)) {
          throw new Error(`${path}.${arrMapKey}.${k}: expected array.`);
        }
      }
    }
  }
  if (obj.argEquals !== undefined && (obj.argEquals === null || typeof obj.argEquals !== 'object' || Array.isArray(obj.argEquals))) {
    throw new Error(`${path}.argEquals: expected object.`);
  }
  if (
    obj.minEvidenceIds !== undefined &&
    (typeof obj.minEvidenceIds !== 'number' || !Number.isInteger(obj.minEvidenceIds) || obj.minEvidenceIds < 0)
  ) {
    throw new Error(`${path}.minEvidenceIds: expected non-negative integer.`);
  }
  if (obj.all !== undefined) {
    if (!Array.isArray(obj.all)) throw new Error(`${path}.all: expected array of conditions.`);
    obj.all.forEach((child, idx) => validateCondition(child, `${path}.all[${idx}]`, depth + 1));
  }
  if (obj.any !== undefined) {
    if (!Array.isArray(obj.any)) throw new Error(`${path}.any: expected array of conditions.`);
    obj.any.forEach((child, idx) => validateCondition(child, `${path}.any[${idx}]`, depth + 1));
  }
  if (obj.not !== undefined) {
    validateCondition(obj.not, `${path}.not`, depth + 1);
  }
}

function matchesActor(when: DeclarativeRuleCondition, ctx: RuntimeContext): boolean {
  if (when.actorId !== undefined && ctx.actorId !== when.actorId) return false;
  if (when.actorIn !== undefined && (ctx.actorId === undefined || !when.actorIn.includes(ctx.actorId))) {
    return false;
  }
  return true;
}

function matchesCombinators<T>(
  when: DeclarativeRuleCondition,
  ctx: RuntimeContext,
  value: T,
  leafMatcher: (cond: DeclarativeRuleCondition, ctx: RuntimeContext, value: T) => boolean
): boolean {
  if (!leafMatcher(when, ctx, value)) return false;
  if (when.all !== undefined && !when.all.every((c) => matchesCombinators(c, ctx, value, leafMatcher))) {
    return false;
  }
  if (when.any !== undefined && !when.any.some((c) => matchesCombinators(c, ctx, value, leafMatcher))) {
    return false;
  }
  if (when.not !== undefined && matchesCombinators(when.not, ctx, value, leafMatcher)) {
    return false;
  }
  return true;
}

function matchesTriggerLeaf(when: DeclarativeRuleCondition, ctx: RuntimeContext, input: TriggerAdmitInput): boolean {
  if (!matchesActor(when, ctx)) return false;
  if (when.source !== undefined && input.source !== when.source) return false;
  if (when.goalId !== undefined && input.goalId !== when.goalId) return false;
  const lower = input.prompt.toLowerCase();
  if (when.promptIncludes !== undefined && !lower.includes(when.promptIncludes.toLowerCase())) {
    return false;
  }
  if (when.promptExcludes !== undefined && lower.includes(when.promptExcludes.toLowerCase())) {
    return false;
  }
  return true;
}

function matchesTriggerRule(
  when: DeclarativeRuleCondition | undefined,
  ctx: RuntimeContext,
  input: TriggerAdmitInput
): boolean {
  if (!when) return true;
  return matchesCombinators(when, ctx, input, matchesTriggerLeaf);
}

function readArgPath(args: Readonly<Record<string, unknown>>, path: string): { found: boolean; value: unknown } {
  if (Object.hasOwn(args, path)) {
    return { found: true, value: args[path] };
  }
  if (path.includes('.')) {
    return readOwnDottedPath(args, path);
  }
  return { found: false, value: undefined };
}

function matchesActionLeaf(
  when: DeclarativeRuleCondition,
  ctx: RuntimeContext,
  proposal: ActionAuthorizeInput
): boolean {
  if (!matchesActor(when, ctx)) return false;
  if (when.toolName !== undefined && proposal.toolName !== when.toolName) return false;
  if (when.effect !== undefined && proposal.effect !== when.effect) return false;
  if (when.goalId !== undefined && proposal.goalId !== when.goalId) return false;
  const args = proposal.args ?? {};
  if (when.argEquals) {
    for (const [k, expected] of Object.entries(when.argEquals)) {
      const res = readArgPath(args, k);
      if (!res.found || res.value !== expected) return false;
    }
  }
  if (when.argGt) {
    for (const [k, threshold] of Object.entries(when.argGt)) {
      const res = readArgPath(args, k);
      if (!res.found || typeof res.value !== 'number' || !(res.value > threshold)) return false;
    }
  }
  if (when.argGte) {
    for (const [k, threshold] of Object.entries(when.argGte)) {
      const res = readArgPath(args, k);
      if (!res.found || typeof res.value !== 'number' || !(res.value >= threshold)) return false;
    }
  }
  if (when.argLt) {
    for (const [k, threshold] of Object.entries(when.argLt)) {
      const res = readArgPath(args, k);
      if (!res.found || typeof res.value !== 'number' || !(res.value < threshold)) return false;
    }
  }
  if (when.argLte) {
    for (const [k, threshold] of Object.entries(when.argLte)) {
      const res = readArgPath(args, k);
      if (!res.found || typeof res.value !== 'number' || !(res.value <= threshold)) return false;
    }
  }
  if (when.argIn) {
    for (const [k, allowed] of Object.entries(when.argIn)) {
      const res = readArgPath(args, k);
      if (!res.found || !allowed.includes(res.value)) return false;
    }
  }
  if (when.argNotIn) {
    for (const [k, disallowed] of Object.entries(when.argNotIn)) {
      const res = readArgPath(args, k);
      if (!res.found || disallowed.includes(res.value)) return false;
    }
  }
  if (when.argMissing) {
    for (const k of when.argMissing) {
      const res = readArgPath(args, k);
      const isMissing =
        !res.found ||
        res.value === undefined ||
        res.value === null ||
        (typeof res.value === 'string' && res.value.trim().length === 0);
      if (!isMissing) return false;
    }
  }
  return true;
}

function matchesActionRule(
  when: DeclarativeRuleCondition | undefined,
  ctx: RuntimeContext,
  proposal: ActionAuthorizeInput
): boolean {
  if (!when) return true;
  return matchesCombinators(when, ctx, proposal, matchesActionLeaf);
}

/** The string, number and boolean values in a structured output, depth first, in key order. */
function textValuesOf(value: unknown, out: string[] = [], depth = 0): string[] {
  if (depth > 64) return out;
  if (typeof value === 'string') out.push(value);
  else if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') out.push(String(value));
  else if (Array.isArray(value)) for (const item of value) textValuesOf(item, out, depth + 1);
  else if (value !== null && typeof value === 'object') {
    for (const key of Object.keys(value).sort(compareText)) textValuesOf((value as Record<string, unknown>)[key], out, depth + 1);
  }
  return out;
}

function matchesCompletionLeaf(
  when: DeclarativeRuleCondition,
  ctx: RuntimeContext,
  input: TaskCompleteInput
): boolean {
  if (!matchesActor(when, ctx)) return false;
  if (when.goalId !== undefined && input.goalId !== when.goalId) return false;
  // review #62: a completion's answer is its text and the text values of its structured output, never
  // the output's key names or JSON escaping (`{ disclaimer: "" }` contains no disclaimer).
  const text = [input.output ?? '', ...textValuesOf(input.structuredOutput)]
    .filter((part) => part.length > 0)
    .join('\n');
  if (when.outputIncludes !== undefined && !text.toLowerCase().includes(when.outputIncludes.toLowerCase())) {
    return false;
  }
  if (when.outputMissing !== undefined && text.toLowerCase().includes(when.outputMissing.toLowerCase())) {
    return false;
  }
  if (when.minEvidenceIds !== undefined && new Set(input.evidenceIds).size >= when.minEvidenceIds) {
    return false;
  }
  return true;
}

function matchesCompletionRule(
  when: DeclarativeRuleCondition | undefined,
  ctx: RuntimeContext,
  input: TaskCompleteInput
): boolean {
  if (!when) return true;
  return matchesCombinators(when, ctx, input, matchesCompletionLeaf);
}

export const rulesKit: KitDefinition = {
  manifest: RULES_KIT,
  contracts: {
    ports: [RULES_CONTRACT, APPROVALS_CONTRACT, TASKS_CONTRACT],
    points: [...INTAKE_POINTS, ...TASKS_POINTS, ...TOOLS_POINTS],
    events: RULES_EVENTS,
  },
  create(handles, config) {
    const staticTables = (config.tables ?? []) as readonly DeclarativeRuleTable[];
    for (const table of staticTables) {
      for (const rule of table.rules) {
        validateCondition(rule.when, `rules.${table.id}.${rule.id}.when`);
      }
    }

    // Per-trace shadow evaluation overrides (consulted ONLY when ctx.mode === 'shadow').
    const shadowOverrides = new Map<string, string>();
    const shadowKey = (ctx: RuntimeContext): string => `${ctx.tenantId}:${ctx.traceId}`;

    const getRuleTable = async (
      ctx: RuntimeContext,
      ruleTableVersionId: string
    ): Promise<RuleTableVersionRecord | undefined> => {
      if (ruleTableVersionId.startsWith('__')) return undefined;
      const doc = await handles.storeFor(ctx).get<StoredRuleTableVersion>(COLLECTION, ruleTableVersionId);
      if (!doc || doc.data.kind !== 'table') return undefined;
      return toRuleTableRecord(doc.data);
    };

    const listRuleTables = async (
      ctx: RuntimeContext,
      name?: string
    ): Promise<readonly RuleTableVersionRecord[]> => {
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

    const registerRuleTable = async (
      ctx: RuntimeContext,
      input: RegisterRuleTableInput
    ): Promise<RuleTableVersionRecord> => {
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

    const getActiveRuleTable = async (
      ctx: RuntimeContext,
      name: string
    ): Promise<ActiveRuleTablePointer | undefined> => {
      const doc = await handles.storeFor(ctx).get<StoredActiveRulePointer>(COLLECTION, activeDocId(name));
      if (!doc || doc.data.kind !== 'active') return undefined;
      return toActiveRulePointer(doc.data);
    };

    const setActiveRuleTable = async (
      ctx: RuntimeContext,
      input: ActivateRuleTableInput
    ): Promise<ActiveRuleTablePointer> => {
      const table = await getRuleTable(ctx, input.ruleTableVersionId);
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

    const listActiveRuleTables = async (ctx: RuntimeContext): Promise<readonly RuleTableVersionRecord[]> => {
      const store = handles.storeFor(ctx);
      const pointers = await store.query<StoredActiveRulePointer>(COLLECTION, {
        index: 'by_kind',
        values: ['active'],
      });
      const active: RuleTableVersionRecord[] = [];
      for (const ptrDoc of pointers) {
        if (ptrDoc.data.kind !== 'active') continue;
        const table = await getRuleTable(ctx, ptrDoc.data.ruleTableVersionId);
        if (table) active.push(table);
      }
      return active.sort((a, b) => compareText(a.name, b.name));
    };

    const effectiveTablesFor = async (
      ctx: RuntimeContext,
      fallbackTaskId?: string
    ): Promise<readonly DeclarativeRuleTable[]> => {
      const merged = new Map<string, DeclarativeRuleTable>();
      for (const table of staticTables) {
        merged.set(table.id, table);
      }
      for (const active of await listActiveRuleTables(ctx)) {
        merged.set(active.name, { id: active.name, domain: active.domain, rules: active.rules });
      }
      if ((ctx.mode ?? 'live') === 'shadow') {
        const overrideId = shadowOverrides.get(shadowKey(ctx));
        if (overrideId !== undefined) {
          const cand = await getRuleTable(ctx, overrideId);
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
              const cand = await getRuleTable(ctx, trialTarget.id);
              if (!cand) {
                throw Object.assign(
                  new Error(`Trial target rule_table "${trialTarget.id}" was not found.`),
                  { code: CODE_TRIAL_TARGET_NOT_FOUND }
                );
              }
              merged.set(cand.name, { id: cand.name, domain: cand.domain, rules: cand.rules });
            }
          }
        }
      }
      return [...merged.values()];
    };

    const evaluate = async <T>(
      point: string,
      ctx: RuntimeContext,
      input: T,
      matcher: (when: DeclarativeRuleCondition | undefined, ctx: RuntimeContext, value: T) => boolean,
      fallbackTaskId?: string
    ): Promise<GuardVote> => {
      let tables: readonly DeclarativeRuleTable[];
      try {
        tables = await effectiveTablesFor(ctx, fallbackTaskId);
      } catch (err) {
        if (err && typeof err === 'object' && (err as { code?: unknown }).code === CODE_TRIAL_TARGET_NOT_FOUND) {
          return {
            decision: 'deny',
            code: CODE_TRIAL_TARGET_NOT_FOUND,
            reason: err instanceof Error ? err.message : String(err),
          };
        }
        throw err;
      }
      const matchingRules = tables.flatMap((t) => t.rules.filter((r) => r.point === point));
      // Hard deny always takes precedence over require_approval regardless of table order
      let approvalVote: GuardVote | undefined;
      for (const rule of matchingRules) {
        if (matcher(rule.when, ctx, input)) {
          if (rule.decision === 'deny') {
            return {
              decision: 'deny',
              code: rule.code,
              reason: rule.reason,
            };
          }
          if (!approvalVote) {
            approvalVote = {
              decision: 'require_approval',
              code: rule.code,
              reason: rule.reason,
            };
          }
        }
      }
      return approvalVote ?? { decision: 'abstain' };
    };

    /**
     * review #60: whether a person already approved exactly this commit call and the approval is
     * still unused, so a rule asking for approval is satisfied (approvals@1's guard consumes it).
     * Without this the rule asked again on every retry and the call never ran.
     */
    const isApprovedCall = async (ctx: RuntimeContext, proposal: ActionAuthorizeInput): Promise<boolean> => {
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

    const port: RulesPort = {
      registerRuleTable,
      getRuleTable,
      listRuleTables,
      setActiveRuleTable,
      getActiveRuleTable,
      listActiveRuleTables,
      async setShadowRuleTableOverride(ctx, ruleTableVersionId) {
        const key = shadowKey(ctx);
        if (ruleTableVersionId === undefined) {
          shadowOverrides.delete(key);
        } else {
          shadowOverrides.set(key, ruleTableVersionId);
        }
      },
    };

    return {
      ports: { [RULES_PORT]: port },
      guards: {
        'admission-rules': ({ ctx }, input: TriggerAdmitInput) =>
          evaluate(POINT_TRIGGER_ADMIT, ctx, input, matchesTriggerRule),
        'action-rules': async ({ ctx }, proposal: ActionAuthorizeInput) => {
          const vote = await evaluate(POINT_ACTION_AUTHORIZE, ctx, proposal, matchesActionRule);
          if (vote.decision === 'require_approval' && (await isApprovedCall(ctx, proposal))) {
            return { decision: 'abstain' };
          }
          return vote;
        },
        'completion-rules': ({ ctx }, input: TaskCompleteInput) =>
          evaluate(POINT_TASK_COMPLETE, ctx, input, matchesCompletionRule, input.taskId),
      },
    };
  },
};

export function createRulesKit(): KitDefinition {
  return rulesKit;
}

export default rulesKit;
