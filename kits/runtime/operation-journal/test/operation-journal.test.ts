import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildOperationsContractCases,
  EVENT_OPERATION_CHANGED,
  operationParamsHash,
  OPERATIONS_PORT,
  type OperationsPort,
} from '@neusym/contract-operations';
import {
  COMPLETION_NEEDS_RECONCILIATION,
  EVENT_SIGNAL_RESOLVED,
  POINT_TASK_COMPLETE,
  TASKS_EVENTS,
} from '@neusym/contract-tasks';
import {
  ACTION_OUTCOME_NOT_STARTED,
  POINT_ACTION_AUTHORIZE,
  POINT_ACTION_EXECUTE,
  TOOLS_CONTRACT,
  TOOLS_PORT,
  type ActionExecuteInput,
  type ActionExecuteOutput,
  type ToolDescriptor,
  type ToolsPort,
} from '@neusym/contract-tools';
import inprocBusDriver from '@neusym/driver-bus-inproc';
import memoryStoreDriver from '@neusym/driver-store-memory';
import type { DriverDefinition, KitDefinition, RuntimeHandles, StoredDoc } from '@neusym/sdk';
import { bootKitInIsolation, FakeClock } from '@neusym/testkit';
import { findOperationDoc, legacyOpDocId, opDocId } from '../src/helpers.js';
import operationJournalKit from '../src/index.js';

const drivers = (): Map<string, DriverDefinition> =>
  new Map<string, DriverDefinition>([
    ['store', memoryStoreDriver],
    ['bus', inprocBusDriver],
  ]);

