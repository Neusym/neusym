import type {
  ActivateAgentDefInput,
  ActiveAgentDefPointer,
  AgentDefRecord,
  RegisterAgentDefInput,
  RunManifestRecord,
} from '@neusym/contract-executor';
import type { TaskRecord } from '@neusym/contract-tasks';
import { compareText, stableHash, type RuntimeContext, type TenantStoreView } from '@neusym/sdk';
import { isCasConflict, withCasRetry } from './cas.js';

// The versioned agent definitions an `executor@1` provider keeps (`registerAgentDef`,
// `setActiveAgentDef`, ...), the run manifest it pins each run to, and the agent definition a run
// uses. The harness and cli-executor keep them the same way; a kit that uses these declares both
// collections in its manifest: `agent_defs` with indexes `by_name` (`name`) and `by_kind` (`kind`),
// and `run_manifests` with index `by_run` (`runId`).

/** The collection of agent definitions, their per-name heads and the active pointers. */
export const AGENT_DEFS_COLLECTION = 'agent_defs';
/** The collection of run manifests, one document per run keyed by run id. */
export const RUN_MANIFESTS_COLLECTION = 'run_manifests';
/** What an agent definition's name must match. */
export const AGENT_DEF_NAME = /^[A-Za-z0-9._-]{1,64}$/;
/** The name of an agent definition registered without one. */
export const DEFAULT_AGENT_DEF_NAME = 'default';

/**
 * The efforts an agent definition may name: `executor@1`'s `AGENT_DEF_EFFORTS`, repeated because a lib
 * imports contracts for their types only. A level the contract adds later is refused here until it is
 * added too, so no definition is stored with an effort a run could not ask for.
 */
const AGENT_DEF_EFFORT_LEVELS: readonly NonNullable<RegisterAgentDefInput['effort']>[] = ['low', 'medium', 'high', 'xhigh', 'max'];

const ACTIVE_DEFAULT_DOC_ID = '__active__';
const MAX_CAS_ATTEMPTS = 5;

const activeDocIdFor = (name: string): string => `__active__:${name}`;
const headDocIdFor = (name: string): string => `__head__:${name}`;

interface StoredAgentDefHead {
  readonly kind: 'head';
  readonly latestVersion: number;
}

interface StoredAgentDefDoc extends AgentDefRecord {
  readonly kind: 'def';
}

interface StoredActiveAgentDefPointer {
  readonly kind: 'active';
  readonly pointerName: string;
  readonly agentDefId: string;
  readonly version: number;
  readonly releaseId?: string;
  readonly activatedAt: string;
  readonly activatedBy?: string;
}

/** The store reads these helpers make: a kit's `handles.storeFor(ctx)`. */
export type AgentDefReader = Pick<TenantStoreView, 'get' | 'query'>;
/** The store reads and writes these helpers make: a kit's `handles.storeFor(ctx)`. */
export type AgentDefStore = Pick<TenantStoreView, 'get' | 'query' | 'commit'>;

function toAgentDefRecord(doc: StoredAgentDefDoc): AgentDefRecord {
  const { kind: _kind, ...record } = doc;
  return record;
}

function toActivePointer(doc: StoredActiveAgentDefPointer): ActiveAgentDefPointer {
  return {
    name: doc.pointerName,
    agentDefId: doc.agentDefId,
    version: doc.version,
    ...(doc.releaseId !== undefined ? { releaseId: doc.releaseId } : {}),
    activatedAt: doc.activatedAt,
    ...(doc.activatedBy !== undefined ? { activatedBy: doc.activatedBy } : {}),
  };
}

/** Seeds the backoff of a CAS retry on `docId`, so writers of different runs spread apart. */
const casSeed = (ctx: RuntimeContext, docId: string): string => `${ctx.runId ?? ctx.taskId ?? ctx.traceId}:${docId}`;

