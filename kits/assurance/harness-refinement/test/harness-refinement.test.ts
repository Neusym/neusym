import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildHarnessRefinementContractCases,
  HARNESS_REFINEMENT_PORT,
  type HarnessRefinementPort,
} from '@neusym/contract-harness-refinement';
import { DIAGNOSTICS_PORT } from '@neusym/contract-diagnostics';
import { EXECUTOR_POINTS, EXECUTOR_PORT, POINT_HARNESS_STEP } from '@neusym/contract-executor';
import { JOBS_PORT, type DeferJobInput, type JobRunner, type JobsPort, type JobToken } from '@neusym/contract-jobs';
import { TASKS_PORT } from '@neusym/contract-tasks';
import inprocBusDriver from '@neusym/driver-bus-inproc';
import memoryStoreDriver from '@neusym/driver-store-memory';
import {
  EMPTY_CONFIG_SCHEMA,
  type DriverDefinition,
  type KitDefinition,
  type RuntimeContext,
} from '@neusym/sdk';
import { bootKitInIsolation } from '@neusym/testkit';
import harnessRefinementKit from '../src/index.js';

function stubJobs() {
  const runners = new Map<string, JobRunner<unknown>>();
  const queued = new Map<
    string,
    { kind: string; key: string; ctx: RuntimeContext; payload: unknown; attempt: number }
  >();
  const port: JobsPort = {
    registerRunner<T>(kind: string, runner: JobRunner<T>): JobToken<T> {
      runners.set(kind, runner as JobRunner<unknown>);
      return { kind };
    },
    async defer<T>(ctx: RuntimeContext, token: JobToken<T>, input: DeferJobInput<T>) {
      const id = `${token.kind} ${input.key}`;
      const open = queued.has(id);
      if (!open) {
        queued.set(id, {
          kind: token.kind,
          key: input.key,
          ctx,
          payload: structuredClone(input.payload),
          attempt: 0,
        });
      }
      return { jobId: id, deduplicated: open };
    },
    release() {},
  };
  return {
    port,
    async runAll(): Promise<void> {
      for (const [id, job] of [...queued.entries()]) {
        queued.delete(id);
        job.attempt++;
        await runners.get(job.kind)!(job.ctx, {
          kind: job.kind,
          key: job.key,
          payload: job.payload,
          jobId: id,
          attempt: job.attempt,
          maxAttempts: 4,
        });
      }
    },
  };
}

function minimalStubPorts(jobsPort: JobsPort): Record<string, object> {
  return {
    [JOBS_PORT]: jobsPort,
    [TASKS_PORT]: {
      async getTask() { return undefined; },
      async getRun() { return undefined; },
      async getLatestRunForTask() { return undefined; },
    },
    [DIAGNOSTICS_PORT]: {
      async getRun() { return undefined; },
      async listRunDefects() { return []; },
      async listDefectDefinitions() { return []; },
    },
    [EXECUTOR_PORT]: {
      async listAgentDefs() { return []; },
      async getAgentDef() { return undefined; },
      async getActiveAgentDef() { return undefined; },
      async exportRunTrajectory() { return undefined; },
    },
  };
}

