import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { RunManifestRecord } from '@neusym/contract-executor';
import {
  stableHash,
  StoreError,
  type CommitResult,
  type QueryByIndex,
  type RuntimeContext,
  type StoredDoc,
  type TenantCommitRequest,
} from '@neusym/sdk';
import {
  AGENT_DEFS_COLLECTION,
  composeAgentInstructions,
  extractHarnessArtifactRefs,
  getActiveAgentDef,
  getAgentDef,
  getRunManifest,
  listAgentDefs,
  mergeHarnessArtifactRefs,
  pinAgentDefForRun,
  pinRunManifest,
  registerAgentDef,
  RUN_MANIFESTS_COLLECTION,
  setActiveAgentDef,
  type AgentDefStore,
  type RunManifestSetup,
} from '../src/index.js';

/** The fields each index the executors declare reads. */
const INDEX_FIELDS: Readonly<Record<string, string>> = { by_name: 'name', by_kind: 'kind', by_run: 'runId' };

/** A one-tenant in-memory store with compare-and-swap writes, and a way to lose the next commits. */
function memoryStore(): AgentDefStore & { loseNextCommits(n: number): void; commits: number } {
  const docs = new Map<string, { version: number; data: unknown }>();
  let toLose = 0;
  const key = (collection: string, id: string) => `${collection}\u0000${id}`;
  const view = (collection: string, id: string, d: { version: number; data: unknown }): StoredDoc<never> => ({
    tenantId: 't1',
    collection,
    id,
    version: d.version,
    data: structuredClone(d.data) as never,
    updatedAt: '2026-01-01T00:00:00.000Z',
  });
  const store = {
    commits: 0,
    loseNextCommits(n: number) {
      toLose = n;
    },
    async get<T>(collection: string, id: string): Promise<StoredDoc<T> | undefined> {
      const d = docs.get(key(collection, id));
      return d ? (view(collection, id, d) as StoredDoc<T>) : undefined;
    },
    async query<T>(collection: string, filter: QueryByIndex): Promise<readonly StoredDoc<T>[]> {
      const field = INDEX_FIELDS[filter.index]!;
      const out: StoredDoc<T>[] = [];
      for (const [k, d] of docs) {
        const [c, id] = k.split('\u0000') as [string, string];
        if (c === collection && (d.data as Record<string, unknown>)[field] === filter.values[0]) {
          out.push(view(c, id, d) as StoredDoc<T>);
        }
      }
      return out;
    },
    async commit(request: TenantCommitRequest): Promise<CommitResult> {
      store.commits++;
      if (toLose > 0) {
        toLose--;
        throw new StoreError('CAS_CONFLICT', 'a concurrent writer won');
      }
      for (const w of request.writes ?? []) {
        if (w.kind !== 'put') continue;
        const current = docs.get(key(w.collection, w.id))?.version ?? 0;
        if (w.expectedVersion !== undefined && w.expectedVersion !== current) {
          throw new StoreError('CAS_CONFLICT', `${w.collection}/${w.id} is at version ${current}`);
        }
      }
      for (const w of request.writes ?? []) {
        if (w.kind !== 'put') continue;
        const k = key(w.collection, w.id);
        docs.set(k, { version: (docs.get(k)?.version ?? 0) + 1, data: structuredClone(w.data) });
      }
      return { ok: true, commitSeq: store.commits, deduplicated: false, events: [] };
    },
  };
  return store;
}

const ctxOf = (over: Partial<RuntimeContext> = {}): RuntimeContext =>
  ({
    tenantId: 't1',
    traceId: 'trace-1',
    actorId: 'u1',
    nowIso: () => '2026-01-01T00:00:00.000Z',
    nowMs: () => 1_767_225_600_000,
    ...over,
  }) as unknown as RuntimeContext;

const setupOf = (over: Partial<RunManifestSetup> = {}): RunManifestSetup => ({
  deployment: { level: 'draft', kits: {}, drivers: {} } as unknown as RunManifestSetup['deployment'],
  harnessVersion: '0.1.0',
  modelDriver: 'scripted',
  config: { maxSteps: 5, loopRepeatThreshold: 3 },
  tools: [],
  ...over,
});