export const getAgentDef = async (store: AgentDefReader, agentDefId: string): Promise<AgentDefRecord | undefined> => {
  const doc = await store.get<StoredAgentDefDoc | StoredAgentDefHead | StoredActiveAgentDefPointer>(AGENT_DEFS_COLLECTION, agentDefId);
  if (!doc || doc.data.kind !== 'def') return undefined;
  return toAgentDefRecord(doc.data);
};

export const listAgentDefs = async (store: AgentDefReader, name?: string): Promise<readonly AgentDefRecord[]> => {
  const docs =
    name !== undefined
      ? await store.query<StoredAgentDefDoc>(AGENT_DEFS_COLLECTION, { index: 'by_name', values: [name] })
      : await store.query<StoredAgentDefDoc>(AGENT_DEFS_COLLECTION, { index: 'by_kind', values: ['def'] });
  return docs
    .filter((d) => d.data.kind === 'def')
    .map((d) => toAgentDefRecord(d.data))
    .sort((a, b) => compareText(a.name, b.name) || a.version - b.version);
};

export const registerAgentDef = async (
  store: AgentDefStore,
  ctx: RuntimeContext,
  input: RegisterAgentDefInput
): Promise<AgentDefRecord> => {
  const name = input.name ?? DEFAULT_AGENT_DEF_NAME;
  if (!AGENT_DEF_NAME.test(name)) {
    throw new Error(`Agent definition name "${name}" must match ${AGENT_DEF_NAME}.`);
  }
  if (typeof input.instructions !== 'string') {
    throw new Error('Agent definition instructions must be a string.');
  }
  if (input.baseInstructions !== undefined && typeof input.baseInstructions !== 'string') {
    throw new Error('Agent definition baseInstructions must be a string when provided.');
  }
  if (input.model !== undefined && (typeof input.model !== 'string' || input.model.trim().length === 0)) {
    throw new Error('Agent definition model must be a non-empty string when provided.');
  }
  if (
    input.maxSteps !== undefined &&
    (typeof input.maxSteps !== 'number' || !Number.isInteger(input.maxSteps) || input.maxSteps < 1)
  ) {
    throw new Error(`Agent definition maxSteps must be a positive integer, got ${input.maxSteps}.`);
  }
  if (
    input.temperature !== undefined &&
    (typeof input.temperature !== 'number' || !Number.isFinite(input.temperature) || input.temperature < 0 || input.temperature > 2)
  ) {
    throw new Error(`Agent definition temperature must be a finite number in [0, 2], got ${input.temperature}.`);
  }
  if (input.effort !== undefined && !(AGENT_DEF_EFFORT_LEVELS as readonly unknown[]).includes(input.effort)) {
    throw new Error(`Agent definition effort must be one of ${AGENT_DEF_EFFORT_LEVELS.join(', ')}, got ${String(input.effort)}.`);
  }
  let toolAllowlist: string[] | undefined;
  if (input.toolAllowlist !== undefined) {
    if (!Array.isArray(input.toolAllowlist)) {
      throw new Error('Agent definition toolAllowlist must be an array of tool names.');
    }
    const cleaned = input.toolAllowlist.map((t) => {
      if (typeof t !== 'string' || t.trim().length === 0) {
        throw new Error('Agent definition toolAllowlist entries must be non-empty strings.');
      }
      return t.trim();
    });
    toolAllowlist = [...new Set(cleaned)].sort();
  }
  const modelName = input.model?.trim();
  const specHash = stableHash({
    name,
    ...(input.baseInstructions !== undefined ? { baseInstructions: input.baseInstructions } : {}),
    instructions: input.instructions,
    ...(modelName !== undefined ? { model: modelName } : {}),
    ...(toolAllowlist !== undefined ? { toolAllowlist } : {}),
    ...(input.maxSteps !== undefined ? { maxSteps: input.maxSteps } : {}),
    ...(input.temperature !== undefined ? { temperature: input.temperature } : {}),
    ...(input.effort !== undefined ? { effort: input.effort } : {}),
  });
  const headId = headDocIdFor(name);
  return withCasRetry({ attempts: MAX_CAS_ATTEMPTS, seed: casSeed(ctx, headId) }, async () => {
    const headDoc = await store.get<StoredAgentDefHead>(AGENT_DEFS_COLLECTION, headId);
    const version = (headDoc?.data.latestVersion ?? 0) + 1;
    const id = `${name}@v${version}`;
    const record: AgentDefRecord = {
      id,
      name,
      version,
      ...(input.baseInstructions !== undefined ? { baseInstructions: input.baseInstructions } : {}),
      instructions: input.instructions,
      ...(modelName !== undefined ? { model: modelName } : {}),
      ...(toolAllowlist !== undefined ? { toolAllowlist } : {}),
      ...(input.maxSteps !== undefined ? { maxSteps: input.maxSteps } : {}),
      ...(input.temperature !== undefined ? { temperature: input.temperature } : {}),
      ...(input.effort !== undefined ? { effort: input.effort } : {}),
      specHash,
      createdAt: ctx.nowIso(),
      ...(ctx.actorId !== undefined ? { createdBy: ctx.actorId } : {}),
    };
    const nextHead: StoredAgentDefHead = { kind: 'head', latestVersion: version };
    const storedDef: StoredAgentDefDoc = { kind: 'def', ...record };
    await store.commit({
      writes: [
        {
          kind: 'put',
          collection: AGENT_DEFS_COLLECTION,
          id: headId,
          data: nextHead as unknown as Record<string, unknown>,
          expectedVersion: headDoc?.version ?? 0,
        },
        {
          kind: 'put',
          collection: AGENT_DEFS_COLLECTION,
          id,
          data: storedDef as unknown as Record<string, unknown>,
          expectedVersion: 0,
        },
      ],
    });
    return record;
  });
};