describe('@neusym/kit-harness-refinement (standalone + harness-refinement@1 contract suite)', () => {
  for (const tc of buildHarnessRefinementContractCases(async () => {
    const jobs = stubJobs();
    const h = await bootKitInIsolation(harnessRefinementKit, {
      driverDefinitions: new Map<string, DriverDefinition>([
        ['store', memoryStoreDriver],
        ['bus', inprocBusDriver],
      ]),
      stubPorts: minimalStubPorts(jobs.port),
    });
    return {
      harnessRefinement: h.kernel.requirePort<HarnessRefinementPort>(HARNESS_REFINEMENT_PORT),
      ctx: h.kernel.createContext({ tenantId: 't1', actorId: 'op-1' }),
      otherTenantCtx: h.kernel.createContext({ tenantId: 't2', actorId: 'op-1' }),
      advanceMs: (ms: number) => h.clock.advance(ms),
      runPendingJobs: () => jobs.runAll(),
      cleanup: () => h.stop(),
    };
  })) {
    it(`contract: ${tc.name}`, () => tc.run());
  }

  it('Z15 rejects any guard-contributing kit that depends on harness-refinement@1 directly or transitively', async () => {
    const jobs = stubJobs();
    const directGuardKit: KitDefinition = {
      manifest: {
        id: 'bad-direct-guard',
        version: '0.1.0',
        needs: { minLevel: 'review' },
        provides: [],
        requires: [HARNESS_REFINEMENT_PORT],
        optional: [],
        owns: [],
        collections: [],
        runs: [],
        contributes: [{ point: POINT_HARNESS_STEP, kind: 'guard', stage: 'bad-step', phase: 'compat' }],
        events: { publishes: [], listens: [] },
        configSchema: EMPTY_CONFIG_SCHEMA,
      },
      contracts: { points: EXECUTOR_POINTS },
      create: () => ({ guards: { 'bad-step': () => ({ decision: 'allow' }) } }),
    };

    await assert.rejects(
      bootKitInIsolation(harnessRefinementKit, {
        driverDefinitions: new Map<string, DriverDefinition>([
          ['store', memoryStoreDriver],
          ['bus', inprocBusDriver],
        ]),
        stubPorts: minimalStubPorts(jobs.port),
        extraKits: [directGuardKit],
      }),
      /Z15/
    );

    const middleKit: KitDefinition = {
      manifest: {
        id: 'middle-proxy',
        version: '0.1.0',
        needs: { minLevel: 'review' },
        provides: ['middle-proxy@1'],
        requires: [HARNESS_REFINEMENT_PORT],
        optional: [],
        owns: [],
        collections: [],
        runs: [],
        contributes: [],
        events: { publishes: [], listens: [] },
        configSchema: EMPTY_CONFIG_SCHEMA,
      },
      create: () => ({ ports: { 'middle-proxy@1': {} } }),
    };
    const transitiveGuardKit: KitDefinition = {
      manifest: {
        id: 'bad-transitive-guard',
        version: '0.1.0',
        needs: { minLevel: 'review' },
        provides: [],
        requires: ['middle-proxy@1'],
        optional: [],
        owns: [],
        collections: [],
        runs: [],
        contributes: [{ point: POINT_HARNESS_STEP, kind: 'guard', stage: 'bad-step-2', phase: 'compat' }],
        events: { publishes: [], listens: [] },
        configSchema: EMPTY_CONFIG_SCHEMA,
      },
      contracts: { points: EXECUTOR_POINTS },
      create: () => ({ guards: { 'bad-step-2': () => ({ decision: 'allow' }) } }),
    };

    await assert.rejects(
      bootKitInIsolation(harnessRefinementKit, {
        driverDefinitions: new Map<string, DriverDefinition>([
          ['store', memoryStoreDriver],
          ['bus', inprocBusDriver],
        ]),
        stubPorts: minimalStubPorts(jobs.port),
        extraKits: [middleKit, transitiveGuardKit],
      }),
      /Z15/
    );
  });

  it('strips hostMembers (rollbackGlobal, purgeSessionOverlays) from kit port facades', async () => {
    const jobs = stubJobs();
    let kitFacade: HarnessRefinementPort | undefined;
    const probeKit: KitDefinition = {
      manifest: {
        id: 'facade-probe',
        version: '0.1.0',
        needs: { minLevel: 'review' },
        provides: [],
        requires: [HARNESS_REFINEMENT_PORT],
        optional: [],
        owns: [],
        collections: [],
        runs: [],
        contributes: [],
        events: { publishes: [], listens: [] },
        configSchema: EMPTY_CONFIG_SCHEMA,
      },
      create(handles) {
        kitFacade = handles.requirePort<HarnessRefinementPort>(HARNESS_REFINEMENT_PORT);
        return {};
      },
    };
    const h = await bootKitInIsolation(harnessRefinementKit, {
      driverDefinitions: new Map<string, DriverDefinition>([
        ['store', memoryStoreDriver],
        ['bus', inprocBusDriver],
      ]),
      stubPorts: minimalStubPorts(jobs.port),
      extraKits: [probeKit],
    });
    try {
      const hostPort = h.kernel.requirePort<HarnessRefinementPort>(HARNESS_REFINEMENT_PORT);
      assert.equal(typeof hostPort.rollbackGlobal, 'function', 'host retains rollbackGlobal');
      assert.equal(typeof hostPort.purgeSessionOverlays, 'function', 'host retains purgeSessionOverlays');
      assert.equal(kitFacade?.rollbackGlobal, undefined, 'kit facade must strip host-only rollbackGlobal');
      assert.equal(kitFacade?.purgeSessionOverlays, undefined, 'kit facade must strip host-only purgeSessionOverlays');
    } finally {
      await h.stop();
    }
  });
});
