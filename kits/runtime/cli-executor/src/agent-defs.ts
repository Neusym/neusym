import type {
  ActivateAgentDefInput,
  ActiveAgentDefPointer,
  AgentDefRecord,
  RegisterAgentDefInput,
  RunManifestRecord,
} from '@neusym/contract-executor';
import { RELEASES_PORT, type ReleasesPort } from '@neusym/contract-releases';
import type { RunRecord, TaskRecord } from '@neusym/contract-tasks';
import { compareText, stableHash, StoreError, type RuntimeContext } from '@neusym/sdk';
import {
  ACTIVE_DEFAULT_DOC_ID,
  AGENT_DEF_NAME,
  AGENT_DEFS,
  CLI_EXECUTOR_KIT,
  DEFAULT_AGENT_DEF_NAME,
  MAX_CAS_ATTEMPTS,
  RUN_MANIFESTS,
} from './constants.js';
import { activeDocIdFor, headDocIdFor, toActivePointer, toAgentDefRecord } from './parsing.js';
import type {
  CliExecutorRuntime,
  StoredActiveAgentDefPointer,
  StoredAgentDefDoc,
  StoredAgentDefHead,
} from './types.js';

export const getAgentDef = async (rt: CliExecutorRuntime, ctx: RuntimeContext, agentDefId: string): Promise<AgentDefRecord | undefined> => {
  const { handles } = rt;
  const doc = await handles
    .storeFor(ctx)
    .get<StoredAgentDefDoc | StoredAgentDefHead | StoredActiveAgentDefPointer>(AGENT_DEFS, agentDefId);
  if (!doc || doc.data.kind !== 'def') return undefined;
  return toAgentDefRecord(doc.data);
};

export const listAgentDefs = async (rt: CliExecutorRuntime, ctx: RuntimeContext, name?: string): Promise<readonly AgentDefRecord[]> => {
  const { handles } = rt;
  const store = handles.storeFor(ctx);
  const docs =
    name !== undefined
      ? await store.query<StoredAgentDefDoc>(AGENT_DEFS, { index: 'by_name', values: [name] })
      : await store.query<StoredAgentDefDoc>(AGENT_DEFS, { index: 'by_kind', values: ['def'] });
  return docs
    .filter((d) => d.data.kind === 'def')
    .map((d) => toAgentDefRecord(d.data))
    .sort((a, b) => compareText(a.name, b.name) || a.version - b.version);
};

export const registerAgentDef = async (rt: CliExecutorRuntime, ctx: RuntimeContext, input: RegisterAgentDefInput): Promise<AgentDefRecord> => {
  const { handles } = rt;
  const name = input.name ?? DEFAULT_AGENT_DEF_NAME;
  if (!AGENT_DEF_NAME.test(name)) {
    throw new Error(`Agent definition name "${name}" must match ${AGENT_DEF_NAME}.`);
  }
  if (typeof input.instructions !== 'string') {
    throw new Error('Agent definition instructions must be a string.');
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
    (typeof input.temperature !== 'number' ||
      !Number.isFinite(input.temperature) ||
      input.temperature < 0 ||
      input.temperature > 2)
  ) {
    throw new Error(`Agent definition temperature must be a finite number in [0, 2], got ${input.temperature}.`);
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
    instructions: input.instructions,
    ...(modelName !== undefined ? { model: modelName } : {}),
    ...(toolAllowlist !== undefined ? { toolAllowlist } : {}),
    ...(input.maxSteps !== undefined ? { maxSteps: input.maxSteps } : {}),
    ...(input.temperature !== undefined ? { temperature: input.temperature } : {}),
  });
  const store = handles.storeFor(ctx);
  const headId = headDocIdFor(name);
  for (let attempt = 1; ; attempt++) {
    const headDoc = await store.get<StoredAgentDefHead>(AGENT_DEFS, headId);
    const version = (headDoc?.data.latestVersion ?? 0) + 1;
    const id = `${name}@v${version}`;
    const record: AgentDefRecord = {
      id,
      name,
      version,
      instructions: input.instructions,
      ...(modelName !== undefined ? { model: modelName } : {}),
      ...(toolAllowlist !== undefined ? { toolAllowlist } : {}),
      ...(input.maxSteps !== undefined ? { maxSteps: input.maxSteps } : {}),
      ...(input.temperature !== undefined ? { temperature: input.temperature } : {}),
      specHash,
      createdAt: ctx.nowIso(),
      ...(ctx.actorId !== undefined ? { createdBy: ctx.actorId } : {}),
    };
    const nextHead: StoredAgentDefHead = { kind: 'head', latestVersion: version };
    const storedDef: StoredAgentDefDoc = { kind: 'def', ...record };
    try {
      await store.commit({
        writes: [
          {
            kind: 'put',
            collection: AGENT_DEFS,
            id: headId,
            data: nextHead as unknown as Record<string, unknown>,
            expectedVersion: headDoc?.version ?? 0,
          },
          {
            kind: 'put',
            collection: AGENT_DEFS,
            id,
            data: storedDef as unknown as Record<string, unknown>,
            expectedVersion: 0,
          },
        ],
      });
      return record;
    } catch (err) {
      if (!(err instanceof StoreError && err.code === 'CAS_CONFLICT') || attempt >= MAX_CAS_ATTEMPTS) throw err;
    }
  }
};