export const getActiveAgentDef = async (store: AgentDefReader, name?: string): Promise<ActiveAgentDefPointer | undefined> => {
  const docId = name === undefined ? ACTIVE_DEFAULT_DOC_ID : activeDocIdFor(name);
  const doc = await store.get<StoredActiveAgentDefPointer>(AGENT_DEFS_COLLECTION, docId);
  if (!doc || doc.data.kind !== 'active') return undefined;
  return toActivePointer(doc.data);
};

export const setActiveAgentDef = async (
  store: AgentDefStore,
  ctx: RuntimeContext,
  input: ActivateAgentDefInput
): Promise<ActiveAgentDefPointer> => {
  const def = await getAgentDef(store, input.agentDefId);
  if (!def) {
    throw new Error(`Agent definition "${input.agentDefId}" was not found.`);
  }
  const namedId = activeDocIdFor(def.name);
  const setDefault = input.setAsDefault !== false;
  return withCasRetry({ attempts: MAX_CAS_ATTEMPTS, seed: casSeed(ctx, namedId) }, async () => {
    const namedDoc = await store.get<StoredActiveAgentDefPointer>(AGENT_DEFS_COLLECTION, namedId);
    const defaultDoc = setDefault
      ? await store.get<StoredActiveAgentDefPointer>(AGENT_DEFS_COLLECTION, ACTIVE_DEFAULT_DOC_ID)
      : undefined;
    const storedPtr: StoredActiveAgentDefPointer = {
      kind: 'active',
      pointerName: def.name,
      agentDefId: def.id,
      version: def.version,
      ...(input.releaseId !== undefined ? { releaseId: input.releaseId } : {}),
      activatedAt: ctx.nowIso(),
      ...(ctx.actorId !== undefined ? { activatedBy: ctx.actorId } : {}),
    };
    const writes = [
      {
        kind: 'put' as const,
        collection: AGENT_DEFS_COLLECTION,
        id: namedId,
        data: storedPtr as unknown as Record<string, unknown>,
        expectedVersion: namedDoc?.version ?? 0,
      },
      ...(setDefault
        ? [
            {
              kind: 'put' as const,
              collection: AGENT_DEFS_COLLECTION,
              id: ACTIVE_DEFAULT_DOC_ID,
              data: storedPtr as unknown as Record<string, unknown>,
              expectedVersion: defaultDoc?.version ?? 0,
            },
          ]
        : []),
    ];
    await store.commit({ writes });
    return toActivePointer(storedPtr);
  });
};