describe('@neusym/lib-kit-helpers agent definitions', () => {
  it('registers versions of a name, normalizes the tool allowlist, and lists them in name and version order', async () => {
    const store = memoryStore();
    const ctx = ctxOf();
    const v1 = await registerAgentDef(store, ctx, { instructions: 'Be brief.', toolAllowlist: [' b ', 'a', 'b'] });
    const v2 = await registerAgentDef(store, ctx, { instructions: 'Be brief.', toolAllowlist: ['a', 'b'] });
    const other = await registerAgentDef(store, ctx, { name: 'alpha', instructions: 'x', model: ' m1 ', maxSteps: 3 });
    assert.equal(v1.id, 'default@v1');
    assert.equal(v2.id, 'default@v2');
    assert.deepEqual(v1.toolAllowlist, ['a', 'b']);
    assert.equal(v1.specHash, v2.specHash);
    assert.equal(v1.createdBy, 'u1');
    assert.equal(other.model, 'm1');
    assert.deepEqual(await getAgentDef(store, 'default@v2'), v2);
    // A head or pointer document is never read as a definition.
    assert.equal(await getAgentDef(store, '__head__:default'), undefined);
    assert.deepEqual((await listAgentDefs(store)).map((d) => d.id), ['alpha@v1', 'default@v1', 'default@v2']);
    assert.deepEqual((await listAgentDefs(store, 'default')).map((d) => d.id), ['default@v1', 'default@v2']);

    await assert.rejects(registerAgentDef(store, ctx, { name: 'bad name', instructions: 'x' }), /must match/);
    await assert.rejects(registerAgentDef(store, ctx, { instructions: 'x', maxSteps: 0 }), /maxSteps/);
    await assert.rejects(registerAgentDef(store, ctx, { instructions: 'x', temperature: 3 }), /temperature/);
    await assert.rejects(registerAgentDef(store, ctx, { instructions: 'x', effort: 'extreme' as never }), /effort must be one of low, medium, high, xhigh, max/);
    // The effort is part of the spec: another effort is another version with another hash.
    const deep = await registerAgentDef(store, ctx, { name: 'reviewer', instructions: 'Review.', effort: 'xhigh' });
    const quick = await registerAgentDef(store, ctx, { name: 'reviewer', instructions: 'Review.', effort: 'low' });
    assert.deepEqual([deep.effort, quick.effort], ['xhigh', 'low']);
    assert.notEqual(deep.specHash, quick.specHash);
    assert.equal((await getAgentDef(store, deep.id))?.effort, 'xhigh');
    for (const effort of ['low', 'medium', 'high', 'xhigh', 'max'] as const) {
      assert.equal((await registerAgentDef(store, ctx, { name: 'levels', instructions: 'x', effort })).effort, effort);
    }
    await assert.rejects(registerAgentDef(store, ctx, { instructions: 'x', toolAllowlist: [''] }), /toolAllowlist/);
  });

  it('retries a registration that lost a compare-and-swap race, and gives up after five tries', async () => {
    const store = memoryStore();
    store.loseNextCommits(2);
    const def = await registerAgentDef(store, ctxOf(), { instructions: 'x' });
    assert.equal(def.id, 'default@v1');
    assert.equal(store.commits, 3);

    store.loseNextCommits(5);
    await assert.rejects(registerAgentDef(store, ctxOf(), { instructions: 'y' }), (err: unknown) => (err as StoreError).code === 'CAS_CONFLICT');
    assert.equal((await listAgentDefs(store)).length, 1);
  });

  it('activates a definition under its name and, unless told not to, as the default', async () => {
    const store = memoryStore();
    const ctx = ctxOf();
    const a = await registerAgentDef(store, ctx, { name: 'a', instructions: 'x' });
    const b = await registerAgentDef(store, ctx, { name: 'b', instructions: 'y' });
    const ptr = await setActiveAgentDef(store, ctx, { agentDefId: a.id, releaseId: 'rel-1' });
    assert.deepEqual(ptr, { name: 'a', agentDefId: a.id, version: 1, releaseId: 'rel-1', activatedAt: '2026-01-01T00:00:00.000Z', activatedBy: 'u1' });
    await setActiveAgentDef(store, ctx, { agentDefId: b.id, setAsDefault: false });
    assert.equal((await getActiveAgentDef(store))?.agentDefId, a.id);
    assert.equal((await getActiveAgentDef(store, 'b'))?.agentDefId, b.id);
    assert.equal(await getActiveAgentDef(store, 'c'), undefined);
    await assert.rejects(setActiveAgentDef(store, ctx, { agentDefId: 'missing@v1' }), /was not found/);
  });

  it('pins a run to the manifest it started under and records a resume under another setup once', async () => {
    const store = memoryStore();
    const ctx = ctxOf();
    const setup = setupOf();
    const id = await pinRunManifest(store, ctx, { runId: 'run-1', taskId: 'task-1', setup, releaseId: 'rel-1' });
    assert.equal(id, `rm_${stableHash(setup)}`);
    const first = (await getRunManifest(store, 'run-1'))!;
    assert.equal(first.releaseId, 'rel-1');
    assert.equal(first.createdAt, '2026-01-01T00:00:00.000Z');

    const commits = store.commits;
    assert.equal(await pinRunManifest(store, ctx, { runId: 'run-1', taskId: 'task-1', setup }), id);
    assert.equal(store.commits, commits);

    const changed = setupOf({ modelDriver: 'other' });
    assert.equal(await pinRunManifest(store, ctx, { runId: 'run-1', taskId: 'task-1', setup: changed }), id);
    assert.equal(await pinRunManifest(store, ctx, { runId: 'run-1', taskId: 'task-1', setup: changed }), id);
    assert.deepEqual((await getRunManifest(store, 'run-1'))!.resumedUnder, [`rm_${stableHash(changed)}`]);

    // Settings hashed but not kept change the id only; a lost race leaves the other pin standing.
    const hashed = await pinRunManifest(store, ctx, { runId: 'run-2', taskId: 'task-2', setup, alsoHashed: { timeoutMs: 5 } });
    assert.equal(hashed, `rm_${stableHash({ ...setup, timeoutMs: 5 })}`);
    assert.equal(((await getRunManifest(store, 'run-2')) as unknown as Record<string, unknown>).timeoutMs, undefined);
    store.loseNextCommits(1);
    assert.equal(await pinRunManifest(store, ctx, { runId: 'run-3', taskId: 'task-3', setup }), id);
    assert.equal(await getRunManifest(store, 'run-3'), undefined);
  });

  it('chooses the agent definition a run uses: its pin, the task\'s own, a canary, or the default', async () => {
    const store = memoryStore();
    const ctx = ctxOf();
    const live = ctxOf({ mode: 'live' });
    const shadow = ctxOf({ mode: 'shadow' });
    const base = await registerAgentDef(store, ctx, { name: 'agent', instructions: 'v1' });
    const candidate = await registerAgentDef(store, ctx, { name: 'agent', instructions: 'v2' });
    const task = { id: 'task-1' };

    // Nothing active, nothing pinned: the run uses no definition.
    assert.deepEqual(await pinAgentDefForRun(store, live, { task, runId: 'r' }), { ok: true, agentDef: undefined, releaseId: undefined });

    await setActiveAgentDef(store, ctx, { agentDefId: base.id, releaseId: 'rel-base' });
    assert.deepEqual(await pinAgentDefForRun(store, live, { task, runId: 'r' }), { ok: true, agentDef: base, releaseId: 'rel-base' });
    assert.deepEqual(await pinAgentDefForRun(store, shadow, { task, runId: 'r' }), { ok: true, agentDef: base, releaseId: undefined });

    // A live task a canary stage takes runs the candidate under the canary's release; a trial does not.
    const releases = {
      async resolveActiveTargetForTask(_ctx: RuntimeContext, name: string, taskId: string) {
        assert.equal(name, 'agent');
        return taskId === 'task-1' ? { releaseId: 'rel-canary', target: { kind: 'agent_def', id: candidate.id } } : undefined;
      },
    };
    assert.deepEqual(await pinAgentDefForRun(store, live, { task, runId: 'r', releases }), { ok: true, agentDef: candidate, releaseId: 'rel-canary' });
    const trial = { id: 'task-1', evalTrial: { evalRunId: 'e', caseId: 'c', attempt: 1 } };
    assert.deepEqual(await pinAgentDefForRun(store, live, { task: trial, runId: 'r', releases }), { ok: true, agentDef: base, releaseId: 'rel-base' });

    // The task's own definition pins the release only when it is the active one of its name, live.
    assert.deepEqual(await pinAgentDefForRun(store, live, { task: { id: 't', agentDefId: base.id }, runId: 'r' }), { ok: true, agentDef: base, releaseId: 'rel-base' });
    assert.deepEqual(await pinAgentDefForRun(store, live, { task: { id: 't', agentDefId: candidate.id }, runId: 'r' }), { ok: true, agentDef: candidate, releaseId: undefined });
    assert.deepEqual(await pinAgentDefForRun(store, shadow, { task: { id: 't', agentDefId: base.id }, runId: 'r' }), { ok: true, agentDef: base, releaseId: undefined });

    // A run that started keeps what it pinned, even nothing, whatever is active now.
    const pinned: Pick<RunManifestRecord, 'agentDefId' | 'releaseId'> = { agentDefId: candidate.id, releaseId: 'rel-old' };
    assert.deepEqual(await pinAgentDefForRun(store, live, { task, runId: 'r', pinned, releases }), { ok: true, agentDef: candidate, releaseId: 'rel-old' });
    assert.deepEqual(await pinAgentDefForRun(store, live, { task, runId: 'r', pinned: {}, releases }), { ok: true, agentDef: undefined, releaseId: undefined });

    // A definition that cannot be found is named, with the reason the run fails with.
    assert.deepEqual(await pinAgentDefForRun(store, live, { task, runId: 'run-9', pinned: { agentDefId: 'gone@v1' } }), {
      ok: false,
      agentDefId: 'gone@v1',
      reason: 'Agent definition "gone@v1" pinned on run "run-9" was not found.',
    });
    assert.deepEqual(await pinAgentDefForRun(store, live, { task: { id: 'task-9', agentDefId: 'gone@v1' }, runId: 'r' }), {
      ok: false,
      agentDefId: 'gone@v1',
      reason: 'Agent definition "gone@v1" requested by task "task-9" was not found.',
    });
    const toGone = { async resolveActiveTargetForTask() { return { releaseId: 'x', target: { kind: 'agent_def', id: 'gone@v1' } }; } };
    assert.deepEqual(await pinAgentDefForRun(store, live, { task, runId: 'r', releases: toGone }), {
      ok: false,
      agentDefId: 'gone@v1',
      reason: 'Canary/active agent definition "gone@v1" was not found.',
    });
    await store.commit({
      writes: [
        {
          kind: 'put',
          collection: AGENT_DEFS_COLLECTION,
          id: '__active__',
          data: { kind: 'active', pointerName: 'agent', agentDefId: 'gone@v1', version: 1, activatedAt: 'x' },
        },
      ],
    });
    assert.deepEqual(await pinAgentDefForRun(store, live, { task, runId: 'r' }), {
      ok: false,
      agentDefId: 'gone@v1',
      reason: 'Active agent definition "gone@v1" was not found.',
    });
    assert.equal(RUN_MANIFESTS_COLLECTION, 'run_manifests');
  });

  it('resolves a task that names its agent to the name\'s active definition, or its canary, when the run starts', async () => {
    const store = memoryStore();
    const ctx = ctxOf();
    const live = ctxOf({ mode: 'live' });
    const writer1 = await registerAgentDef(store, ctx, { name: 'writer', instructions: 'v1' });
    const writer2 = await registerAgentDef(store, ctx, { name: 'writer', instructions: 'v2' });
    const checker = await registerAgentDef(store, ctx, { name: 'checker', instructions: 'check' });
    const byName = (name: string, id = 'task-1') => ({ id, agentDefName: name });

    // A name with no active definition has no agent to run.
    assert.deepEqual(await pinAgentDefForRun(store, live, { task: byName('writer'), runId: 'r' }), {
      ok: false,
      agentDefId: 'writer',
      reason: 'No agent definition named "writer" is active, so task "task-1" has no agent to run.',
    });

    // The name's active definition, with its release; a promotion reaches the next run that resolves.
    await setActiveAgentDef(store, ctx, { agentDefId: writer1.id, releaseId: 'rel-1', setAsDefault: false });
    await setActiveAgentDef(store, ctx, { agentDefId: checker.id, setAsDefault: false });
    assert.deepEqual(await pinAgentDefForRun(store, live, { task: byName('writer'), runId: 'r' }), { ok: true, agentDef: writer1, releaseId: 'rel-1' });
    await setActiveAgentDef(store, ctx, { agentDefId: writer2.id, releaseId: 'rel-2', setAsDefault: false });
    assert.deepEqual(await pinAgentDefForRun(store, live, { task: byName('writer'), runId: 'r' }), { ok: true, agentDef: writer2, releaseId: 'rel-2' });
    assert.deepEqual(await pinAgentDefForRun(store, live, { task: byName('checker'), runId: 'r' }), { ok: true, agentDef: checker, releaseId: undefined });
    // ...but never a run that already pinned its version.
    assert.deepEqual(
      await pinAgentDefForRun(store, live, { task: byName('writer'), runId: 'r', pinned: { agentDefId: writer1.id, releaseId: 'rel-1' } }),
      { ok: true, agentDef: writer1, releaseId: 'rel-1' }
    );

    // A canary on the name takes the tasks its stage routes, under the name the task asks for.
    const asked: string[] = [];
    const releases = {
      async resolveActiveTargetForTask(_ctx: RuntimeContext, name: string, taskId: string) {
        asked.push(name);
        return name === 'writer' && taskId === 'task-canary' ? { releaseId: 'rel-canary', target: { kind: 'agent_def', id: writer1.id } } : undefined;
      },
    };
    assert.deepEqual(await pinAgentDefForRun(store, live, { task: byName('writer', 'task-canary'), runId: 'r', releases }), {
      ok: true,
      agentDef: writer1,
      releaseId: 'rel-canary',
    });
    assert.deepEqual(await pinAgentDefForRun(store, live, { task: byName('writer', 'task-other'), runId: 'r', releases }), {
      ok: true,
      agentDef: writer2,
      releaseId: 'rel-2',
    });
    assert.deepEqual(await pinAgentDefForRun(store, live, { task: byName('checker', 'task-canary'), runId: 'r', releases }), {
      ok: true,
      agentDef: checker,
      releaseId: undefined,
    });
    assert.deepEqual(asked, ['writer', 'writer', 'checker']);
  });

  it('includes baseInstructions in specHash and composes base ahead of supplemental instructions', async () => {
    const store = memoryStore();
    const ctx = ctxOf();
    const plain = await registerAgentDef(store, ctx, { name: 'helper', instructions: 'Supplemental note.' });
    const withBase = await registerAgentDef(store, ctx, {
      name: 'helper',
      baseInstructions: 'Immutable safety rules.',
      instructions: 'Supplemental note.',
    });
    const withDifferentBase = await registerAgentDef(store, ctx, {
      name: 'helper',
      baseInstructions: 'Changed base rules.',
      instructions: 'Supplemental note.',
    });
    assert.equal(withBase.baseInstructions, 'Immutable safety rules.');
    assert.notEqual(plain.specHash, withBase.specHash);
    assert.notEqual(withBase.specHash, withDifferentBase.specHash);
    assert.equal(composeAgentInstructions(plain), 'Supplemental note.');
    assert.equal(composeAgentInstructions(withBase), 'Immutable safety rules.\n\nSupplemental note.');
    assert.equal(composeAgentInstructions({ baseInstructions: 'Only base.', instructions: '' }), 'Only base.');
    assert.equal(composeAgentInstructions(undefined), '');
  });

  it('extracts singular and plural harness artifact refs from ContextItem.meta and deduplicates merges', () => {
    const refs = extractHarnessArtifactRefs(
      [
        {
          id: 'skill:triage',
          source: 'system',
          tenantId: 't1',
          kind: 'skill_playbook',
          content: 'x',
          tainted: false,
          meta: { artifactKind: 'skill', artifactId: 'triage@v2', artifactVersion: 2 },
        },
        {
          id: 'constraints:active',
          source: 'system',
          tenantId: 't1',
          kind: 'constraints',
          content: {},
          tainted: false,
          meta: {
            artifactRefs: [
              { kind: 'constraint_set', id: 'ops@v1', version: 1 },
              { kind: 'constraint_set', id: 'sec@v3', version: 3 },
              { kind: 'unknown_kind', id: 'ignored' },
            ],
          },
        },
        {
          id: 'mem:1',
          source: 'memory',
          tenantId: 't1',
          kind: 'memory',
          content: 'y',
          tainted: true,
          meta: { artifactKind: 'memory', artifactId: 'claim_1' },
        },
      ],
      0
    );
    assert.deepEqual(refs, [
      { kind: 'skill', id: 'triage@v2', version: 2, step: 0, untrusted: false },
      { kind: 'constraint_set', id: 'ops@v1', version: 1, step: 0, untrusted: false },
      { kind: 'constraint_set', id: 'sec@v3', version: 3, step: 0, untrusted: false },
      { kind: 'memory', id: 'claim_1', step: 0, untrusted: true },
    ]);
    const merged = mergeHarnessArtifactRefs(refs, [
      refs[0]!,
      { kind: 'model_route', id: 'route@v2', version: 2, step: 1, untrusted: false },
    ]);
    assert.equal(merged.length, 5);
  });
});