export const getActiveAgentDef = async (rt: CliExecutorRuntime, ctx: RuntimeContext, name?: string): Promise<ActiveAgentDefPointer | undefined> => {
  const { handles } = rt;
  const docId = name === undefined ? ACTIVE_DEFAULT_DOC_ID : activeDocIdFor(name);
  const doc = await handles.storeFor(ctx).get<StoredActiveAgentDefPointer>(AGENT_DEFS, docId);
  if (!doc || doc.data.kind !== 'active') return undefined;
  return toActivePointer(doc.data);
};

export const setActiveAgentDef = async (rt: CliExecutorRuntime, ctx: RuntimeContext, input: ActivateAgentDefInput): Promise<ActiveAgentDefPointer> => {
  const { handles } = rt;
  const def = await getAgentDef(rt, ctx, input.agentDefId);
  if (!def) {
    throw new Error(`Agent definition "${input.agentDefId}" was not found.`);
  }
  const store = handles.storeFor(ctx);
  const namedId = activeDocIdFor(def.name);
  const setDefault = input.setAsDefault !== false;
  for (let attempt = 1; ; attempt++) {
    const namedDoc = await store.get<StoredActiveAgentDefPointer>(AGENT_DEFS, namedId);
    const defaultDoc = setDefault
      ? await store.get<StoredActiveAgentDefPointer>(AGENT_DEFS, ACTIVE_DEFAULT_DOC_ID)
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
        collection: AGENT_DEFS,
        id: namedId,
        data: storedPtr as unknown as Record<string, unknown>,
        expectedVersion: namedDoc?.version ?? 0,
      },
      ...(setDefault
        ? [
            {
              kind: 'put' as const,
              collection: AGENT_DEFS,
              id: ACTIVE_DEFAULT_DOC_ID,
              data: storedPtr as unknown as Record<string, unknown>,
              expectedVersion: defaultDoc?.version ?? 0,
            },
          ]
        : []),
    ];
    try {
      await store.commit({ writes });
      return toActivePointer(storedPtr);
    } catch (err) {
      if (!(err instanceof StoreError && err.code === 'CAS_CONFLICT') || attempt >= MAX_CAS_ATTEMPTS) throw err;
    }
  }
};

export const getRunManifest = async (rt: CliExecutorRuntime, ctx: RuntimeContext, runId: string): Promise<RunManifestRecord | undefined> => {
  const { handles } = rt;
  return (await handles.storeFor(ctx).get<RunManifestRecord>(RUN_MANIFESTS, runId))?.data;
};

export const pinRunManifest = async (
  rt: CliExecutorRuntime,
  ctx: RuntimeContext,
  task: TaskRecord,
  run: RunRecord,
  agentDef?: AgentDefRecord,
  releaseId?: string
): Promise<string> => {
  const { handles, adapter, configuredImage, timeoutMs, billingMode } = rt;
  const setup = {
    deployment: handles.deployment,
    harnessVersion: CLI_EXECUTOR_KIT.version,
    modelDriver: `cli-harness:${adapter}`,
    config: { maxSteps: 1, loopRepeatThreshold: 1 },
    tools: [] as readonly { name: string; effect: string; specHash: string }[],
    adapter,
    ...(configuredImage !== undefined ? { image: configuredImage } : {}),
    ...(task.outputSchema !== undefined ? { outputSchemaHash: stableHash(task.outputSchema) } : {}),
    ...(agentDef !== undefined
      ? {
          agentDefId: agentDef.id,
          agentDefName: agentDef.name,
          agentDefVersion: agentDef.version,
          agentDefHash: agentDef.specHash,
        }
      : {}),
  };
  const manifestHashInput = {
    ...setup,
    billingMode,
    timeoutMs,
  };
  const computedManifestId = `rm_${stableHash(manifestHashInput)}`;

  const store = handles.storeFor(ctx);
  const existing = await store.get<RunManifestRecord>(RUN_MANIFESTS, run.id);
  let next: RunManifestRecord | undefined;
  if (!existing) {
    next = {
      runId: run.id,
      taskId: task.id,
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
            collection: RUN_MANIFESTS,
            id: run.id,
            data: next as unknown as Record<string, unknown>,
            expectedVersion: existing?.version ?? 0,
          },
        ],
      });
    } catch (err) {
      if (!(err instanceof StoreError && err.code === 'CAS_CONFLICT')) throw err;
    }
  }
  return existing?.data.manifestId ?? computedManifestId;
};

