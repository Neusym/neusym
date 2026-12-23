import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  BLACKBOARD_ACQUIRE_TOOL,
  BLACKBOARD_LIST_TOOL,
  BLACKBOARD_LIVE_SYNC_CONTEXT_KIND,
  BLACKBOARD_PORT,
  BLACKBOARD_RELEASE_TOOL,
  CODE_CONTRACT_FROZEN,
  CODE_DEADLOCK_YIELD,
  CODE_INVALID_LEASE_PATH,
  CODE_RESOURCE_LOCK_CONFLICT,
  EVENT_BLACKBOARD_CHANGED,
  EVENT_BLACKBOARD_CONTRACT_CHANGED,
  buildBlackboardContractCases,
  leasePathsOverlap,
  normalizeLeasePath,
  type BlackboardChangedPayload,
  type BlackboardContractChangedPayload,
  type BlackboardPort,
} from '@neusym/contract-blackboard';
import { POINT_CONTEXT_BUILD, POINT_CONTEXT_DELTA } from '@neusym/contract-executor';
import { TASKS_PORT, type RunRecord, type TaskRecord, type TasksPort } from '@neusym/contract-tasks';
import { TOOLS_PORT, type ToolsPort } from '@neusym/contract-tools';
import inprocBusDriver from '@neusym/driver-bus-inproc';
import memoryQueueDriver from '@neusym/driver-queue-memory';
import memoryStoreDriver from '@neusym/driver-store-memory';
import budgetKit from '@neusym/kit-budget';
import tasksKit from '@neusym/kit-tasks';
import toolGatewayKit from '@neusym/kit-tool-gateway';
import { EMPTY_CONFIG_SCHEMA, type DriverDefinition, type KitDefinition, type RuntimeContext } from '@neusym/sdk';
import { bootKitInIsolation, createBaseplateHarness } from '@neusym/testkit';
import blackboardKit from '../src/index.js';

function drivers(): Map<string, DriverDefinition> {
  return new Map<string, DriverDefinition>([
    ['store', memoryStoreDriver],
    ['bus', inprocBusDriver],
    ['queue', memoryQueueDriver],
  ]);
}

const allowCompleteKit: KitDefinition = {
  manifest: {
    id: 'stub-complete-auth',
    version: '0.1.0',
    needs: { minLevel: 'review' },
    provides: [],
    requires: [],
    optional: [],
    owns: [],
    collections: [],
    runs: [],
    authorityFor: ['task.complete'],
    contributes: [{ point: 'task.complete', kind: 'guard', stage: 'allow', phase: 'authority' }],
    events: { publishes: [], listens: [] },
    configSchema: EMPTY_CONFIG_SCHEMA,
  },
  create: () => ({ guards: { allow: () => ({ decision: 'allow' }) } }),
};

