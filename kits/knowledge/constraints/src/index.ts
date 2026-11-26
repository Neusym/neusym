import {
  CODE_INVALID_CONSTRAINT_SET,
  CONSTRAINT_KINDS,
  CONSTRAINTS_CONTEXT_KIND,
  CONSTRAINTS_CONTRACT,
  CONSTRAINTS_EVENTS,
  CONSTRAINTS_PORT,
  EVENT_CONSTRAINTS_CHANGED,
  matchesConstraintScope,
  MAX_CONSTRAINT_RULE_CHARS,
  MAX_CONSTRAINTS_PER_SET,
  type ActivateConstraintSetInput,
  type ActiveConstraintSetPointer,
  type ConstraintEntry,
  type ConstraintKind,
  type ConstraintResolveScope,
  type ConstraintsChangedPayload,
  type ConstraintSetVersionRecord,
  type ConstraintsPort,
  type ConstraintSplitSpec,
  type RegisterConstraintSetInput,
} from '@nsym/contract-constraints';
import { EXECUTOR_POINTS, type ContextBuildInput } from '@nsym/contract-executor';
import {
  CODE_TRIAL_TARGET_NOT_FOUND,
  describeInvalidTaskCriteria,
  TASKS_CONTRACT,
  TASKS_PORT,
  type TasksPort,
} from '@nsym/contract-tasks';
import {
  compareText,
  stableHash,
  StoreError,
  type ContextItem,
  type KitDefinition,
  type KitManifest,
  type RuntimeContext,
} from '@nsym/sdk';
import kitJson from '../kit.json' with { type: 'json' };

export const CONSTRAINTS_KIT: KitManifest = kitJson as KitManifest;

const COLLECTION = 'constraint_sets' as const;
const NAME_RE = /^[A-Za-z0-9._-]{1,64}$/;
const MAX_CAS_ATTEMPTS = 5;
const VALID_KINDS: ReadonlySet<string> = new Set(CONSTRAINT_KINDS);
const VALID_SPLIT_STRATEGIES: ReadonlySet<string> = new Set(['by_path_prefix', 'by_entity', 'sequential_freeze']);

interface StoredHead {
  readonly kind: 'head';
  readonly name: string;
  readonly latestVersion: number;
}

interface StoredConstraintSet extends ConstraintSetVersionRecord {
  readonly kind: 'constraint_set';
}

interface StoredActivePointer extends ActiveConstraintSetPointer {
  readonly kind: 'active';
}

const headDocIdFor = (name: string): string => `__head__:${name}`;
const activeDocIdFor = (name: string): string => `__active__:${name}`;
const shadowKey = (ctx: RuntimeContext): string => `${ctx.tenantId}\u0000${ctx.traceId}`;

function codedError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}

function toRecord(doc: StoredConstraintSet): ConstraintSetVersionRecord {
  const { kind: _kind, ...record } = doc;
  return record;
}

function toPointer(doc: StoredActivePointer): ActiveConstraintSetPointer {
  const { kind: _kind, ...ptr } = doc;
  return ptr;
}

