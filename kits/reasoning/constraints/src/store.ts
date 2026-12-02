import {
  CODE_INVALID_CONSTRAINT_SET,
  EVENT_CONSTRAINTS_CHANGED,
  matchesConstraintScope,
  type ActivateConstraintSetInput,
  type ActiveConstraintSetPointer,
  type ConstraintEntry,
  type ConstraintResolveScope,
  type ConstraintsChangedPayload,
  type ConstraintSetVersionRecord,
  type RegisterConstraintSetInput,
} from '@neusym/contract-constraints';
import { RELEASES_PORT, type ReleasesPort } from '@neusym/contract-releases';
import { CODE_TRIAL_TARGET_NOT_FOUND, TASKS_PORT, type TasksPort } from '@neusym/contract-tasks';
import { compareText, stableHash, StoreError, type RuntimeContext } from '@neusym/sdk';
import { COLLECTION, CONSTRAINTS_KIT, MAX_CAS_ATTEMPTS, NAME_RE } from './constants.js';
import { activeDocIdFor, codedError, headDocIdFor, shadowKey, toPointer, toRecord } from './helpers.js';
import type { ConstraintsRuntime, StoredActivePointer, StoredConstraintSet, StoredHead } from './types.js';
import { validateEntries } from './validation.js';

export const getConstraintSet = async (
  rt: ConstraintsRuntime,
  ctx: RuntimeContext,
  versionId: string
): Promise<ConstraintSetVersionRecord | undefined> => {
  const { handles } = rt;
  const doc = await handles.storeFor(ctx).get<StoredConstraintSet | StoredHead | StoredActivePointer>(
    COLLECTION,
    versionId
  );
  if (!doc || doc.data.kind !== 'constraint_set') return undefined;
  return toRecord(doc.data);
};

export const listConstraintSets = async (
  rt: ConstraintsRuntime,
  ctx: RuntimeContext,
  name?: string
): Promise<readonly ConstraintSetVersionRecord[]> => {
  const { handles } = rt;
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

export const registerConstraintSet = async (
  rt: ConstraintsRuntime,
  ctx: RuntimeContext,
  input: RegisterConstraintSetInput
): Promise<ConstraintSetVersionRecord> => {
  const { handles } = rt;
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

export const getActiveConstraintSet = async (
  rt: ConstraintsRuntime,
  ctx: RuntimeContext,
  name: string
): Promise<ActiveConstraintSetPointer | undefined> => {
  const { handles } = rt;
  const doc = await handles.storeFor(ctx).get<StoredActivePointer>(COLLECTION, activeDocIdFor(name));
  if (!doc || doc.data.kind !== 'active') return undefined;
  return toPointer(doc.data);
};

export const setActiveConstraintSet = async (
  rt: ConstraintsRuntime,
  ctx: RuntimeContext,
  input: ActivateConstraintSetInput
): Promise<ActiveConstraintSetPointer> => {
  const { handles } = rt;
  const target = await getConstraintSet(rt, ctx, input.constraintSetVersionId);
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

/**
 * Removes the tenant's active pointer for `name` (one CAS delete plus a `deactivated` change event)
 * and returns it; `undefined` when nothing was active. The versions stay on record.
 */
export const deactivateConstraintSet = async (
  rt: ConstraintsRuntime,
  ctx: RuntimeContext,
  name: string
): Promise<ActiveConstraintSetPointer | undefined> => {
  const { handles } = rt;
  const store = handles.storeFor(ctx);
  const docId = activeDocIdFor(name);
  for (let attempt = 1; ; attempt++) {
    const existing = await store.get<StoredActivePointer>(COLLECTION, docId);
    if (!existing || existing.data.kind !== 'active') return undefined;
    const removed = toPointer(existing.data);
    const payload: ConstraintsChangedPayload = {
      action: 'deactivated',
      name: removed.name,
      constraintSetVersionId: removed.constraintSetVersionId,
      version: removed.version,
      ...(removed.releaseId !== undefined ? { releaseId: removed.releaseId } : {}),
    };
    try {
      await store.commit({
        writes: [{ kind: 'delete', collection: COLLECTION, id: docId, expectedVersion: existing.version }],
        events: [
          {
            type: EVENT_CONSTRAINTS_CHANGED,
            source: CONSTRAINTS_KIT.id,
            traceId: ctx.traceId,
            payload,
          },
        ],
      });
      return removed;
    } catch (err) {
      if (!(err instanceof StoreError && err.code === 'CAS_CONFLICT') || attempt >= MAX_CAS_ATTEMPTS) throw err;
    }
  }
};

export const listActiveConstraintSets = async (rt: ConstraintsRuntime, ctx: RuntimeContext): Promise<readonly ConstraintSetVersionRecord[]> => {
  const { handles } = rt;
  const pointers = await handles.storeFor(ctx).query<StoredActivePointer>(COLLECTION, {
    index: 'by_kind',
    values: ['active'],
  });
  const active: ConstraintSetVersionRecord[] = [];
  for (const ptr of pointers) {
    if (ptr.data.kind !== 'active') continue;
    const found = await getConstraintSet(rt, ctx, ptr.data.constraintSetVersionId);
    if (found) active.push(found);
  }
  return active.sort((a, b) => compareText(a.name, b.name));
};

export const effectiveSetsFor = async (
  rt: ConstraintsRuntime,
  ctx: RuntimeContext,
  fallbackTaskId?: string
): Promise<readonly ConstraintSetVersionRecord[]> => {
  const { handles, staticSets, shadowOverrides } = rt;
  const merged = new Map<string, ConstraintSetVersionRecord>();
  for (const s of staticSets) merged.set(s.name, s);
  for (const active of await listActiveConstraintSets(rt, ctx)) {
    merged.set(active.name, active);
  }
  if ((ctx.mode ?? 'live') === 'shadow') {
    const overrideId = shadowOverrides.get(shadowKey(ctx));
    if (overrideId !== undefined) {
      const cand = await getConstraintSet(rt, ctx, overrideId);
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
          const cand = await getConstraintSet(rt, ctx, trialTarget.id);
          if (!cand) {
            throw Object.assign(
              new Error(`Trial target constraint_set "${trialTarget.id}" was not found.`),
              { code: CODE_TRIAL_TARGET_NOT_FOUND, retryable: false }
            );
          }
          merged.set(cand.name, cand);
        }
        // A live task a constraint-set canary's stage takes runs the candidate (the release
        // manager records that it did, so the canary is judged on such tasks only).
        if (task?.evalTrial === undefined && (ctx.mode ?? 'live') === 'live') {
          const releases = handles.getPort<ReleasesPort>(RELEASES_PORT);
          for (const a of (await releases?.resolveCanaryTargetsForTask?.(ctx, taskId, 'constraint_set')) ?? []) {
            const cand = await getConstraintSet(rt, ctx, a.target.id);
            if (cand) merged.set(cand.name, cand);
          }
        }
      }
    }
  }
  return [...merged.values()].sort((a, b) => compareText(a.name, b.name));
};

export const deriveTaskScope = async (
  rt: ConstraintsRuntime,
  ctx: RuntimeContext,
  taskId: string | undefined
): Promise<ConstraintResolveScope | undefined> => {
  const { handles } = rt;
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

export const resolveMatchingConstraints = async (
  rt: ConstraintsRuntime,
  ctx: RuntimeContext,
  scope?: ConstraintResolveScope
): Promise<readonly ConstraintEntry[]> => {
  const effectiveScope = scope !== undefined ? scope : await deriveTaskScope(rt, ctx, ctx.taskId);
  const sets = await effectiveSetsFor(rt, ctx);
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