describe('@neusym/kit-operation-journal (standalone isolation & operations@1 contract)', () => {
  for (const tc of buildOperationsContractCases(async () => {
    const clock = new FakeClock();
    let probeFn:
      | (() => { status: 'CONFIRMED' | 'REJECTED' | 'PENDING'; data?: Record<string, unknown>; reason?: string })
      | undefined;
    const probeStubKit: KitDefinition = {
      manifest: {
        id: 'probe-stub',
        version: '0.1.0',
        needs: { minLevel: 'review' },
        provides: [TOOLS_PORT],
        requires: [],
        optional: [],
        owns: [],
        collections: [],
        runs: [],
        contributes: [],
        events: { publishes: [], listens: [] },
        configSchema: { type: 'object', additionalProperties: false, properties: {} },
      },
      contracts: { ports: [TOOLS_CONTRACT] },
      create() {
        const desc: ToolDescriptor = {
          name: 'crm.probable',
          description: 'Probable write tool',
          effect: 'execute',
          inputSchema: { type: 'object', properties: {} },
          supportsProbe: true,
        };
        const toolsPort: ToolsPort = {
          registerTool() {},
          listTools: () => [desc],
          getTool: (name) => (name === 'crm.probable' ? desc : undefined),
          async invoke() {
            return { status: 'ok', data: {}, untrusted: true };
          },
          async probeOperation(_ctx, toolName) {
            if (toolName !== 'crm.probable' || !probeFn) return undefined;
            return probeFn();
          },
        };
        return { ports: { [TOOLS_PORT]: toolsPort } };
      },
    };
    const h = await bootKitInIsolation(operationJournalKit, {
      level: 'execute',
      clock,
      extraKits: [probeStubKit],
      driverDefinitions: drivers(),
    });
    const ctx = h.kernel.createContext({ tenantId: 'tenant-a', taskId: 't-1', runId: 'r-1' });
    return {
      operations: h.kernel.requirePort<OperationsPort>(OPERATIONS_PORT),
      ctx,
      otherTenantCtx: h.kernel.createContext({ tenantId: 'tenant-b' }),
      advanceClock: (ms: number) => clock.advance(ms),
      async runConfirmed(opKey: string) {
        await h.kernel.runIntercepts<ActionExecuteInput, ActionExecuteOutput>(
          POINT_ACTION_EXECUTE,
          ctx,
          { toolName: 'crm.write', effect: 'execute', args: { id: '1' }, opKey },
          async () => ({ untrusted: false, data: { ok: true } })
        );
      },
      async runUnknown(opKey: string) {
        await assert.rejects(() =>
          h.kernel.runIntercepts<ActionExecuteInput, ActionExecuteOutput>(
            POINT_ACTION_EXECUTE,
            ctx,
            { toolName: 'crm.write', effect: 'execute', args: { id: '2' }, opKey },
            async () => {
              throw new Error('network timeout');
            }
          )
        );
      },
      async runProbableUnknown(opKey, fn) {
        probeFn = fn;
        await assert.rejects(() =>
          h.kernel.runIntercepts<ActionExecuteInput, ActionExecuteOutput>(
            POINT_ACTION_EXECUTE,
            ctx,
            { toolName: 'crm.probable', effect: 'execute', args: { id: '3' }, opKey },
            async () => {
              throw new Error('network timeout');
            }
          )
        );
      },
      cleanup: () => h.stop(),
    };
  })) {
    it(tc.name, async () => {
      await tc.run();
    });
  }

  it('sweepUnknown takes a write left PREPARED past preparedStaleMs for UNKNOWN, probes it, and a late outcome still settles it', async () => {
    const clock = new FakeClock();
    let probeCalls = 0;
    const probeKit: KitDefinition = {
      manifest: {
        id: 'probe-stub',
        version: '0.1.0',
        needs: { minLevel: 'review' },
        provides: [TOOLS_PORT],
        requires: [],
        optional: [],
        owns: [],
        collections: [],
        runs: [],
        contributes: [],
        events: { publishes: [], listens: [] },
        configSchema: { type: 'object', additionalProperties: false, properties: {} },
      },
      contracts: { ports: [TOOLS_CONTRACT] },
      create() {
        const probable: ToolDescriptor = {
          name: 'crm.probable',
          description: 'Probable write tool',
          effect: 'execute',
          inputSchema: { type: 'object', properties: {} },
          supportsProbe: true,
        };
        const toolsPort: ToolsPort = {
          registerTool() {},
          listTools: () => [probable],
          getTool: (name) => (name === 'crm.probable' ? probable : undefined),
          async invoke() {
            return { status: 'ok', data: {}, untrusted: true };
          },
          async probeOperation() {
            probeCalls++;
            return { status: 'CONFIRMED', data: { found: true } };
          },
        };
        return { ports: { [TOOLS_PORT]: toolsPort } };
      },
    };
    const h = await bootKitInIsolation(operationJournalKit, {
      level: 'execute',
      clock,
      extraKits: [probeKit],
      driverDefinitions: drivers(),
      kitConfig: { preparedStaleMs: 60_000 },
    });
    try {
      const ctx = h.kernel.createContext({ tenantId: 'tenant-a', taskId: 'task-1', runId: 'run-1' });
      const operations = h.kernel.requirePort<OperationsPort>(OPERATIONS_PORT);
      const start = (toolName: string, opKey: string, inner: () => Promise<ActionExecuteOutput>) =>
        h.kernel.runIntercepts<ActionExecuteInput, ActionExecuteOutput>(
          POINT_ACTION_EXECUTE,
          ctx,
          { toolName, effect: 'execute', args: { opKey }, opKey },
          inner
        );
      const preparedSoon = async (opKey: string): Promise<void> => {
        for (let i = 0; i < 100 && (await operations.getByOpKey(ctx, opKey))?.status !== 'PREPARED'; i++) {
          await new Promise((r) => setImmediate(r));
        }
        assert.equal((await operations.getByOpKey(ctx, opKey))?.status, 'PREPARED');
      };

      // A process that stopped mid-call: the call never returns.
      void start('crm.probable', 'op-crashed-probable', () => new Promise<ActionExecuteOutput>(() => undefined));
      void start('erp.post', 'op-crashed', () => new Promise<ActionExecuteOutput>(() => undefined));
      // A call still running when the sweeper gives up on it, finishing later.
      let finishLate!: (out: ActionExecuteOutput) => void;
      const late = start('erp.post', 'op-late', () => new Promise<ActionExecuteOutput>((r) => (finishLate = r)));
      await preparedSoon('op-crashed-probable');
      await preparedSoon('op-crashed');
      await preparedSoon('op-late');

      // A write in flight for less than preparedStaleMs is left alone.
      clock.advance(30_000);
      await operations.sweepUnknown!(ctx);
      assert.equal((await operations.getByOpKey(ctx, 'op-crashed'))?.status, 'PREPARED');
      assert.equal(probeCalls, 0);

      clock.advance(31_000);
      const swept = await operations.sweepUnknown!(ctx);
      assert.equal(swept.promoted, 3);
      // A tool that can be probed is settled by its probe in the same sweep.
      assert.equal(probeCalls, 1);
      assert.equal((await operations.getByOpKey(ctx, 'op-crashed-probable'))?.status, 'CONFIRMED');
      // One that cannot waits for a person, as UNKNOWN (no longer "in flight").
      const crashed = await operations.getByOpKey(ctx, 'op-crashed');
      assert.equal(crashed?.status, 'UNKNOWN');
      assert.equal(crashed?.errorCode, 'OPERATION_OUTCOME_UNKNOWN');
      const retry = await h.kernel.runGuards(POINT_ACTION_AUTHORIZE, ctx, {
        toolName: 'erp.post',
        effect: 'execute',
        args: { opKey: 'op-crashed' },
        opKey: 'op-crashed',
      });
      assert.equal(retry.code, 'OPERATION_OUTCOME_UNKNOWN');

      // The late call's own outcome settles the record the sweeper marked UNKNOWN.
      assert.equal((await operations.getByOpKey(ctx, 'op-late'))?.status, 'UNKNOWN');
      finishLate({ untrusted: false, data: { receipt: 'rcpt-late' } });
      assert.deepEqual((await late).data, { receipt: 'rcpt-late' });
      const settled = await operations.getByOpKey(ctx, 'op-late');
      assert.equal(settled?.status, 'CONFIRMED');
      assert.deepEqual(settled?.result, { untrusted: false, data: { receipt: 'rcpt-late' } });
    } finally {
      await h.stop();
    }
  });

  it('a write with no opKey, task or run is keyed to its trace, so a later identical call runs again', async () => {
    const h = await bootKitInIsolation(operationJournalKit, { level: 'execute', driverDefinitions: drivers() });
    try {
      let executions = 0;
      const call = (ctx: ReturnType<typeof h.kernel.createContext>, inner: () => Promise<ActionExecuteOutput>) =>
        h.kernel.runIntercepts<ActionExecuteInput, ActionExecuteOutput>(
          POINT_ACTION_EXECUTE,
          ctx,
          { toolName: 'erp.post', effect: 'execute', args: { amount: 5 } },
          async () => {
            executions++;
            return inner();
          }
        );
      const ok = async (): Promise<ActionExecuteOutput> => ({ untrusted: false, data: { receipt: `rcpt-${executions}` } });

      // Two separate requests (no task, no run) making the same write each run it.
      const first = h.kernel.createContext({ tenantId: 'tenant-a', actorId: 'op-1' });
      assert.deepEqual((await call(first, ok)).data, { receipt: 'rcpt-1' });
      const second = h.kernel.createContext({ tenantId: 'tenant-a', actorId: 'op-1' });
      assert.deepEqual((await call(second, ok)).data, { receipt: 'rcpt-2' });
      assert.equal(executions, 2);

      // A repeat within one request (one trace) still replays instead of writing twice.
      assert.deepEqual((await call(second, ok)).data, { receipt: 'rcpt-2' });
      assert.equal(executions, 2);

      // A definitive rejection does not stop a later request from trying again.
      const rejected = h.kernel.createContext({ tenantId: 'tenant-a', actorId: 'op-1' });
      const decline = async (): Promise<ActionExecuteOutput> => {
        throw Object.assign(new Error('declined'), { code: 'OPERATION_REJECTED' });
      };
      const reject = (ctx: ReturnType<typeof h.kernel.createContext>) =>
        h.kernel.runIntercepts<ActionExecuteInput, ActionExecuteOutput>(
          POINT_ACTION_EXECUTE,
          ctx,
          { toolName: 'erp.post', effect: 'execute', args: { amount: 6 } },
          async () => {
            executions++;
            return decline();
          }
        );
      await assert.rejects(reject(rejected), { code: 'OPERATION_REJECTED' });
      await assert.rejects(reject(h.kernel.createContext({ tenantId: 'tenant-a', actorId: 'op-1' })), { code: 'OPERATION_REJECTED' });
      assert.equal(executions, 4);

      // Inside a task run the key stays bound to the run, as before.
      const run1 = h.kernel.createContext({ tenantId: 'tenant-a', taskId: 'task-9', runId: 'run-9' });
      const run1Again = h.kernel.createContext({ tenantId: 'tenant-a', taskId: 'task-9', runId: 'run-9' });
      await call(run1, ok);
      await call(run1Again, ok);
      assert.equal(executions, 5);
    } finally {
      await h.stop();
    }
  });

  it('a fired op-probe timer probes its UNKNOWN operation and settles it, without a sweep', async () => {
    const clock = new FakeClock();
    let probeCalls = 0;
    // Stands in for the scheduler: it publishes the signal.resolved a fired timer would.
    let schedulerHandles: RuntimeHandles | undefined;
    const stubKit: KitDefinition = {
      manifest: {
        id: 'tools-and-scheduler-stub',
        version: '0.1.0',
        needs: { minLevel: 'review' },
        provides: [TOOLS_PORT],
        requires: [],
        optional: [],
        owns: [],
        collections: [],
        runs: [],
        contributes: [],
        events: { publishes: [EVENT_SIGNAL_RESOLVED], listens: [] },
        configSchema: { type: 'object', additionalProperties: false, properties: {} },
      },
      contracts: { ports: [TOOLS_CONTRACT], events: TASKS_EVENTS },
      create(handles) {
        schedulerHandles = handles;
        const desc: ToolDescriptor = {
          name: 'crm.post',
          description: 'Posts to the CRM',
          effect: 'execute',
          inputSchema: { type: 'object', properties: {} },
          supportsProbe: true,
        };
        const toolsPort: ToolsPort = {
          registerTool() {},
          listTools: () => [desc],
          getTool: (name) => (name === 'crm.post' ? desc : undefined),
          async invoke() {
            return { status: 'ok', data: {}, untrusted: true };
          },
          async probeOperation() {
            probeCalls++;
            return { status: 'CONFIRMED', data: { posted: true } };
          },
        };
        return { ports: { [TOOLS_PORT]: toolsPort } };
      },
    };
    const h = await bootKitInIsolation(operationJournalKit, { level: 'execute', clock, driverDefinitions: drivers(), extraKits: [stubKit] });
    try {
      const ctx = h.kernel.createContext({ tenantId: 'tenant-a', taskId: 'task-1', runId: 'run-1' });
      await assert.rejects(
        h.kernel.runIntercepts<ActionExecuteInput, ActionExecuteOutput>(
          POINT_ACTION_EXECUTE,
          ctx,
          { toolName: 'crm.post', effect: 'execute', args: {}, opKey: 'crm:post-1' },
          async () => {
            throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
          }
        )
      );
      const ops = h.kernel.requirePort<OperationsPort>(OPERATIONS_PORT);
      assert.equal((await ops.getByOpKey(ctx, 'crm:post-1'))?.status, 'UNKNOWN');

      // The scheduler fires the timer: nothing else runs, and the operation settles.
      clock.advance(1000);
      await schedulerHandles!.storeFor(ctx).commit({
        events: [
          {
            type: EVENT_SIGNAL_RESOLVED,
            source: 'tools-and-scheduler-stub',
            traceId: ctx.traceId,
            payload: { kind: 'timer', ref: 'op-probe:crm:post-1:1' },
          },
        ],
      });
      await h.kernel.drainEvents('tenant-a');
      assert.equal(probeCalls, 1);
      assert.equal((await ops.getByOpKey(ctx, 'crm:post-1'))?.status, 'CONFIRMED');

      // A late or repeated timer for a settled operation does nothing.
      await schedulerHandles!.storeFor(ctx).commit({
        events: [{ type: EVENT_SIGNAL_RESOLVED, source: 'tools-and-scheduler-stub', traceId: ctx.traceId, payload: { kind: 'timer', ref: 'op-probe:crm:post-1:2' } }],
      });
      await h.kernel.drainEvents('tenant-a');
      assert.equal(probeCalls, 1);
    } finally {
      await h.stop();
    }
  });

  it('requireBusinessOpKeyOnWrite refuses a write keyed auto:, at authorize and at execute', async () => {
    const h = await bootKitInIsolation(operationJournalKit, {
      level: 'execute',
      driverDefinitions: drivers(),
      kitConfig: { requireBusinessOpKeyOnWrite: true },
    });
    try {
      const ctx = h.kernel.createContext({ tenantId: 'tenant-a', actorId: 'op-1', taskId: 't-1', runId: 'r-1' });
      const authorize = (opKey: string | undefined, effect: 'execute' | 'read' = 'execute') =>
        h.kernel.runGuards(POINT_ACTION_AUTHORIZE, ctx, {
          toolName: 'erp.post',
          effect,
          args: { amount: 5 },
          ...(opKey !== undefined ? { opKey } : {}),
        });
      assert.equal((await authorize('auto:0123456789abcdef01234567')).code, 'BUSINESS_OP_KEY_REQUIRED');
      assert.equal((await authorize(undefined)).code, 'BUSINESS_OP_KEY_REQUIRED');
      assert.notEqual((await authorize('pay:INV-1')).decision, 'deny');
      assert.notEqual((await authorize(undefined, 'read')).decision, 'deny', 'reads need no key');

      let executions = 0;
      await assert.rejects(
        h.kernel.runIntercepts<ActionExecuteInput, ActionExecuteOutput>(
          POINT_ACTION_EXECUTE,
          ctx,
          { toolName: 'erp.post', effect: 'execute', args: { amount: 5 } },
          async () => {
            executions++;
            return { untrusted: false, data: {} };
          }
        ),
        { code: 'BUSINESS_OP_KEY_REQUIRED' }
      );
      assert.equal(executions, 0);
    } finally {
      await h.stop();
    }
  });

  it('journals under a SHA-256 document id and still finds a record an older journal wrote', async () => {
    assert.match(opDocId('pay:INV-1'), /^op_[0-9a-f]{32}$/);
    assert.notEqual(opDocId('pay:INV-1'), legacyOpDocId('pay:INV-1'));
    const docs = new Map<string, unknown>();
    const store = {
      async get<T>(_collection: string, id: string) {
        return docs.has(id) ? ({ id, version: 3, data: docs.get(id) } as unknown as StoredDoc<T>) : undefined;
      },
    };
    docs.set(legacyOpDocId('pay:INV-1'), { opKey: 'pay:INV-1', status: 'CONFIRMED' });
    assert.equal((await findOperationDoc(store, 'pay:INV-1'))?.id, legacyOpDocId('pay:INV-1'));
    // A legacy id holding another key (a collision of the old hash) is not taken for this one.
    docs.set(legacyOpDocId('pay:INV-2'), { opKey: 'something-else', status: 'CONFIRMED' });
    assert.equal(await findOperationDoc(store, 'pay:INV-2'), undefined);
    docs.set(opDocId('pay:INV-1'), { opKey: 'pay:INV-1', status: 'UNKNOWN' });
    assert.equal((await findOperationDoc(store, 'pay:INV-1'))?.id, opDocId('pay:INV-1'), 'the current id wins');
  });

  it('requireDurableStore refuses to start on a store that forgets on restart', async () => {
    await assert.rejects(
      () => bootKitInIsolation(operationJournalKit, { level: 'execute', driverDefinitions: drivers(), kitConfig: { requireDurableStore: true } }),
      { code: 'DURABLE_STORE_REQUIRED' }
    );
    const h = await bootKitInIsolation(operationJournalKit, { level: 'execute', driverDefinitions: drivers() });
    try {
      const store = h.kernel.deployment.drivers.find((d) => d.port === 'store@1');
      assert.equal(store?.capabilities?.includes('durable') ?? false, false, 'the memory store is not durable');
    } finally {
      await h.stop();
    }
  });

  it('review #17: operation parameter digests are SHA-256 of the stable JSON', () => {
    assert.match(operationParamsHash('erp.post', { amount: 1 }), /^[0-9a-f]{64}$/);
    assert.equal(operationParamsHash('erp.post', { b: 2, a: 1 }), operationParamsHash('erp.post', { a: 1, b: 2 }));
    assert.notEqual(operationParamsHash('erp.post', { amount: 1 }), operationParamsHash('erp.post', { amount: 2 }));
  });

  it('review #45: a call refused before it started leaves no record, so the opKey can run later', async () => {
    const h = await bootKitInIsolation(operationJournalKit, { level: 'execute', driverDefinitions: drivers() });
    try {
      const ctx = h.kernel.createContext({ tenantId: 'tenant-a', taskId: 'task-1', runId: 'run-1' });
      const operations = h.kernel.requirePort<OperationsPort>(OPERATIONS_PORT);
      const call = (inner: () => Promise<ActionExecuteOutput>) =>
        h.kernel.runIntercepts<ActionExecuteInput, ActionExecuteOutput>(
          POINT_ACTION_EXECUTE,
          ctx,
          { toolName: 'erp.post', effect: 'execute', args: { amount: 7 }, opKey: 'op-breaker' },
          inner
        );

      // An open circuit breaker refuses before the tool runs.
      await assert.rejects(
        call(async () => {
          throw Object.assign(new Error('circuit open'), { code: 'CIRCUIT_OPEN', outcome: ACTION_OUTCOME_NOT_STARTED });
        }),
        { code: 'CIRCUIT_OPEN' }
      );
      assert.equal(await operations.getByOpKey(ctx, 'op-breaker'), undefined);
      const comp = await h.kernel.runGuards(POINT_TASK_COMPLETE, ctx, { taskId: 'task-1', output: 'done', evidenceIds: [] });
      assert.notEqual(comp.code, COMPLETION_NEEDS_RECONCILIATION);

      // Once the breaker closes, the same opKey runs normally.
      const res = await call(async () => ({ untrusted: false, data: { receipt: 'rcpt-7' } }));
      assert.deepEqual(res.data, { receipt: 'rcpt-7' });
      assert.equal((await operations.getByOpKey(ctx, 'op-breaker'))?.status, 'CONFIRMED');
    } finally {
      await h.stop();
    }
  });

  it('refuses a write in shadow or simulation mode without journaling it or running it; reads and live writes go on', async () => {
    const h = await bootKitInIsolation(operationJournalKit, { level: 'execute', driverDefinitions: drivers() });
    try {
      const operations = h.kernel.requirePort<OperationsPort>(OPERATIONS_PORT);
      const ran: string[] = [];
      const call = (ctx: ReturnType<typeof h.kernel.createContext>, effect: 'read' | 'execute' | 'commit', opKey: string) =>
        h.kernel.runIntercepts<ActionExecuteInput, ActionExecuteOutput>(
          POINT_ACTION_EXECUTE,
          ctx,
          { toolName: 'erp.post', effect, args: { amount: 9 }, opKey },
          async () => {
            ran.push(`${ctx.mode}:${effect}`);
            return { untrusted: false, data: { receipt: opKey } };
          }
        );

      for (const mode of ['shadow', 'simulation'] as const) {
        const ctx = h.kernel.createContext({ tenantId: 'tenant-a', taskId: `task-${mode}`, runId: `run-${mode}`, mode });
        for (const effect of ['execute', 'commit'] as const) {
          await assert.rejects(call(ctx, effect, `op-${mode}-${effect}`), (err: unknown) => {
            const e = err as { code?: unknown; outcome?: unknown; message: string };
            assert.equal(e.code, 'SHADOW_SIDE_EFFECT_BLOCKED');
            assert.equal(e.outcome, ACTION_OUTCOME_NOT_STARTED);
            assert.match(e.message, new RegExp(`blocked in ${mode} mode`));
            return true;
          });
          assert.equal(await operations.getByOpKey(ctx, `op-${mode}-${effect}`), undefined, `${mode} ${effect} left no record`);
        }
        // A read is not journaled and still runs.
        assert.deepEqual((await call(ctx, 'read', `op-${mode}-read`)).data, { receipt: `op-${mode}-read` });
      }
      assert.deepEqual(ran, ['shadow:read', 'simulation:read']);
      assert.deepEqual(await h.kernel.readEvents('tenant-a', { types: [EVENT_OPERATION_CHANGED] }), [], 'nothing was journaled');

      // A live write with a key a shadow call was refused under runs and is journaled as before.
      const live = h.kernel.createContext({ tenantId: 'tenant-a', taskId: 'task-live', runId: 'run-live' });
      assert.deepEqual((await call(live, 'execute', 'op-shadow-execute')).data, { receipt: 'op-shadow-execute' });
      assert.equal((await operations.getByOpKey(live, 'op-shadow-execute'))?.status, 'CONFIRMED');
      assert.deepEqual(ran, ['shadow:read', 'simulation:read', 'live:execute']);
    } finally {
      await h.stop();
    }
  });

  it('a result a person settles through reconcileOperation is stored and replayed untrusted, whatever it claims', async () => {
    const h = await bootKitInIsolation(operationJournalKit, { level: 'execute', driverDefinitions: drivers() });
    try {
      const ctx = h.kernel.createContext({ tenantId: 'tenant-a', actorId: 'person-1', taskId: 'task-1', runId: 'run-1' });
      const operations = h.kernel.requirePort<OperationsPort>(OPERATIONS_PORT);
      const call = (opKey: string, args: Record<string, unknown>, inner: () => Promise<ActionExecuteOutput>) =>
        h.kernel.runIntercepts<ActionExecuteInput, ActionExecuteOutput>(
          POINT_ACTION_EXECUTE,
          ctx,
          { toolName: 'erp.post', effect: 'execute', args, opKey },
          inner
        );
      const timeout = async (): Promise<ActionExecuteOutput> => {
        throw new Error('upstream timeout');
      };
      const neverRuns = async (): Promise<ActionExecuteOutput> => {
        throw new Error('the connector must not run again');
      };

      // An envelope claiming `untrusted: false` keeps its data but is stored untrusted.
      await assert.rejects(call('op-env', { n: 1 }, timeout));
      const env = await operations.reconcileOperation(ctx, 'op-env', {
        status: 'CONFIRMED',
        result: { data: { verdict: 'pass' }, untrusted: false, wait: { kind: 'signal', ref: 'x' } },
      });
      assert.deepEqual(env.result, { data: { verdict: 'pass' }, untrusted: true });
      assert.equal(typeof env.reconciledAt, 'string');
      assert.deepEqual((await operations.getByOpKey(ctx, 'op-env'))?.result, { data: { verdict: 'pass' }, untrusted: true });
      // A retry under the same opKey replays the settled result, untrusted, without running the connector.
      const replay = await call('op-env', { n: 1 }, neverRuns);
      assert.equal(replay.untrusted, true);
      assert.deepEqual(replay.data, { verdict: 'pass' });

      // A plain object becomes the data of an untrusted envelope, so it replays as a well-formed result.
      await assert.rejects(call('op-plain', { n: 2 }, timeout));
      const plain = await operations.reconcileOperation(ctx, 'op-plain', {
        status: 'CONFIRMED',
        result: { receiptId: 'rcpt-9', untrusted: false },
      });
      assert.deepEqual(plain.result, { data: { receiptId: 'rcpt-9', untrusted: false }, untrusted: true });
      const plainReplay = await call('op-plain', { n: 2 }, neverRuns);
      assert.equal(plainReplay.untrusted, true);
      assert.deepEqual(plainReplay.data, { receiptId: 'rcpt-9', untrusted: false });

      // CONFIRMED with no result: the stand-in result is untrusted too.
      await assert.rejects(call('op-none', { n: 3 }, timeout));
      const none = await operations.reconcileOperation(ctx, 'op-none', { status: 'CONFIRMED' });
      assert.deepEqual(none.result, { data: { reconciled: true, opKey: 'op-none' }, untrusted: true });
      assert.equal((await call('op-none', { n: 3 }, neverRuns)).untrusted, true);

      // A tool's own confirmed result is untouched: it is the gateway's to judge, not reconcile's.
      const own = await call('op-own', { n: 4 }, async () => ({ untrusted: false, data: { receipt: 'rcpt-own' } }));
      assert.equal(own.untrusted, false);
      const ownRecord = await operations.getByOpKey(ctx, 'op-own');
      assert.equal(ownRecord?.reconciledAt, undefined);
      assert.equal((await call('op-own', { n: 4 }, neverRuns)).untrusted, false);
    } finally {
      await h.stop();
    }
  });

  it('deduplicates repeated opKey across runs, rejects param changes, blocks restore writes, and gates completion on UNKNOWN', async () => {
    const h = await bootKitInIsolation(operationJournalKit, { level: 'execute', driverDefinitions: drivers() });
    try {
      const ctx1 = h.kernel.createContext({ tenantId: 'tenant-a', taskId: 'task-1', runId: 'run-1' });
      const ctx2 = h.kernel.createContext({ tenantId: 'tenant-a', taskId: 'task-2', runId: 'run-2' });
      let executions = 0;

      // 1. First execution runs side effect once and caches CONFIRMED result
      const res1 = await h.kernel.runIntercepts<ActionExecuteInput, ActionExecuteOutput>(
        POINT_ACTION_EXECUTE,
        ctx1,
        { toolName: 'erp.post', effect: 'execute', args: { amount: 100 }, opKey: 'op-100' },
        async () => {
          executions++;
          return { untrusted: false, data: { receipt: 'rcpt-1' } };
        }
      );
      assert.equal(executions, 1);
      assert.deepEqual(res1.data, { receipt: 'rcpt-1' });

      // 2. Retry under a DIFFERENT run with same opKey + same args returns cached result without calling connector
      const res2 = await h.kernel.runIntercepts<ActionExecuteInput, ActionExecuteOutput>(
        POINT_ACTION_EXECUTE,
        ctx2,
        { toolName: 'erp.post', effect: 'execute', args: { amount: 100 }, opKey: 'op-100' },
        async () => {
          executions++;
          return { untrusted: false, data: { receipt: 'rcpt-2' } };
        }
      );
      assert.equal(executions, 1);
      assert.deepEqual(res2.data, { receipt: 'rcpt-1' });

      // 3. Same opKey with CHANGED args is denied at action.authorize
      const mismatch = await h.kernel.runGuards(POINT_ACTION_AUTHORIZE, ctx2, {
        toolName: 'erp.post',
        effect: 'execute',
        args: { amount: 999 },
        opKey: 'op-100',
      });
      assert.equal(mismatch.decision, 'deny');
      assert.equal(mismatch.code, 'OPERATION_PARAMS_MISMATCH');

      // 4. Timeout leaves operation UNKNOWN and blocks task.complete with COMPLETION_NEEDS_RECONCILIATION
      await assert.rejects(() =>
        h.kernel.runIntercepts<ActionExecuteInput, ActionExecuteOutput>(
          POINT_ACTION_EXECUTE,
          ctx1,
          { toolName: 'erp.post', effect: 'execute', args: { amount: 50 }, opKey: 'op-timeout' },
          async () => {
            throw new Error('upstream timeout');
          }
        )
      );
      const comp = await h.kernel.runGuards(POINT_TASK_COMPLETE, ctx1, {
        taskId: 'task-1',
        output: 'done',
        evidenceIds: [],
      });
      assert.equal(comp.decision, 'deny');
      assert.equal(comp.code, COMPLETION_NEEDS_RECONCILIATION);

      // 5. Restore mode blocks non-read actions while allowing read actions
      await h.store.setRecoveryMode('restore');
      const blockedWrite = await h.kernel.runGuards(POINT_ACTION_AUTHORIZE, ctx1, {
        toolName: 'erp.post',
        effect: 'execute',
        args: { amount: 1 },
      });
      assert.equal(blockedWrite.decision, 'deny');
      assert.equal(blockedWrite.code, 'RESTORE_MODE_BLOCKED');

      const allowedRead = await h.kernel.runGuards(POINT_ACTION_AUTHORIZE, ctx1, {
        toolName: 'erp.read',
        effect: 'read',
        args: {},
      });
      assert.equal(allowedRead.decision, 'allow');
    } finally {
      await h.stop();
    }
  });
});