function validateEntries(rawEntries: unknown): ConstraintEntry[] {
  if (!Array.isArray(rawEntries) || rawEntries.length === 0 || rawEntries.length > MAX_CONSTRAINTS_PER_SET) {
    throw codedError(
      CODE_INVALID_CONSTRAINT_SET,
      `Constraint set entries must be a non-empty array of at most ${MAX_CONSTRAINTS_PER_SET} items.`
    );
  }
  const seenIds = new Set<string>();
  return rawEntries.map((raw, idx) => {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      throw codedError(CODE_INVALID_CONSTRAINT_SET, `entries[${idx}] must be an object.`);
    }
    const obj = raw as Record<string, unknown>;
    const id = typeof obj.id === 'string' ? obj.id.trim() : '';
    if (id.length === 0 || seenIds.has(id)) {
      throw codedError(CODE_INVALID_CONSTRAINT_SET, `entries[${idx}] must have a unique non-empty id.`);
    }
    seenIds.add(id);
    if (typeof obj.kind !== 'string' || !VALID_KINDS.has(obj.kind)) {
      throw codedError(
        CODE_INVALID_CONSTRAINT_SET,
        `Constraint "${id}" kind must be one of ${CONSTRAINT_KINDS.join(', ')}.`
      );
    }
    const kind = obj.kind as ConstraintKind;
    if (typeof obj.rule !== 'string') {
      throw codedError(CODE_INVALID_CONSTRAINT_SET, `Constraint "${id}" rule must be a string.`);
    }
    if (obj.rule.includes('\n') || obj.rule.includes('\r')) {
      throw codedError(
        CODE_INVALID_CONSTRAINT_SET,
        `Constraint "${id}" rule must be a single line (no newlines; never store transcripts).`
      );
    }
    const rule = obj.rule.trim();
    if (rule.length === 0 || rule.length > MAX_CONSTRAINT_RULE_CHARS) {
      throw codedError(
        CODE_INVALID_CONSTRAINT_SET,
        `Constraint "${id}" rule must be 1..${MAX_CONSTRAINT_RULE_CHARS} characters (got ${rule.length}).`
      );
    }
    let checkSpec: ConstraintEntry['checkSpec'];
    if (kind === 'required_check') {
      if (obj.checkSpec === undefined) {
        throw codedError(CODE_INVALID_CONSTRAINT_SET, `Constraint "${id}" of kind "required_check" requires checkSpec.`);
      }
      const invalid = describeInvalidTaskCriteria([obj.checkSpec]);
      if (invalid !== undefined) {
        throw codedError(CODE_INVALID_CONSTRAINT_SET, `Constraint "${id}" invalid checkSpec: ${invalid}`);
      }
      checkSpec = structuredClone(obj.checkSpec) as NonNullable<ConstraintEntry['checkSpec']>;
    } else if (obj.checkSpec !== undefined) {
      throw codedError(
        CODE_INVALID_CONSTRAINT_SET,
        `Constraint "${id}" checkSpec only applies to kind "required_check".`
      );
    }

    let splitSpec: ConstraintSplitSpec | undefined;
    if (kind === 'split_rule') {
      const sp = obj.splitSpec as Record<string, unknown> | null | undefined;
      if (sp === null || sp === undefined || typeof sp !== 'object' || Array.isArray(sp)) {
        throw codedError(CODE_INVALID_CONSTRAINT_SET, `Constraint "${id}" of kind "split_rule" requires splitSpec.`);
      }
      if (typeof sp.strategy !== 'string' || !VALID_SPLIT_STRATEGIES.has(sp.strategy)) {
        throw codedError(
          CODE_INVALID_CONSTRAINT_SET,
          `Constraint "${id}" splitSpec.strategy must be by_path_prefix, by_entity, or sequential_freeze.`
        );
      }
      if (
        sp.maxScopeItems !== undefined &&
        (typeof sp.maxScopeItems !== 'number' || !Number.isInteger(sp.maxScopeItems) || sp.maxScopeItems < 1)
      ) {
        throw codedError(CODE_INVALID_CONSTRAINT_SET, `Constraint "${id}" splitSpec.maxScopeItems must be a positive integer.`);
      }
      if (
        sp.disjointPathPrefixes !== undefined &&
        (!Array.isArray(sp.disjointPathPrefixes) ||
          sp.disjointPathPrefixes.some((p) => typeof p !== 'string' || p.trim().length === 0))
      ) {
        throw codedError(
          CODE_INVALID_CONSTRAINT_SET,
          `Constraint "${id}" splitSpec.disjointPathPrefixes must be an array of non-empty strings.`
        );
      }
      splitSpec = {
        strategy: sp.strategy as ConstraintSplitSpec['strategy'],
        ...(sp.maxScopeItems !== undefined ? { maxScopeItems: sp.maxScopeItems as number } : {}),
        ...(sp.disjointPathPrefixes !== undefined
          ? { disjointPathPrefixes: (sp.disjointPathPrefixes as string[]).map((p) => p.trim()) }
          : {}),
      };
    } else if (obj.splitSpec !== undefined) {
      throw codedError(CODE_INVALID_CONSTRAINT_SET, `Constraint "${id}" splitSpec only applies to kind "split_rule".`);
    }

    let scopeMatch: ConstraintEntry['scopeMatch'];
    if (obj.scopeMatch !== undefined) {
      if (obj.scopeMatch === null || typeof obj.scopeMatch !== 'object' || Array.isArray(obj.scopeMatch)) {
        throw codedError(CODE_INVALID_CONSTRAINT_SET, `Constraint "${id}" scopeMatch must be an object.`);
      }
      const sm = obj.scopeMatch as Record<string, unknown>;
      const allowedScopeKeys = new Set(['workKinds', 'workerRoles', 'pathPrefixes', 'toolNames', 'goalTags']);
      const normalizedScope: Record<string, readonly string[]> = {};
      for (const [k, v] of Object.entries(sm)) {
        if (!allowedScopeKeys.has(k)) {
          throw codedError(CODE_INVALID_CONSTRAINT_SET, `Constraint "${id}" scopeMatch has unknown key "${k}".`);
        }
        if (v === undefined) continue;
        if (!Array.isArray(v) || v.some((x) => typeof x !== 'string' || x.trim().length === 0)) {
          throw codedError(
            CODE_INVALID_CONSTRAINT_SET,
            `Constraint "${id}" scopeMatch.${k} must be an array of non-empty strings.`
          );
        }
        normalizedScope[k] = (v as string[]).map((x) => x.trim());
      }
      scopeMatch = normalizedScope as NonNullable<ConstraintEntry['scopeMatch']>;
    }

    return {
      id,
      kind,
      rule,
      ...(scopeMatch !== undefined ? { scopeMatch } : {}),
      ...(checkSpec !== undefined ? { checkSpec } : {}),
      ...(splitSpec !== undefined ? { splitSpec } : {}),
    };
  });
}

