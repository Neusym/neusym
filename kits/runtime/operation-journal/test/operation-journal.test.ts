import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildOperationsContractCases,
  operationParamsHash,
  OPERATIONS_PORT,
  type OperationsPort,
} from '@nsym/contract-operations';
import { COMPLETION_NEEDS_RECONCILIATION, POINT_TASK_COMPLETE } from '@nsym/contract-tasks';
import {
  ACTION_OUTCOME_NOT_STARTED,
  POINT_ACTION_AUTHORIZE,
  POINT_ACTION_EXECUTE,
  type ActionExecuteInput,
  type ActionExecuteOutput,
} from '@nsym/contract-tools';
import inprocBusEngine from '@nsym/engine-bus-inproc';
import memoryStoreEngine from '@nsym/engine-store-memory';
import type { EngineDefinition } from '@nsym/sdk';
import { bootKitInIsolation } from '@nsym/testkit';
import operationJournalKit from '../src/index.js';

const engines = (): Map<string, EngineDefinition> =>
  new Map<string, EngineDefinition>([
    ['store', memoryStoreEngine],
    ['bus', inprocBusEngine],
  ]);

describe('@nsym/kit-operation-journal (standalone isolation & operations@1 contract)', () => {
  for (const tc of buildOperationsContractCases(async () => {
    const h = await bootKitInIsolation(operationJournalKit, { level: 'execute', engineDefinitions: engines() });
    const ctx = h.kernel.createContext({ tenantId: 'tenant-a', taskId: 't-1', runId: 'r-1' });
    return {
      operations: h.kernel.requirePort<OperationsPort>(OPERATIONS_PORT),
      ctx,
      otherTenantCtx: h.kernel.createContext({ tenantId: 'tenant-b' }),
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
      cleanup: () => h.stop(),
    };
  })) {
    it(tc.name, async () => {
      await tc.run();
    });
  }

  it('review #17: operation parameter digests are SHA-256 of the stable JSON', () => {
    assert.match(operationParamsHash('erp.post', { amount: 1 }), /^[0-9a-f]{64}$/);
    assert.equal(operationParamsHash('erp.post', { b: 2, a: 1 }), operationParamsHash('erp.post', { a: 1, b: 2 }));
    assert.notEqual(operationParamsHash('erp.post', { amount: 1 }), operationParamsHash('erp.post', { amount: 2 }));
  });

  it('review #45: a call refused before it started leaves no record, so the opKey can run later', async () => {
    const h = await bootKitInIsolation(operationJournalKit, { level: 'execute', engineDefinitions: engines() });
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

  it('deduplicates repeated opKey across runs, rejects param changes, blocks restore writes, and gates completion on UNKNOWN', async () => {
    const h = await bootKitInIsolation(operationJournalKit, { level: 'execute', engineDefinitions: engines() });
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