export const getRunManifest = async (store: AgentDefReader, runId: string): Promise<RunManifestRecord | undefined> =>
  (await store.get<RunManifestRecord>(RUN_MANIFESTS_COLLECTION, runId))?.data;

/** What a run is pinned to, as an executor describes it: everything in its manifest but the record's own fields. */
export type RunManifestSetup = Omit<RunManifestRecord, 'runId' | 'taskId' | 'manifestId' | 'releaseId' | 'createdAt' | 'resumedUnder'>;

export interface PinRunManifestInput {
  readonly runId: string;
  readonly taskId: string;
  readonly setup: RunManifestSetup;
  /**
   * Settings that set the manifest id without being kept in the record (cli-executor's billing mode
   * and timeout). The id is `rm_` and the stable hash of `setup` with these added.
   */
  readonly alsoHashed?: Readonly<Record<string, unknown>>;
  readonly releaseId?: string;
}

/**
 * Records the manifest a run starts (or resumes) under and returns its id. The first manifest stays
 * the run's own (with the agent definition and release it pinned); a resume under a different setup
 * is added to `resumedUnder`.
 */
export const pinRunManifest = async (store: AgentDefStore, ctx: RuntimeContext, input: PinRunManifestInput): Promise<string> => {
  const { runId, taskId, setup, releaseId } = input;
  const computedManifestId = `rm_${stableHash(input.alsoHashed !== undefined ? { ...setup, ...input.alsoHashed } : setup)}`;

  const existing = await store.get<RunManifestRecord>(RUN_MANIFESTS_COLLECTION, runId);
  let next: RunManifestRecord | undefined;
  if (!existing) {
    next = {
      runId,
      taskId,
      manifestId: computedManifestId,
      ...setup,
      ...(releaseId !== undefined ? { releaseId } : {}),
      createdAt: ctx.nowIso(),
    };
  } else if (
    existing.data.manifestId !== computedManifestId &&
    !(existing.data.resumedUnder ?? []).includes(computedManifestId)
  ) {
    next = { ...existing.data, resumedUnder: [...(existing.data.resumedUnder ?? []), computedManifestId] };
  }
  if (next) {
    try {
      await store.commit({
        writes: [
          {
            kind: 'put',
            collection: RUN_MANIFESTS_COLLECTION,
            id: runId,
            data: next as unknown as Record<string, unknown>,
            expectedVersion: existing?.version ?? 0,
          },
        ],
      });
    } catch (err) {
      // Another executor of this run pinned it first; its record stands.
      if (!isCasConflict(err)) throw err;
    }
  }
  return existing ? existing.data.manifestId : computedManifestId;
};

export interface AgentDefPinInput {
  readonly task: Pick<TaskRecord, 'id' | 'agentDefId' | 'agentDefName' | 'evalTrial'>;
  readonly runId: string;
  /** What the run pinned when it started: its run manifest, when it has one. */
  readonly pinned?: Pick<RunManifestRecord, 'agentDefId' | 'releaseId'>;
  /**
   * `releases@1`, when bound: it routes a live task to an agent canary's candidate. Typed by shape,
   * so this lib does not depend on the releases contract.
   */
  readonly releases?: {
    resolveActiveTargetForTask?(
      ctx: RuntimeContext,
      name: string,
      taskId: string
    ): Promise<{ readonly releaseId: string; readonly target: { readonly kind: string; readonly id: string } } | undefined>;
  };
}

/**
 * The agent definition a run uses and the release it pins, or the definition that could not be
 * found (the run's failure, `AGENT_DEF_NOT_FOUND`): for a task that names its agent, the name.
 */
export type AgentDefPin =
  | { readonly ok: true; readonly agentDef: AgentDefRecord | undefined; readonly releaseId: string | undefined }
  | { readonly ok: false; readonly agentDefId: string; readonly reason: string };