/**
 * The agent definition a run uses and the release it pins: the one the run already pinned, the
 * task's own, else the default active one. For a live task an agent canary's stage takes (as the
 * harness routes it), the canary's candidate and release instead, so the canary is judged on the
 * runs that used it. A definition that cannot be found is the run's failure.
 */
export const pinAgentDefForRun = async (
  rt: CliExecutorRuntime,
  ctx: RuntimeContext,
  task: TaskRecord,
  run: RunRecord
): Promise<
  | { readonly pinnedAgentDef: AgentDefRecord | undefined; readonly pinnedReleaseId: string | undefined }
  | { readonly haltCode: string; readonly haltReason: string }
> => {
  let pinnedAgentDef: AgentDefRecord | undefined;
  let pinnedReleaseId: string | undefined = run.checkpoint.releaseId;
  if (run.checkpoint.agentDefId !== undefined) {
    pinnedAgentDef = await getAgentDef(rt, ctx, run.checkpoint.agentDefId);
    if (!pinnedAgentDef) {
      return {
        haltCode: 'AGENT_DEF_NOT_FOUND',
        haltReason: `Agent definition "${run.checkpoint.agentDefId}" pinned on run "${run.id}" was not found.`,
      };
    }
  } else if (task.agentDefId !== undefined) {
    pinnedAgentDef = await getAgentDef(rt, ctx, task.agentDefId);
    if (!pinnedAgentDef) {
      return {
        haltCode: 'AGENT_DEF_NOT_FOUND',
        haltReason: `Agent definition "${task.agentDefId}" requested by task "${task.id}" was not found.`,
      };
    }
    if ((ctx.mode ?? 'live') === 'live') {
      const activeNamed = await getActiveAgentDef(rt, ctx, pinnedAgentDef.name);
      if (activeNamed?.agentDefId === pinnedAgentDef.id) {
        pinnedReleaseId = activeNamed.releaseId;
      }
    }
  } else {
    const defaultActive = await getActiveAgentDef(rt, ctx);
    // As the harness does: a live task an agent canary's stage takes runs the candidate, and the
    // run pins that release, so the canary is judged on the runs that used it.
    const releasesPort =
      (ctx.mode ?? 'live') === 'live' && task.evalTrial === undefined
        ? rt.handles.getPort<ReleasesPort>(RELEASES_PORT)
        : undefined;
    const routed =
      defaultActive && releasesPort?.resolveActiveTargetForTask
        ? await releasesPort.resolveActiveTargetForTask(ctx, defaultActive.name, task.id)
        : undefined;
    if (routed && routed.target.kind === 'agent_def') {
      pinnedAgentDef = await getAgentDef(rt, ctx, routed.target.id);
      if (!pinnedAgentDef) {
        return {
          haltCode: 'AGENT_DEF_NOT_FOUND',
          haltReason: `Canary/active agent definition "${routed.target.id}" was not found.`,
        };
      }
      pinnedReleaseId = routed.releaseId;
    } else if (defaultActive) {
      pinnedAgentDef = await getAgentDef(rt, ctx, defaultActive.agentDefId);
      if (!pinnedAgentDef) {
        return {
          haltCode: 'AGENT_DEF_NOT_FOUND',
          haltReason: `Active agent definition "${defaultActive.agentDefId}" was not found.`,
        };
      }
      if ((ctx.mode ?? 'live') === 'live') {
        pinnedReleaseId = defaultActive.releaseId;
      }
    }
  }
  return { pinnedAgentDef, pinnedReleaseId };
};
