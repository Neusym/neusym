import type {
  ActivateSkillInput,
  ActiveSkillPointer,
  RegisterSkillInput,
  SkillPackageConfig,
  SkillVersionRecord,
} from '@neusym/contract-skills';
import { compareText, stableHash, type RuntimeContext } from '@neusym/sdk';
import { COLLECTION, MAX_CAS_ATTEMPTS } from './constants.js';
import { activeDocId, headDocId, isCasConflict, toActivePointer, toSkillRecord } from './helpers.js';
import { validateSkillPackage } from './skill-md.js';
import type { SkillsRuntime, StoredActiveSkillPointer, StoredSkillHead, StoredSkillVersion } from './types.js';

export const getSkill = async (rt: SkillsRuntime, ctx: RuntimeContext, skillVersionId: string): Promise<SkillVersionRecord | undefined> => {
  const { handles } = rt;
  if (skillVersionId.startsWith('__')) return undefined;
  const doc = await handles.storeFor(ctx).get<StoredSkillVersion>(COLLECTION, skillVersionId);
  if (!doc || doc.data.kind !== 'skill') return undefined;
  return toSkillRecord(doc.data);
};

export const listSkills = async (rt: SkillsRuntime, ctx: RuntimeContext, name?: string): Promise<readonly SkillVersionRecord[]> => {
  const { handles } = rt;
  const store = handles.storeFor(ctx);
  const docs =
    name !== undefined
      ? await store.query<StoredSkillVersion>(COLLECTION, { index: 'by_name', values: [name] })
      : await store.query<StoredSkillVersion>(COLLECTION, { index: 'by_kind', values: ['skill'] });
  return docs
    .filter((d) => d.data.kind === 'skill')
    .map((d) => toSkillRecord(d.data))
    .sort((a, b) => compareText(a.name, b.name) || a.version - b.version);
};

export const registerSkill = async (rt: SkillsRuntime, ctx: RuntimeContext, input: RegisterSkillInput): Promise<SkillVersionRecord> => {
  const { handles, allowScriptsWithoutRunner, runner } = rt;
  const candidatePkg: SkillPackageConfig = {
    id: input.name,
    workKind: input.workKind,
    title: input.title,
    instructions: input.instructions,
    ...(input.triggers !== undefined ? { triggers: input.triggers } : {}),
    ...(input.script !== undefined ? { script: input.script } : {}),
  };
  // Coded, so a caller (the operator server) can answer a bad registration as a client error.
  const errors = validateSkillPackage(candidatePkg);
  if (errors.length > 0) {
    throw Object.assign(new Error(errors.join(' ')), { code: 'INVALID_SKILL' });
  }
  if (candidatePkg.script !== undefined && !runner && !allowScriptsWithoutRunner) {
    throw Object.assign(
      new Error('Skill packages with scripts require runner@1 to be bound (or set allowScriptsWithoutRunner: true).'),
      { code: 'INVALID_SKILL' }
    );
  }

  const triggers =
    input.triggers !== undefined ? [...new Set(input.triggers.map((t) => t.trim()).filter(Boolean))] : undefined;
  const specHash = stableHash({
    name: input.name,
    workKind: input.workKind.trim(),
    title: input.title.trim(),
    instructions: input.instructions,
    ...(triggers !== undefined ? { triggers } : {}),
    ...(input.script !== undefined ? { script: input.script } : {}),
  });

  const store = handles.storeFor(ctx);
  const hId = headDocId(input.name);
  for (let attempt = 1; ; attempt++) {
    const headDoc = await store.get<StoredSkillHead>(COLLECTION, hId);
    const version = (headDoc?.data.latestVersion ?? 0) + 1;
    const id = `${input.name}@v${version}`;
    const record: SkillVersionRecord = {
      id,
      name: input.name,
      version,
      workKind: input.workKind.trim(),
      title: input.title.trim(),
      instructions: input.instructions,
      ...(triggers !== undefined && triggers.length > 0 ? { triggers } : {}),
      ...(input.script !== undefined ? { script: structuredClone(input.script) } : {}),
      specHash,
      createdAt: ctx.nowIso(),
      ...(ctx.actorId !== undefined ? { createdBy: ctx.actorId } : {}),
    };
    const nextHead: StoredSkillHead = { kind: 'head', latestVersion: version };
    const storedSkill: StoredSkillVersion = { kind: 'skill', ...record };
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
            data: storedSkill as unknown as Record<string, unknown>,
            expectedVersion: 0,
          },
        ],
      });
      return record;
    } catch (err) {
      if (!isCasConflict(err) || attempt >= MAX_CAS_ATTEMPTS) throw err;
    }
  }
};

export const getActiveSkill = async (rt: SkillsRuntime, ctx: RuntimeContext, name: string): Promise<ActiveSkillPointer | undefined> => {
  const { handles } = rt;
  const doc = await handles.storeFor(ctx).get<StoredActiveSkillPointer>(COLLECTION, activeDocId(name));
  if (!doc || doc.data.kind !== 'active') return undefined;
  return toActivePointer(doc.data);
};

export const setActiveSkill = async (rt: SkillsRuntime, ctx: RuntimeContext, input: ActivateSkillInput): Promise<ActiveSkillPointer> => {
  const { handles } = rt;
  const skill = await getSkill(rt, ctx, input.skillVersionId);
  if (!skill) {
    throw new Error(`Skill version "${input.skillVersionId}" was not found.`);
  }
  const store = handles.storeFor(ctx);
  const aId = activeDocId(skill.name);
  for (let attempt = 1; ; attempt++) {
    const existing = await store.get<StoredActiveSkillPointer>(COLLECTION, aId);
    const storedPtr: StoredActiveSkillPointer = {
      kind: 'active',
      pointerName: skill.name,
      skillVersionId: skill.id,
      version: skill.version,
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
      });
      return toActivePointer(storedPtr);
    } catch (err) {
      if (!isCasConflict(err) || attempt >= MAX_CAS_ATTEMPTS) throw err;
    }
  }
};

/**
 * Removes the tenant's active pointer for `name` (one CAS delete) and returns it; `undefined` when
 * nothing was active. The versions stay on record.
 */
export const deactivateSkill = async (rt: SkillsRuntime, ctx: RuntimeContext, name: string): Promise<ActiveSkillPointer | undefined> => {
  const { handles } = rt;
  const store = handles.storeFor(ctx);
  const aId = activeDocId(name);
  for (let attempt = 1; ; attempt++) {
    const existing = await store.get<StoredActiveSkillPointer>(COLLECTION, aId);
    if (!existing || existing.data.kind !== 'active') return undefined;
    try {
      await store.commit({ writes: [{ kind: 'delete', collection: COLLECTION, id: aId, expectedVersion: existing.version }] });
      return toActivePointer(existing.data);
    } catch (err) {
      if (!isCasConflict(err) || attempt >= MAX_CAS_ATTEMPTS) throw err;
    }
  }
};

export const listActiveSkills = async (rt: SkillsRuntime, ctx: RuntimeContext): Promise<readonly SkillVersionRecord[]> => {
  const { handles } = rt;
  const store = handles.storeFor(ctx);
  const pointers = await store.query<StoredActiveSkillPointer>(COLLECTION, {
    index: 'by_kind',
    values: ['active'],
  });
  const active: SkillVersionRecord[] = [];
  for (const ptrDoc of pointers) {
    if (ptrDoc.data.kind !== 'active') continue;
    const skill = await getSkill(rt, ctx, ptrDoc.data.skillVersionId);
    if (skill) active.push(skill);
  }
  return active.sort((a, b) => compareText(a.name, b.name));
};