/**
 * The agent definition a run uses and the release it pins: what the run already pinned (v5-09: an
 * in-flight run keeps its starting agent definition and release across later release promotions),
 * else the task's own exact one (`agentDefId`), else the one its name resolves to now
 * (`agentDefName`: the name's active definition), else the default active one. A live task an agent
 * canary's stage takes (under the name it asks for, or the default's) runs the canary's candidate and
 * pins its release, so the canary is judged on the runs that used it. An evaluation trial is never
 * routed by a canary.
 */
export const pinAgentDefForRun = async (store: AgentDefReader, ctx: RuntimeContext, input: AgentDefPinInput): Promise<AgentDefPin> => {
  const { task, runId, pinned } = input;
  const live = (ctx.mode ?? 'live') === 'live';
  const missing = (agentDefId: string, reason: string): AgentDefPin => ({ ok: false, agentDefId, reason });
  if (pinned) {
    if (pinned.agentDefId === undefined) return { ok: true, agentDef: undefined, releaseId: pinned.releaseId };
    const agentDef = await getAgentDef(store, pinned.agentDefId);
    if (!agentDef) {
      return missing(pinned.agentDefId, `Agent definition "${pinned.agentDefId}" pinned on run "${runId}" was not found.`);
    }
    return { ok: true, agentDef, releaseId: pinned.releaseId };
  }
  if (task.agentDefId !== undefined) {
    const agentDef = await getAgentDef(store, task.agentDefId);
    if (!agentDef) {
      return missing(task.agentDefId, `Agent definition "${task.agentDefId}" requested by task "${task.id}" was not found.`);
    }
    const activeNamed = live ? await getActiveAgentDef(store, agentDef.name) : undefined;
    return { ok: true, agentDef, releaseId: activeNamed?.agentDefId === agentDef.id ? activeNamed.releaseId : undefined };
  }
  const releases = live && task.evalTrial === undefined ? input.releases : undefined;
  if (task.agentDefName !== undefined) {
    const name = task.agentDefName;
    const routedNamed = releases?.resolveActiveTargetForTask ? await releases.resolveActiveTargetForTask(ctx, name, task.id) : undefined;
    if (routedNamed && routedNamed.target.kind === 'agent_def') {
      const agentDef = await getAgentDef(store, routedNamed.target.id);
      if (!agentDef) return missing(routedNamed.target.id, `Canary/active agent definition "${routedNamed.target.id}" for "${name}" was not found.`);
      return { ok: true, agentDef, releaseId: routedNamed.releaseId };
    }
    const active = await getActiveAgentDef(store, name);
    if (!active) {
      return missing(name, `No agent definition named "${name}" is active, so task "${task.id}" has no agent to run.`);
    }
    const agentDef = await getAgentDef(store, active.agentDefId);
    if (!agentDef) return missing(active.agentDefId, `Active agent definition "${active.agentDefId}" was not found.`);
    return { ok: true, agentDef, releaseId: live ? active.releaseId : undefined };
  }
  const defaultActive = await getActiveAgentDef(store);
  const routed =
    defaultActive && releases?.resolveActiveTargetForTask
      ? await releases.resolveActiveTargetForTask(ctx, defaultActive.name, task.id)
      : undefined;
  if (routed && routed.target.kind === 'agent_def') {
    const agentDef = await getAgentDef(store, routed.target.id);
    if (!agentDef) return missing(routed.target.id, `Canary/active agent definition "${routed.target.id}" was not found.`);
    return { ok: true, agentDef, releaseId: routed.releaseId };
  }
  if (defaultActive) {
    const agentDef = await getAgentDef(store, defaultActive.agentDefId);
    if (!agentDef) {
      return missing(defaultActive.agentDefId, `Active agent definition "${defaultActive.agentDefId}" was not found.`);
    }
    return { ok: true, agentDef, releaseId: live ? defaultActive.releaseId : undefined };
  }
  return { ok: true, agentDef: undefined, releaseId: undefined };
};