describe('@neusym/kit-blackboard (standalone + blackboard@1 contract suite)', () => {
  for (const tc of buildBlackboardContractCases(async () => {
    const h = await bootKitInIsolation(blackboardKit, {
      level: 'review',
      driverDefinitions: drivers(),
      extraKits: [tasksKit, budgetKit, toolGatewayKit, allowCompleteKit],
    });
    return {
      blackboard: h.kernel.requirePort<BlackboardPort>(BLACKBOARD_PORT),
      ctxRunA: h.kernel.createContext({ tenantId: 't1', actorId: 'worker-a', runId: 'run-a', taskId: 'task-a' }),
      ctxRunB: h.kernel.createContext({ tenantId: 't1', actorId: 'worker-b', runId: 'run-b', taskId: 'task-b' }),
      ctxNoRun: h.kernel.createContext({ tenantId: 't1', actorId: 'host' }),
      otherTenantCtx: h.kernel.createContext({ tenantId: 't2', actorId: 'worker-a', runId: 'run-a', taskId: 'task-a' }),
      advanceMs: (ms: number) => h.clock.advance(ms),
      cleanup: () => h.stop(),
    };
  })) {
    it(`contract: ${tc.name}`, () => tc.run());
  }

  it('normalizes paths and computes overlaps per spec (case-sensitive, whole scope, segment ..)', () => {
    assert.equal(normalizeLeasePath('a//b'), 'a/b');
    assert.equal(normalizeLeasePath('./a/b'), 'a/b');
    assert.equal(normalizeLeasePath('a/./b'), 'a/b');
    assert.equal(normalizeLeasePath('  /a/b/  '), 'a/b');
    assert.equal(normalizeLeasePath('a..b/c'), 'a..b/c');
    assert.equal(normalizeLeasePath('*'), '');
    assert.equal(normalizeLeasePath('/'), '');
    assert.equal(normalizeLeasePath('.'), '');
    assert.equal(normalizeLeasePath(''), '');
    assert.equal(normalizeLeasePath('A/b'), 'A/b');

    assert.equal(leasePathsOverlap('packages/auth', 'packages/auth/login.ts'), true);
    assert.equal(leasePathsOverlap('packages/auth', 'packages/auth-other'), false);
    assert.equal(leasePathsOverlap('packages/auth', 'packages/Auth'), false);
    assert.equal(leasePathsOverlap('a//b', 'a/b'), true);
    assert.equal(leasePathsOverlap('./a/b', 'a/b'), true);
    assert.equal(leasePathsOverlap('a/./b', 'a/b'), true);
    assert.equal(leasePathsOverlap('*', 'anything/at/all'), true);

    for (const invalid of ['..', '../x', 'a/../b', 'a/..', 'a\\b', 'packages/*', 'a*b', 'a\0b']) {
      assert.throws(
        () => normalizeLeasePath(invalid),
        (err: unknown) => (err as { code?: string }).code === CODE_INVALID_LEASE_PATH,
        `expected INVALID_LEASE_PATH for ${JSON.stringify(invalid)}`
      );
    }
  });

  it('keeps lease across park/resume (epoch changes, runId stays), emits path-free events, and releases leases when task ends', async () => {
    const h = await createBaseplateHarness({
      level: 'review',
      levelRules: [],
      kits: [blackboardKit, tasksKit, budgetKit, toolGatewayKit, allowCompleteKit],
      driverDefinitions: drivers(),
    });
    try {
      const blackboard = h.kernel.requirePort<BlackboardPort>(BLACKBOARD_PORT);
      const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);
      const tools = h.kernel.requirePort<ToolsPort>(TOOLS_PORT);

      // Tools are registered with effect: 'read'
      assert.equal(tools.getTool(BLACKBOARD_ACQUIRE_TOOL)?.effect, 'read');
      assert.equal(tools.getTool(BLACKBOARD_RELEASE_TOOL)?.effect, 'read');
      assert.equal(tools.getTool(BLACKBOARD_LIST_TOOL)?.effect, 'read');

      let leaseIdFromStep1 = '';
      let phase = 0;

      tasks.registerExecutor(async (ctx: RuntimeContext, task: TaskRecord, run: RunRecord): Promise<TaskRecord> => {
        phase++;
        if (phase === 1) {
          // Acquire two leases during epoch 1 via tool and park the task.
          const acq1 = await tools.invoke(ctx, {
            toolName: BLACKBOARD_ACQUIRE_TOOL,
            args: { resourceScope: 'repo:one', paths: ['packages/auth'], ttlMs: 60_000 },
          });
          assert.equal(acq1.status, 'ok');
          const d1 = acq1.data as { ok: true; lease: { id: string; holderRunId: string; holderTaskId?: string } };
          assert.equal(d1.ok, true);
          assert.equal(d1.lease.holderRunId, run.id);
          assert.equal(d1.lease.holderTaskId, task.id);
          leaseIdFromStep1 = d1.lease.id;

          const acq2 = await tools.invoke(ctx, {
            toolName: BLACKBOARD_ACQUIRE_TOOL,
            args: { resourceScope: 'repo:two', paths: ['docs/spec.md'], ttlMs: 60_000 },
          });
          assert.equal(acq2.status, 'ok');

          await tasks.saveCheckpoint(ctx, run.id, {
            step: 1,
            tainted: true,
          });
          return tasks.transitionTask(ctx, task.id, 'waiting', {
            waitingFor: { kind: 'approval', ref: 'apr-1' },
          });
        }

        // Phase 2: resumed run has higher claimEpoch, same runId — still holds its lease!
        assert.ok((run.claimEpoch ?? 0) >= 2, `expected claimEpoch >= 2 after resume, got ${run.claimEpoch}`);

        // Can re-acquire overlapping path without self-conflict
        const reAcq = await tools.invoke(ctx, {
          toolName: BLACKBOARD_ACQUIRE_TOOL,
          args: { resourceScope: 'repo:one', paths: ['packages/auth/login.ts'], ttlMs: 60_000 },
        });
        assert.equal(reAcq.status, 'ok');
        const reData = reAcq.data as { ok: true; lease: { id: string } };
        assert.equal(reData.ok, true);
        assert.equal(reData.lease.id, leaseIdFromStep1);

        // A malformed call is refused in the kit's own words, which do not taint the run.
        const malformed = await tools.invoke(ctx, {
          toolName: BLACKBOARD_ACQUIRE_TOOL,
          args: { resourceScope: 'repo:one', paths: [] },
        });
        assert.deepEqual([malformed.status, malformed.code, malformed.untrusted], ['error', 'INVALID_LEASE_PATH', false]);

        // Can release lease #1 via tool even on a tainted run
        const rel = await tools.invoke(ctx, {
          toolName: BLACKBOARD_RELEASE_TOOL,
          args: { leaseId: leaseIdFromStep1 },
        });
        assert.equal(rel.status, 'ok');
        assert.equal((rel.data as { released: boolean }).released, true);

        // Leave lease #2 held until task completes so task.changed cleanup is exercised.
        const done = await tasks.completeTask(ctx, task.id, {
          output: 'Done after park and resume.',
        });
        return done.task;
      });

      const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'lead-1' });
      const task = await tasks.createTask(ctx, { prompt: 'Work with leases across park and resume.' });

      // Epoch 1 -> parks in waiting while holding both leases
      const parked = await tasks.runTask(ctx, task.id);
      assert.equal(parked.status, 'waiting');

      // listLeases by holderTaskId returns both leases
      const byTask = await blackboard.listLeases(ctx, { holderTaskId: task.id });
      assert.equal(byTask.length, 2);

      // Another run cannot touch packages/auth while parked
      const otherCtx = h.kernel.createContext({ tenantId: 't1', actorId: 'other', runId: 'run-other' });
      const blocked = await blackboard.acquireLease(otherCtx, {
        resourceScope: 'repo:one',
        paths: ['packages/auth/login.ts'],
      });
      assert.equal(blocked.ok, false);
      assert.equal(blocked.code, CODE_RESOURCE_LOCK_CONFLICT);

      // Wake and resume task (epoch 2)
      await tasks.transitionTask(ctx, task.id, 'queued');
      const done = await tasks.runTask(ctx, task.id);
      assert.equal(done.status, 'completed');

      // Lease #1 was already released inside epoch 2; lease #2 still exists until task.changed is drained.
      assert.equal((await blackboard.listLeases(ctx, { resourceScope: 'repo:one' })).length, 0);
      assert.equal((await blackboard.listLeases(ctx, { resourceScope: 'repo:two' })).length, 1);

      // Drain task.changed -> lease #2 is automatically released!
      await h.kernel.drainEvents('t1');
      assert.equal((await blackboard.listLeases(ctx, { holderTaskId: task.id })).length, 0);
      assert.equal((await blackboard.listLeases(ctx, { resourceScope: 'repo:two' })).length, 0);

      // Verify blackboard.changed events carry scope, holder, action, and NEVER paths.
      const events = await h.store.readEvents({ tenantId: 't1', types: [EVENT_BLACKBOARD_CHANGED] });
      assert.ok(events.length >= 4);
      for (const ev of events) {
        const p = ev.payload as BlackboardChangedPayload & { paths?: unknown };
        assert.equal(typeof p.resourceScope, 'string');
        assert.equal(typeof p.holderRunId, 'string');
        assert.equal(typeof p.leaseId, 'string');
        assert.ok(['acquired', 'renewed', 'released'].includes(p.action));
        assert.equal('paths' in p, false, 'blackboard.changed event must never include paths');
      }

      // Verify other run can now take repo:two docs/spec.md
      const afterEnd = await blackboard.acquireLease(otherCtx, {
        resourceScope: 'repo:two',
        paths: ['docs/spec.md'],
      });
      assert.equal(afterEnd.ok, true);
    } finally {
      await h.stop();
    }
  });

  it('enforces max paths per lease (64), TTL bounds, and max live leases per scope (256)', async () => {
    const h = await bootKitInIsolation(blackboardKit, {
      level: 'review',
      kitConfig: { maxLeaseTtlMs: 60_000, defaultLeaseTtlMs: 30_000 },
      driverDefinitions: drivers(),
      extraKits: [tasksKit, budgetKit, toolGatewayKit, allowCompleteKit],
    });
    try {
      const blackboard = h.kernel.requirePort<BlackboardPort>(BLACKBOARD_PORT);
      const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'worker-1', runId: 'run-limit' });

      // > 64 paths rejected
      const tooManyPaths = Array.from({ length: 65 }, (_, i) => `p/${i}`);
      await assert.rejects(
        blackboard.acquireLease(ctx, { resourceScope: 'repo:lim', paths: tooManyPaths }),
        (err: unknown) => (err as { code?: string }).code === CODE_INVALID_LEASE_PATH
      );

      // TTL below 1000ms or above maxLeaseTtlMs rejected
      await assert.rejects(
        blackboard.acquireLease(ctx, { resourceScope: 'repo:lim', paths: ['a'], ttlMs: 999 })
      );
      await assert.rejects(
        blackboard.acquireLease(ctx, { resourceScope: 'repo:lim', paths: ['a'], ttlMs: 60_001 })
      );

      // Fill 256 disjoint leases on one scope; 257th fails
      for (let i = 0; i < 256; i++) {
        const res = await blackboard.acquireLease(ctx, {
          resourceScope: 'repo:full',
          paths: [`file-${i}.ts`],
          holderRunId: `run-${i}`,
          ttlMs: 10_000,
        });
        assert.equal(res.ok, true);
      }
      await assert.rejects(
        blackboard.acquireLease(ctx, {
          resourceScope: 'repo:full',
          paths: ['file-256.ts'],
          holderRunId: 'run-256',
          ttlMs: 10_000,
        }),
        /maximum of 256/
      );
    } finally {
      await h.stop();
    }
  });

  it('lets a caller without a run id renew or release a lease only when the lease records its task', async () => {
    const h = await bootKitInIsolation(blackboardKit, {
      level: 'review',
      driverDefinitions: drivers(),
      extraKits: [tasksKit, budgetKit, toolGatewayKit, allowCompleteKit],
    });
    try {
      const blackboard = h.kernel.requirePort<BlackboardPort>(BLACKBOARD_PORT);
      const runA = h.kernel.createContext({ tenantId: 't1', actorId: 'worker-a', runId: 'run-a', taskId: 'task-a' });
      const hostForA = h.kernel.createContext({ tenantId: 't1', actorId: 'host', taskId: 'task-a' });
      const hostForB = h.kernel.createContext({ tenantId: 't1', actorId: 'host', taskId: 'task-b' });

      const acq = await blackboard.acquireLease(runA, { resourceScope: 'repo:task', paths: ['src'], ttlMs: 10_000 });
      assert.equal(acq.ok, true);
      assert.equal(acq.ok && acq.lease.holderTaskId, 'task-a');
      const leaseId = acq.ok ? acq.lease.id : '';

      // Another task's caller touches nothing.
      assert.equal(await blackboard.renewLease(hostForB, leaseId, 20_000), undefined);
      assert.equal(await blackboard.releaseLease(hostForB, leaseId), false);
      // A lease taken for a run with no known task records none, so no task-only caller holds it.
      const orphan = await blackboard.acquireLease(hostForB, { resourceScope: 'repo:task', paths: ['docs'], holderRunId: 'run-x' });
      assert.equal(orphan.ok && orphan.lease.holderTaskId, undefined);
      const orphanId = orphan.ok ? orphan.lease.id : '';
      assert.equal(await blackboard.releaseLease(hostForA, orphanId), false);
      assert.equal(await blackboard.releaseLease(hostForB, orphanId), false);

      // The holding task's caller may renew and release.
      h.clock.advance(1_000);
      const renewed = await blackboard.renewLease(hostForA, leaseId, 20_000);
      assert.equal(renewed?.expiresAtMs, h.clock.nowMs() + 20_000);
      assert.equal(await blackboard.releaseLease(hostForA, leaseId), true);
      assert.deepEqual((await blackboard.listLeases(runA, { resourceScope: 'repo:task' })).map((l) => l.id), [orphanId]);
    } finally {
      await h.stop();
    }
  });

  it('hands out fencing tokens in increasing order per scope; renewing or extending keeps a lease its token', async () => {
    const h = await bootKitInIsolation(blackboardKit, {
      level: 'review',
      driverDefinitions: drivers(),
      extraKits: [tasksKit, budgetKit, toolGatewayKit, allowCompleteKit],
    });
    try {
      const blackboard = h.kernel.requirePort<BlackboardPort>(BLACKBOARD_PORT);
      const runA = h.kernel.createContext({ tenantId: 't1', actorId: 'a', runId: 'run-a' });
      const runB = h.kernel.createContext({ tenantId: 't1', actorId: 'b', runId: 'run-b' });
      const lease = async (ctx: RuntimeContext, paths: string[], scope = 'repo:fence') => {
        const acq = await blackboard.acquireLease(ctx, { resourceScope: scope, paths, ttlMs: 10_000 });
        assert.ok(acq.ok);
        return acq.lease;
      };
      const a1 = await lease(runA, ['src/a.ts']);
      const b1 = await lease(runB, ['src/b.ts']);
      assert.deepEqual([a1.fencingToken, b1.fencingToken], [1, 2]);
      // Extending A's lease to more paths, and renewing it, keep its token.
      assert.equal((await lease(runA, ['src/a.ts', 'src/a2.ts'])).fencingToken, 1);
      assert.equal((await blackboard.renewLease(runA, a1.id, 20_000))?.fencingToken, 1);
      // Released and taken again, the path gets a newer token; nothing resets the counter.
      assert.equal(await blackboard.releaseLease(runA, a1.id), true);
      assert.equal((await lease(runB, ['src/a.ts'])).fencingToken, 3);
      // Another scope counts on its own.
      assert.equal((await lease(runA, ['x'], 'repo:other')).fencingToken, 1);
      assert.deepEqual(
        (await blackboard.listLeases(runA, { resourceScope: 'repo:fence' })).map((l) => l.fencingToken).sort(),
        [2, 3]
      );
    } finally {
      await h.stop();
    }
  });

  it('an agent cannot invalidate a system contract; invalidation and notes retry concurrent writes', async () => {
    const h = await bootKitInIsolation(blackboardKit, {
      level: 'review',
      driverDefinitions: drivers(),
      extraKits: [tasksKit, budgetKit, toolGatewayKit, allowCompleteKit],
    });
    try {
      const blackboard = h.kernel.requirePort<BlackboardPort>(BLACKBOARD_PORT);
      const sysCtx = h.kernel.createContext({ tenantId: 't1', actorId: 'planner' });
      const agentCtx = h.kernel.createContext({ tenantId: 't1', actorId: 'worker', runId: 'run-agent' });
      const publish = (contractKey: string, authorKind: 'system' | 'agent') =>
        blackboard.publishContract(authorKind === 'system' ? sysCtx : agentCtx, {
          resourceScope: 'scope:c',
          contractKey,
          boundPaths: [`src/${contractKey}.ts`],
          summary: `${contractKey} contract`,
          schemaOrSignature: { v: 1 },
          freeze: true,
          authorKind,
        });
      await publish('sys', 'system');
      await assert.rejects(
        blackboard.invalidateContract(agentCtx, 'scope:c', 'sys', 'agent wants it gone'),
        (err: unknown) => (err as { code?: unknown }).code === CODE_CONTRACT_FROZEN
      );
      assert.equal((await blackboard.invalidateContract(sysCtx, 'scope:c', 'sys', 'replaced'))?.status, 'invalidated');

      // Two invalidations of one agent contract at once: both land (one retries), one version each.
      await publish('agent', 'agent');
      const both = await Promise.all([
        blackboard.invalidateContract(agentCtx, 'scope:c', 'agent', 'first'),
        blackboard.invalidateContract(agentCtx, 'scope:c', 'agent', 'second'),
      ]);
      assert.deepEqual(both.map((c) => c?.version).sort(), [2, 3]);

      // Two writers of one note at once: neither fails, the last write wins.
      const notes = await Promise.all(
        ['n1', 'n2', 'n3'].map((v) =>
          blackboard.putNote(agentCtx, { resourceScope: 'scope:c', key: 'shared', kind: 'discovery', data: { v } })
        )
      );
      assert.equal(notes.length, 3);
      const [stored] = await blackboard.listNotes(agentCtx, { resourceScope: 'scope:c' });
      assert.ok(['n1', 'n2', 'n3'].includes(stored?.data.v as string));
    } finally {
      await h.stop();
    }
  });

  it('handles 20 concurrent acquireLease calls on the same resourceScope with disjoint paths without CAS_CONFLICT', async () => {
    const h = await bootKitInIsolation(blackboardKit, {
      level: 'review',
      driverDefinitions: drivers(),
      extraKits: [tasksKit, budgetKit, toolGatewayKit, allowCompleteKit],
    });
    try {
      const blackboard = h.kernel.requirePort<BlackboardPort>(BLACKBOARD_PORT);
      const results = await Promise.all(
        Array.from({ length: 20 }, (_, i) => {
          const ctx = h.kernel.createContext({
            tenantId: 't1',
            actorId: `worker-${i}`,
            runId: `run-concurrent-${i}`,
          });
          return blackboard.acquireLease(ctx, {
            resourceScope: 'scope:burst',
            paths: [`part-${i}/doc.txt`],
            ttlMs: 30_000,
          });
        })
      );
      assert.equal(results.length, 20);
      for (const res of results) {
        assert.equal(res.ok, true);
      }
      const listCtx = h.kernel.createContext({ tenantId: 't1', actorId: 'observer' });
      const active = await blackboard.listLeases(listCtx, { resourceScope: 'scope:burst' });
      assert.equal(active.length, 20);
    } finally {
      await h.stop();
    }
  });

  it('prevents agent tool calls from bypassing frozen contracts or overwriting system-frozen contracts', async () => {
    const h = await bootKitInIsolation(blackboardKit, {
      level: 'draft',
      driverDefinitions: drivers(),
      extraKits: [tasksKit, budgetKit, toolGatewayKit, allowCompleteKit],
    });
    try {
      const blackboard = h.kernel.requirePort<BlackboardPort>(BLACKBOARD_PORT);
      const tools = h.kernel.requirePort<ToolsPort>(TOOLS_PORT);
      const sysCtx = h.kernel.createContext({ tenantId: 't1', actorId: 'planner' });
      const agentCtx = h.kernel.createContext({ tenantId: 't1', actorId: 'worker-1', runId: 'run-agent-1' });

      await blackboard.publishContract(sysCtx, {
        resourceScope: 'scope:sec',
        contractKey: 'api-v1',
        boundPaths: ['src/api/orders.js'],
        summary: 'System frozen API contract',
        schemaOrSignature: { version: 1 },
        freeze: true,
        authorKind: 'system',
      });

      // 1. Agent tool call cannot pass allowFrozenContract to bypass CODE_CONTRACT_FROZEN
      const bypassAttempt = await tools.invoke(agentCtx, {
        toolName: 'blackboard.acquire',
        args: {
          resourceScope: 'scope:sec',
          paths: ['src/api/orders.js'],
          mode: 'exclusive',
          allowFrozenContract: true,
        },
      });
      assert.notEqual(bypassAttempt.status, 'ok', 'blackboard.acquire tool schema must reject allowFrozenContract');

      const normalAcquire = await tools.invoke(agentCtx, {
        toolName: 'blackboard.acquire',
        args: {
          resourceScope: 'scope:sec',
          paths: ['src/api/orders.js'],
          mode: 'exclusive',
        },
      });
      assert.equal(normalAcquire.status, 'ok');
      assert.equal((normalAcquire.data as { ok: boolean; code?: string }).ok, false);
      assert.equal((normalAcquire.data as { code?: string }).code, 'CONTRACT_FROZEN');

      // 2. Agent tool call cannot revise/unfreeze a system-frozen contract even with allowRevision: true
      const reviseAttempt = await tools.invoke(agentCtx, {
        toolName: 'blackboard.contract_publish',
        args: {
          resourceScope: 'scope:sec',
          contractKey: 'api-v1',
          boundPaths: ['src/api/orders.js'],
          summary: 'Agent attempting overwrite',
          schemaOrSignature: { version: 2 },
          freeze: false,
          allowRevision: true,
        },
      });
      assert.equal(reviseAttempt.status, 'error');
      const contracts = await blackboard.listContracts(sysCtx, { resourceScope: 'scope:sec' });
      assert.equal(contracts.length, 1);
      assert.equal(contracts[0]!.version, 1);
      assert.equal(contracts[0]!.authorKind, 'system');
    } finally {
      await h.stop();
    }
  });

  it('records the contract tool author the workspace sets (contractToolAuthor) and the caller taint on each version', async () => {
    const publish = (contractKey: string, tainted: boolean, extra: Record<string, unknown> = {}, modelFree = false) => ({
      ...(modelFree ? { modelFree: true } : {}),
      toolName: 'blackboard.contract_publish',
      args: {
        resourceScope: 'scope:auth',
        contractKey,
        boundPaths: [`src/${contractKey}.ts`],
        summary: `${contractKey} interface`,
        schemaOrSignature: { key: contractKey },
        freeze: true,
        ...extra,
      },
      tainted,
    });

    // Default: whoever calls the tool publishes an agent contract, which any run may revise.
    const agentWs = await bootKitInIsolation(blackboardKit, {
      level: 'draft',
      driverDefinitions: drivers(),
      extraKits: [tasksKit, budgetKit, toolGatewayKit, allowCompleteKit],
    });
    try {
      const blackboard = agentWs.kernel.requirePort<BlackboardPort>(BLACKBOARD_PORT);
      const tools = agentWs.kernel.requirePort<ToolsPort>(TOOLS_PORT);
      const runCtx = agentWs.kernel.createContext({ tenantId: 't1', actorId: 'worker-1', runId: 'run-1' });
      assert.equal((await tools.invoke(runCtx, publish('plain', false))).status, 'ok');
      const [plain] = await blackboard.listContracts(runCtx, { contractKey: 'plain' });
      assert.equal(plain!.authorKind, 'agent');
      assert.equal(plain!.tainted, undefined);
      const otherRun = agentWs.kernel.createContext({ tenantId: 't1', actorId: 'worker-2', runId: 'run-2' });
      assert.equal((await tools.invoke(otherRun, publish('plain', false, { allowRevision: true }))).status, 'ok');
      assert.equal((await blackboard.listContracts(runCtx, { contractKey: 'plain' }))[0]!.version, 2);
    } finally {
      await agentWs.stop();
    }

    // With contractToolAuthor "system", a procedure step's call (modelFree) records the system as
    // author: no agent can revise the contract, and a version published from tainted context stays
    // tainted. A call a model may have chosen (a harness agent's, a CLI run tool's) still records
    // an agent contract.
    const procedureWs = await bootKitInIsolation(blackboardKit, {
      level: 'draft',
      driverDefinitions: drivers(),
      extraKits: [tasksKit, budgetKit, toolGatewayKit, allowCompleteKit],
      kitConfig: { contractToolAuthor: 'system' },
    });
    try {
      const blackboard = procedureWs.kernel.requirePort<BlackboardPort>(BLACKBOARD_PORT);
      const tools = procedureWs.kernel.requirePort<ToolsPort>(TOOLS_PORT);
      const runCtx = procedureWs.kernel.createContext({ tenantId: 't1', actorId: 'plan-check', runId: 'run-proc' });
      assert.equal((await tools.invoke(runCtx, publish('clean', false, {}, true))).status, 'ok');
      assert.equal((await tools.invoke(runCtx, publish('from-plan', true, {}, true))).status, 'ok');
      assert.equal((await tools.invoke(runCtx, publish('by-model', true))).status, 'ok');
      const byKey = new Map((await blackboard.listContracts(runCtx, { resourceScope: 'scope:auth' })).map((c) => [c.contractKey, c]));
      assert.equal(byKey.get('clean')!.authorKind, 'system');
      assert.equal(byKey.get('clean')!.tainted, undefined);
      assert.equal(byKey.get('from-plan')!.authorKind, 'system');
      assert.equal(byKey.get('from-plan')!.tainted, true);
      assert.equal(byKey.get('by-model')!.authorKind, 'agent');
      const builder = procedureWs.kernel.createContext({ tenantId: 't1', actorId: 'builder', runId: 'run-builder' });
      assert.equal((await tools.invoke(builder, publish('by-model', true, { allowRevision: true }))).status, 'ok');
      await assert.rejects(
        () =>
          blackboard.publishContract(runCtx, {
            resourceScope: 'scope:auth',
            contractKey: 'clean',
            boundPaths: ['src/clean.ts'],
            summary: 'an agent revision',
            schemaOrSignature: {},
            allowRevision: true,
            authorKind: 'agent',
          }),
        (err: unknown) => (err as { code?: string }).code === CODE_CONTRACT_FROZEN
      );
    } finally {
      await procedureWs.stop();
    }
  });

  it('a freeze never leaves another run holding a write lease on the frozen paths', async () => {
    const h = await bootKitInIsolation(blackboardKit, {
      level: 'review',
      driverDefinitions: drivers(),
      extraKits: [tasksKit, budgetKit, toolGatewayKit, allowCompleteKit],
    });
    try {
      const blackboard = h.kernel.requirePort<BlackboardPort>(BLACKBOARD_PORT);
      const ctxA = h.kernel.createContext({ tenantId: 't1', actorId: 'worker-a', runId: 'run-a', taskId: 'task-a' });
      const ctxB = h.kernel.createContext({ tenantId: 't1', actorId: 'worker-b', runId: 'run-b', taskId: 'task-b' });
      const contract = (boundPaths: string[], contractKey = 'pricing-api') => ({
        resourceScope: 'scope:freeze',
        contractKey,
        boundPaths,
        summary: 'price(sku) => { amount, currency }',
        schemaOrSignature: { price: '(sku) => {amount,currency}' },
        freeze: true,
      });

      // 1. B is writing src/pricing.ts: A cannot freeze it under B's feet.
      const held = await blackboard.acquireLease(ctxB, { resourceScope: 'scope:freeze', paths: ['src/pricing.ts'] });
      assert.equal(held.ok, true);
      await assert.rejects(
        () => blackboard.publishContract(ctxA, contract(['src/pricing.ts'])),
        (err: unknown) => (err as { code?: string }).code === CODE_RESOURCE_LOCK_CONFLICT
      );
      assert.equal((await blackboard.listContracts(ctxA, { resourceScope: 'scope:freeze' })).length, 0);
      // A shared-read lease does not stand in the way of a freeze.
      const read = await blackboard.acquireLease(ctxB, {
        resourceScope: 'scope:freeze',
        paths: ['src/catalog.ts'],
        mode: 'shared-read',
      });
      assert.equal(read.ok, true);
      await blackboard.publishContract(ctxA, contract(['src/catalog.ts'], 'catalog-api'));

      // 2. Once B lets go, the freeze goes through and B cannot take the paths back.
      if (held.ok) assert.equal(await blackboard.releaseLease(ctxB, held.lease.id), true);
      await blackboard.publishContract(ctxA, contract(['src/pricing.ts']));
      const again = await blackboard.acquireLease(ctxB, { resourceScope: 'scope:freeze', paths: ['src/pricing.ts'] });
      assert.equal(again.ok, false);
      if (!again.ok) assert.equal(again.code, CODE_CONTRACT_FROZEN);

      // 3. The publisher may freeze paths it is writing itself.
      const own = await blackboard.acquireLease(ctxA, { resourceScope: 'scope:freeze', paths: ['src/tax.ts'] });
      assert.equal(own.ok, true);
      await blackboard.publishContract(ctxA, contract(['src/tax.ts'], 'tax-api'));

      // 4. A write lease racing a freeze: exactly one of the two wins.
      for (let i = 0; i < 10; i++) {
        const path = `src/race-${i}.ts`;
        const [acq, pub] = await Promise.allSettled([
          blackboard.acquireLease(ctxB, { resourceScope: 'scope:freeze', paths: [path] }),
          blackboard.publishContract(ctxA, contract([path], `race-${i}`)),
        ]);
        const leaseWon = acq.status === 'fulfilled' && acq.value.ok;
        const freezeWon = pub.status === 'fulfilled';
        assert.equal(leaseWon !== freezeWon, true, `race ${i}: lease ${leaseWon}, freeze ${freezeWon}`);
      }
    } finally {
      await h.stop();
    }
  });

  it('asks only the youngest run of a wait-for cycle to yield, and tells the agent which cycle it is in', async () => {
    const h = await bootKitInIsolation(blackboardKit, {
      level: 'review',
      driverDefinitions: drivers(),
      extraKits: [tasksKit, budgetKit, toolGatewayKit, allowCompleteKit],
    });
    try {
      const blackboard = h.kernel.requirePort<BlackboardPort>(BLACKBOARD_PORT);
      const tools = h.kernel.requirePort<ToolsPort>(TOOLS_PORT);
      const older = h.kernel.createContext({ tenantId: 't1', actorId: 'w-old', runId: 'run-old', taskId: 'task-old' });
      const younger = h.kernel.createContext({ tenantId: 't1', actorId: 'w-young', runId: 'run-young', taskId: 'task-young' });
      const scope = 'scope:deadlock';

      assert.equal((await blackboard.acquireLease(older, { resourceScope: scope, paths: ['src/alpha.ts'] })).ok, true);
      h.clock.advance(50);
      const youngLease = await blackboard.acquireLease(younger, { resourceScope: scope, paths: ['src/beta.ts'] });
      assert.equal(youngLease.ok, true);

      // older waits for younger: a plain conflict, no cycle yet.
      const oldWaits = await blackboard.acquireLease(older, { resourceScope: scope, paths: ['src/beta.ts'] });
      assert.equal(oldWaits.ok, false);
      if (!oldWaits.ok) assert.equal(oldWaits.code, CODE_RESOURCE_LOCK_CONFLICT);

      // younger now waits for older: the cycle closes and younger (the youngest member) must yield.
      const viaTool = await tools.invoke(younger, {
        toolName: BLACKBOARD_ACQUIRE_TOOL,
        args: { resourceScope: scope, paths: ['src/alpha.ts'] },
      });
      assert.equal(viaTool.status, 'ok');
      const data = viaTool.data as { ok: boolean; code?: string; deadlockCycleRunIds?: string[]; reason?: string };
      assert.equal(data.ok, false);
      assert.equal(data.code, CODE_DEADLOCK_YIELD);
      assert.deepEqual([...new Set(data.deadlockCycleRunIds)].sort(), ['run-old', 'run-young']);
      assert.match(data.reason ?? '', /release/i, 'the agent is told to release its leases');

      // The older member is never the one asked to yield.
      const oldAgain = await blackboard.acquireLease(older, { resourceScope: scope, paths: ['src/beta.ts'] });
      assert.equal(oldAgain.ok, false);
      if (!oldAgain.ok) assert.equal(oldAgain.code, CODE_RESOURCE_LOCK_CONFLICT);

      // younger yields; older gets beta at once (no TTL wait) and stops waiting.
      if (youngLease.ok) assert.equal(await blackboard.releaseLease(younger, youngLease.lease.id), true);
      assert.equal((await blackboard.acquireLease(older, { resourceScope: scope, paths: ['src/beta.ts'] })).ok, true);
      // older's wait edge is gone, so younger asking again is an ordinary conflict, not a cycle.
      const youngAgain = await blackboard.acquireLease(younger, { resourceScope: scope, paths: ['src/beta.ts'] });
      assert.equal(youngAgain.ok, false);
      if (!youngAgain.ok) assert.equal(youngAgain.code, CODE_RESOURCE_LOCK_CONFLICT);
    } finally {
      await h.stop();
    }
  });

  it('finds a wait-for cycle in a tenant crowded with other runs’ leases and stale wait edges', async () => {
    const h = await bootKitInIsolation(blackboardKit, {
      level: 'review',
      driverDefinitions: drivers(),
      extraKits: [tasksKit, budgetKit, toolGatewayKit, allowCompleteKit],
    });
    try {
      const blackboard = h.kernel.requirePort<BlackboardPort>(BLACKBOARD_PORT);
      const older = h.kernel.createContext({ tenantId: 't1', actorId: 'w-old', runId: 'run-old', taskId: 'task-old' });
      const younger = h.kernel.createContext({ tenantId: 't1', actorId: 'w-young', runId: 'run-young', taskId: 'task-young' });
      const scope = 'scope:busy';
      const now = older.nowMs();

      // 600 live leases of other runs and 600 expired wait edges of runs long gone, all sorting
      // before the rows of the two runs below.
      for (let start = 0; start < 600; start += 100) {
        const writes = [];
        for (let i = start; i < start + 100; i++) {
          const n = String(i).padStart(4, '0');
          writes.push({
            kind: 'put' as const,
            collection: 'blackboard_leases',
            id: `aaa-lease-${n}`,
            data: {
              id: `aaa-lease-${n}`,
              tenantId: 't1',
              resourceScope: 'scope:elsewhere',
              holderRunId: `run-busy-${n}`,
              paths: [`busy/${n}.ts`],
              acquiredAtMs: now,
              expiresAtMs: now + 600_000,
              fencingToken: i + 1,
            },
          });
          writes.push({
            kind: 'put' as const,
            collection: 'blackboard_wait_edges',
            id: `aaa-wait-${n}`,
            data: {
              id: `aaa-wait-${n}`,
              tenantId: 't1',
              waiterRunId: `run-gone-${n}`,
              holderRunIds: [`run-busy-${n}`],
              resourceScope: 'scope:elsewhere',
              waiterAgeMs: now,
              expiresAtMs: now - 1,
            },
          });
        }
        await h.store.commit({ tenantId: 't1', writes });
      }

      // older takes alpha first; younger takes beta later and then waits for alpha.
      assert.equal((await blackboard.acquireLease(older, { resourceScope: scope, paths: ['src/alpha.ts'] })).ok, true);
      h.clock.advance(50);
      assert.equal((await blackboard.acquireLease(younger, { resourceScope: scope, paths: ['src/beta.ts'] })).ok, true);
      h.clock.advance(50);
      const youngWaits = await blackboard.acquireLease(younger, { resourceScope: scope, paths: ['src/alpha.ts'] });
      assert.equal(youngWaits.ok, false);
      if (!youngWaits.ok) assert.equal(youngWaits.code, CODE_RESOURCE_LOCK_CONFLICT);

      // older closes the cycle; it is the older run, so it is not the one to yield.
      h.clock.advance(50);
      const oldWaits = await blackboard.acquireLease(older, { resourceScope: scope, paths: ['src/beta.ts'] });
      assert.equal(oldWaits.ok, false);
      if (!oldWaits.ok) assert.equal(oldWaits.code, CODE_RESOURCE_LOCK_CONFLICT);

      // younger asks again and is told to yield.
      const youngAgain = await blackboard.acquireLease(younger, { resourceScope: scope, paths: ['src/alpha.ts'] });
      assert.equal(youngAgain.ok, false);
      if (!youngAgain.ok) {
        assert.equal(youngAgain.code, CODE_DEADLOCK_YIELD);
        assert.deepEqual([...new Set(youngAgain.deadlockCycleRunIds)].sort(), ['run-old', 'run-young']);
      }
    } finally {
      await h.stop();
    }
  });

  it('drops the wait edges of a run whose task ended while it waited', async () => {
    const h = await createBaseplateHarness({
      level: 'review',
      levelRules: [],
      kits: [blackboardKit, tasksKit, budgetKit, toolGatewayKit, allowCompleteKit],
      driverDefinitions: drivers(),
    });
    try {
      const blackboard = h.kernel.requirePort<BlackboardPort>(BLACKBOARD_PORT);
      const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);
      const holder = h.kernel.createContext({ tenantId: 't1', actorId: 'holder', runId: 'run-holder' });
      assert.equal((await blackboard.acquireLease(holder, { resourceScope: 'scope:end', paths: ['src/x.ts'] })).ok, true);

      let waiterRunId = '';
      tasks.registerExecutor(async (ctx: RuntimeContext, task: TaskRecord, run: RunRecord): Promise<TaskRecord> => {
        waiterRunId = run.id;
        const res = await blackboard.acquireLease(ctx, { resourceScope: 'scope:end', paths: ['src/x.ts'] });
        assert.equal(res.ok, false);
        return tasks.transitionTask(ctx, task.id, 'failed', { haltCode: 'GAVE_UP', haltReason: 'Path stayed locked.' });
      });
      const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'lead-1' });
      const task = await tasks.createTask(ctx, { prompt: 'Edit src/x.ts' });
      assert.equal((await tasks.runTask(ctx, task.id)).status, 'failed');
      assert.equal(
        (await h.store.query('t1', 'blackboard_wait_edges', { index: 'by_waiter', values: [waiterRunId] })).length,
        1
      );
      await h.kernel.drainEvents('t1');
      assert.deepEqual(await h.store.query('t1', 'blackboard_wait_edges', { index: 'by_waiter', values: [waiterRunId] }), []);
    } finally {
      await h.stop();
    }
  });

  it('blackboard-live-sync feeds frozen contracts and other runs’ notes on the scopes the run leases', async () => {
    const h = await bootKitInIsolation(blackboardKit, {
      level: 'review',
      driverDefinitions: drivers(),
      extraKits: [tasksKit, budgetKit, toolGatewayKit, allowCompleteKit],
    });
    try {
      const blackboard = h.kernel.requirePort<BlackboardPort>(BLACKBOARD_PORT);
      const ctxA = h.kernel.createContext({ tenantId: 't1', actorId: 'worker-a', runId: 'run-a', taskId: 'task-a' });
      const ctxB = h.kernel.createContext({ tenantId: 't1', actorId: 'worker-b', runId: 'run-b', taskId: 'task-b' });
      const sysCtx = h.kernel.createContext({ tenantId: 't1', actorId: 'planner' });
      const contract = (resourceScope: string, contractKey: string, freeze: boolean) => ({
        resourceScope,
        contractKey,
        boundPaths: [`src/${contractKey}.ts`],
        summary: `${contractKey} interface`,
        schemaOrSignature: { key: contractKey },
        freeze,
      });

      assert.equal((await blackboard.acquireLease(ctxA, { resourceScope: 'scope:sync', paths: ['src/a.ts'] })).ok, true);
      await blackboard.publishContract(ctxB, contract('scope:sync', 'peer-frozen', true));
      await blackboard.publishContract(ctxB, contract('scope:sync', 'peer-draft', false));
      await blackboard.publishContract(sysCtx, { ...contract('scope:sync', 'system-frozen', true), authorKind: 'system' });
      await blackboard.publishContract(ctxB, contract('scope:sync', 'peer-dropped', true));
      await blackboard.invalidateContract(ctxB, 'scope:sync', 'peer-dropped', 'superseded');
      await blackboard.putNote(ctxB, { resourceScope: 'scope:sync', key: 'peer-note', kind: 'discovery', data: { rps: 50 } });
      await blackboard.putNote(ctxB, {
        resourceScope: 'scope:sync',
        key: 'peer-stale',
        kind: 'discovery',
        data: { old: true },
        ttlMs: 1_000,
      });
      await blackboard.putNote(ctxA, { resourceScope: 'scope:sync', key: 'own-note', kind: 'discovery', data: { mine: true } });
      // A scope run A holds no lease on stays out of its context.
      await blackboard.publishContract(ctxB, contract('scope:elsewhere', 'elsewhere-frozen', true));
      await blackboard.putNote(ctxB, { resourceScope: 'scope:elsewhere', key: 'elsewhere-note', kind: 'discovery', data: {} });
      h.clock.advance(2_000);

      const items = (await h.kernel.runContextPipeline(POINT_CONTEXT_BUILD, ctxA, { taskId: 'task-a' })).filter(
        (i) => i.kind === BLACKBOARD_LIVE_SYNC_CONTEXT_KIND
      );
      const byKey = new Map(
        items.map((i) => {
          const c = i.content as { syncKind: string; contractKey?: string; key?: string };
          return [`${c.syncKind}:${c.contractKey ?? c.key}`, i];
        })
      );
      assert.deepEqual([...byKey.keys()].sort(), [
        'frozen_contract:peer-frozen',
        'frozen_contract:system-frozen',
        'peer_note:peer-note',
      ]);
      assert.equal(byKey.get('frozen_contract:peer-frozen')!.tainted, true, 'an agent-written contract is untrusted');
      assert.equal(byKey.get('frozen_contract:system-frozen')!.tainted, false);
      assert.equal(byKey.get('peer_note:peer-note')!.tainted, true);

      // Between harness steps (`context.delta`) the same items come back, less those the run has seen.
      const seenNoteId = byKey.get('peer_note:peer-note')!.id;
      const deltaItems = (
        await h.kernel.runContextPipeline(POINT_CONTEXT_DELTA, ctxA, { taskId: 'task-a', step: 1, seenDeltaIds: [seenNoteId] })
      ).filter((i) => i.kind === BLACKBOARD_LIVE_SYNC_CONTEXT_KIND);
      assert.deepEqual(deltaItems.map((i) => i.id).sort(), [
        byKey.get('frozen_contract:peer-frozen')!.id,
        byKey.get('frozen_contract:system-frozen')!.id,
      ].sort());

      // A run that leases nothing gets nothing.
      const idle = h.kernel.createContext({ tenantId: 't1', actorId: 'worker-c', runId: 'run-c', taskId: 'task-c' });
      const idleItems = await h.kernel.runContextPipeline(POINT_CONTEXT_BUILD, idle, { taskId: 'task-c' });
      assert.equal(idleItems.filter((i) => i.kind === BLACKBOARD_LIVE_SYNC_CONTEXT_KIND).length, 0);
    } finally {
      await h.stop();
    }
  });

  it('publishes blackboard.contract_changed for publish, revision and invalidation, and nothing for a refused revision', async () => {
    const h = await bootKitInIsolation(blackboardKit, {
      level: 'review',
      driverDefinitions: drivers(),
      extraKits: [tasksKit, budgetKit, toolGatewayKit, allowCompleteKit],
    });
    try {
      const blackboard = h.kernel.requirePort<BlackboardPort>(BLACKBOARD_PORT);
      const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'worker-a', runId: 'run-a', taskId: 'task-a' });
      const input = {
        resourceScope: 'scope:events',
        contractKey: 'orders-api',
        boundPaths: ['src/orders.ts'],
        summary: 'createOrder(cart) => Order',
        schemaOrSignature: { createOrder: '(cart) => Order' },
        freeze: true,
      };
      const v1 = await blackboard.publishContract(ctx, input);
      await assert.rejects(
        () => blackboard.publishContract(ctx, { ...input, summary: 'not allowed' }),
        (err: unknown) => (err as { code?: string }).code === CODE_CONTRACT_FROZEN
      );
      const v2 = await blackboard.publishContract(ctx, { ...input, summary: 'createOrder(cart, opts) => Order', allowRevision: true });
      await blackboard.invalidateContract(ctx, 'scope:events', 'orders-api', 'replaced by orders-api-v2');

      const events = await h.store.readEvents({ tenantId: 't1', types: [EVENT_BLACKBOARD_CONTRACT_CHANGED] });
      const payloads = events.map((e) => e.payload as unknown as BlackboardContractChangedPayload);
      assert.deepEqual(
        payloads.map((p) => [p.action, p.version]),
        [
          ['published', 1],
          ['revised', 2],
          ['invalidated', 3],
        ]
      );
      assert.ok(payloads.every((p) => p.resourceScope === 'scope:events' && p.contractKey === 'orders-api'));
      assert.equal(payloads[0]!.sha256, v1.sha256);
      assert.equal(payloads[1]!.sha256, v2.sha256);
      assert.notEqual(v1.sha256, v2.sha256);
      // The event names the contract and its digest, never its content.
      assert.ok(events.every((e) => !JSON.stringify(e.payload).includes('createOrder')));
    } finally {
      await h.stop();
    }
  });

  it('handles 50 concurrent workers acquiring non-overlapping leases on the same scope without CAS_CONFLICT', async () => {
    const h = await bootKitInIsolation(blackboardKit, {
      level: 'review',
      driverDefinitions: drivers(),
      extraKits: [tasksKit, budgetKit, toolGatewayKit, allowCompleteKit],
    });
    try {
      const blackboard = h.kernel.requirePort<BlackboardPort>(BLACKBOARD_PORT);
      const results = await Promise.all(
        Array.from({ length: 50 }, async (_, i) => {
          const wctx = h.kernel.createContext({ tenantId: 't1', runId: `run-bb-${i}`, taskId: `task-bb-${i}` });
          return blackboard.acquireLease(wctx, {
            resourceScope: 'hot-repo',
            paths: [`src/file-${i}.ts`],
            holderRunId: `run-bb-${i}`,
          });
        })
      );
      assert.equal(results.length, 50);
      assert.ok(results.every((r) => r.ok === true));
    } finally {
      await h.stop();
    }
  });
});