export const constraintsKit: KitDefinition = {
  manifest: CONSTRAINTS_KIT,
  contracts: {
    ports: [CONSTRAINTS_CONTRACT, TASKS_CONTRACT],
    points: [...EXECUTOR_POINTS],
    events: [...CONSTRAINTS_EVENTS],
  },
  create(handles, config) {
    const staticSets: ConstraintSetVersionRecord[] = (
      (config.staticSets as readonly RegisterConstraintSetInput[] | undefined) ?? []
    ).map((raw) => {
      const name = typeof raw.name === 'string' ? raw.name.trim() : '';
      if (!NAME_RE.test(name)) {
        throw codedError(CODE_INVALID_CONSTRAINT_SET, `Static constraint set name "${name}" must match ${NAME_RE}.`);
      }
      const entries = validateEntries(raw.entries);
      const domain = typeof raw.domain === 'string' && raw.domain.trim().length > 0 ? raw.domain.trim() : undefined;
      return {
        id: `${name}@v0`,
        name,
        version: 0,
        ...(domain !== undefined ? { domain } : {}),
        entries,
        specHash: stableHash({ name, domain, entries }),
        createdAt: '1970-01-01T00:00:00.000Z',
      };
    });

    const shadowOverrides = new Map<string, string>();

    const getConstraintSet = async (
      ctx: RuntimeContext,
      versionId: string
    ): Promise<ConstraintSetVersionRecord | undefined> => {
      const doc = await handles.storeFor(ctx).get<StoredConstraintSet | StoredHead | StoredActivePointer>(
        COLLECTION,
        versionId
      );
      if (!doc || doc.data.kind !== 'constraint_set') return undefined;
      return toRecord(doc.data);
    };

    const listConstraintSets = async (
      ctx: RuntimeContext,
      name?: string
    ): Promise<readonly ConstraintSetVersionRecord[]> => {
      const store = handles.storeFor(ctx);
      const docs =
        name !== undefined
          ? await store.query<StoredConstraintSet>(COLLECTION, { index: 'by_name', values: [name] })
          : await store.query<StoredConstraintSet>(COLLECTION, { index: 'by_kind', values: ['constraint_set'] });
      return docs
        .filter((d) => d.data.kind === 'constraint_set')
        .map((d) => toRecord(d.data))
        .sort((a, b) => compareText(a.name, b.name) || a.version - b.version);
    };

    const registerConstraintSet = async (
      ctx: RuntimeContext,
      input: RegisterConstraintSetInput
    ): Promise<ConstraintSetVersionRecord> => {
      const name = typeof input.name === 'string' ? input.name.trim() : '';
      if (!NAME_RE.test(name)) {
        throw codedError(CODE_INVALID_CONSTRAINT_SET, `Constraint set name "${String(input.name)}" must match ${NAME_RE}.`);
      }
      const entries = validateEntries(input.entries);
      const domain = typeof input.domain === 'string' && input.domain.trim().length > 0 ? input.domain.trim() : undefined;
      const specHash = stableHash({ name, domain, entries });
      const store = handles.storeFor(ctx);
      const headId = headDocIdFor(name);

      for (let attempt = 1; ; attempt++) {
        const headDoc = await store.get<StoredHead>(COLLECTION, headId);
        const version = (headDoc?.data.latestVersion ?? 0) + 1;
        const id = `${name}@v${version}`;
        const record: ConstraintSetVersionRecord = {
          id,
          name,
          version,
          ...(domain !== undefined ? { domain } : {}),
          entries,
          specHash,
          createdAt: ctx.nowIso(),
          ...(ctx.actorId !== undefined ? { createdBy: ctx.actorId } : {}),
        };
        const nextHead: StoredHead = { kind: 'head', name, latestVersion: version };
        const stored: StoredConstraintSet = { kind: 'constraint_set', ...record };
        const payload: ConstraintsChangedPayload = {
          action: 'registered',
          name,
          constraintSetVersionId: id,
          version,
        };
        try {
          await store.commit({
            writes: [
              {
                kind: 'put',
                collection: COLLECTION,
                id: headId,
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
                type: EVENT_CONSTRAINTS_CHANGED,
                source: CONSTRAINTS_KIT.id,
                traceId: ctx.traceId,
                payload,
              },
            ],
          });
          return record;
        } catch (err) {
          if (!(err instanceof StoreError && err.code === 'CAS_CONFLICT') || attempt >= MAX_CAS_ATTEMPTS) throw err;
        }
      }
    };

    const getActiveConstraintSet = async (
      ctx: RuntimeContext,
      name: string
    ): Promise<ActiveConstraintSetPointer | undefined> => {
      const doc = await handles.storeFor(ctx).get<StoredActivePointer>(COLLECTION, activeDocIdFor(name));
      if (!doc || doc.data.kind !== 'active') return undefined;
      return toPointer(doc.data);
    };

    const setActiveConstraintSet = async (
      ctx: RuntimeContext,
      input: ActivateConstraintSetInput
    ): Promise<ActiveConstraintSetPointer> => {
      const target = await getConstraintSet(ctx, input.constraintSetVersionId);
      if (!target) {
        throw new Error(`Constraint set version "${input.constraintSetVersionId}" was not found.`);
      }
      const store = handles.storeFor(ctx);
      const docId = activeDocIdFor(target.name);
      for (let attempt = 1; ; attempt++) {
        const existing = await store.get<StoredActivePointer>(COLLECTION, docId);
        const storedPtr: StoredActivePointer = {
          kind: 'active',
          name: target.name,
          constraintSetVersionId: target.id,
          version: target.version,
          ...(input.releaseId !== undefined ? { releaseId: input.releaseId } : {}),
          activatedAt: ctx.nowIso(),
          ...(ctx.actorId !== undefined ? { activatedBy: ctx.actorId } : {}),
        };
        const payload: ConstraintsChangedPayload = {
          action: 'activated',
          name: target.name,
          constraintSetVersionId: target.id,
          version: target.version,
          ...(input.releaseId !== undefined ? { releaseId: input.releaseId } : {}),
        };
        try {
          await store.commit({
            writes: [
              {
                kind: 'put',
                collection: COLLECTION,
                id: docId,
                data: storedPtr as unknown as Record<string, unknown>,
                expectedVersion: existing?.version ?? 0,
              },
            ],
            events: [
              {
                type: EVENT_CONSTRAINTS_CHANGED,
                source: CONSTRAINTS_KIT.id,
                traceId: ctx.traceId,
                payload,
              },
            ],
          });
          return toPointer(storedPtr);
        } catch (err) {
          if (!(err instanceof StoreError && err.code === 'CAS_CONFLICT') || attempt >= MAX_CAS_ATTEMPTS) throw err;
        }
      }
    };

    const listActiveConstraintSets = async (ctx: RuntimeContext): Promise<readonly ConstraintSetVersionRecord[]> => {
      const pointers = await handles.storeFor(ctx).query<StoredActivePointer>(COLLECTION, {
        index: 'by_kind',
        values: ['active'],
      });
      const active: ConstraintSetVersionRecord[] = [];
      for (const ptr of pointers) {
        if (ptr.data.kind !== 'active') continue;
        const found = await getConstraintSet(ctx, ptr.data.constraintSetVersionId);
        if (found) active.push(found);
      }
      return active.sort((a, b) => compareText(a.name, b.name));
    };

    const effectiveSetsFor = async (
      ctx: RuntimeContext,
      fallbackTaskId?: string
    ): Promise<readonly ConstraintSetVersionRecord[]> => {
      const merged = new Map<string, ConstraintSetVersionRecord>();
      for (const s of staticSets) merged.set(s.name, s);
      for (const active of await listActiveConstraintSets(ctx)) {
        merged.set(active.name, active);
      }
      if ((ctx.mode ?? 'live') === 'shadow') {
        const overrideId = shadowOverrides.get(shadowKey(ctx));
        if (overrideId !== undefined) {
          const cand = await getConstraintSet(ctx, overrideId);
          if (cand) merged.set(cand.name, cand);
        }
      } else {
        const taskId = ctx.taskId ?? fallbackTaskId;
        if (taskId !== undefined) {
          const tasks = handles.getPort<TasksPort>(TASKS_PORT);
          if (tasks) {
            const task = await tasks.getTask(ctx, taskId);
            const trialTarget = task?.evalTrial?.target;
            if (trialTarget?.kind === 'constraint_set') {
              const cand = await getConstraintSet(ctx, trialTarget.id);
              if (!cand) {
                throw Object.assign(
                  new Error(`Trial target constraint_set "${trialTarget.id}" was not found.`),
                  { code: CODE_TRIAL_TARGET_NOT_FOUND, retryable: false }
                );
              }
              merged.set(cand.name, cand);
            }
          }
        }
      }
      return [...merged.values()].sort((a, b) => compareText(a.name, b.name));
    };

    const deriveTaskScope = async (
      ctx: RuntimeContext,
      taskId: string | undefined
    ): Promise<ConstraintResolveScope | undefined> => {
      if (taskId === undefined) return undefined;
      const tasks = handles.getPort<TasksPort>(TASKS_PORT);
      if (!tasks) return undefined;
      const task = await tasks.getTask(ctx, taskId);
      if (!task) return undefined;
      const procLease = (task.procedureInput?.lease as { paths?: unknown } | undefined)?.paths;
      const paths = Array.isArray(procLease)
        ? procLease.filter((p): p is string => typeof p === 'string')
        : undefined;
      return {
        ...(task.workerRole !== undefined ? { workerRole: task.workerRole } : {}),
        ...(paths !== undefined && paths.length > 0 ? { paths } : {}),
      };
    };

    const resolveMatchingConstraints = async (
      ctx: RuntimeContext,
      scope?: ConstraintResolveScope
    ): Promise<readonly ConstraintEntry[]> => {
      const effectiveScope = scope !== undefined ? scope : await deriveTaskScope(ctx, ctx.taskId);
      const sets = await effectiveSetsFor(ctx);
      const out: ConstraintEntry[] = [];
      for (const set of sets) {
        for (const entry of set.entries) {
          if (matchesConstraintScope(entry.scopeMatch, effectiveScope)) {
            out.push(entry);
          }
        }
      }
      return out;
    };

    const port: ConstraintsPort = {
      registerConstraintSet,
      getConstraintSet,
      listConstraintSets,
      setActiveConstraintSet,
      getActiveConstraintSet,
      listActiveConstraintSets,
      resolveMatchingConstraints,
      async setShadowConstraintSetOverride(ctx, versionId) {
        const key = shadowKey(ctx);
        if (versionId === undefined) {
          shadowOverrides.delete(key);
        } else {
          shadowOverrides.set(key, versionId);
        }
      },
    };

    return {
      ports: {
        [CONSTRAINTS_PORT]: port,
      },
      collectors: {
        'active-constraints': async (ctx: RuntimeContext, input: ContextBuildInput): Promise<readonly ContextItem[]> => {
          const taskId = input?.taskId ?? ctx.taskId;
          const scope = await deriveTaskScope(ctx, taskId);
          const sets = await effectiveSetsFor(ctx, taskId);
          const matched: ConstraintEntry[] = [];
          for (const set of sets) {
            for (const entry of set.entries) {
              if (matchesConstraintScope(entry.scopeMatch, scope)) {
                matched.push(entry);
              }
            }
          }
          if (matched.length === 0) return [];
          return [
            {
              id: 'constraints:active',
              source: 'system',
              tenantId: ctx.tenantId,
              kind: CONSTRAINTS_CONTEXT_KIND,
              tainted: false,
              content: {
                constraints: matched.map((c) => ({
                  id: c.id,
                  kind: c.kind,
                  rule: c.rule,
                })),
              },
            },
          ];
        },
      },
    };
  },
};

export function createConstraintsKit(): KitDefinition {
  return constraintsKit;
}

export default constraintsKit;
