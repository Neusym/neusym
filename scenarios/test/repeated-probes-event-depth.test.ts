import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { OPERATIONS_PORT, type OperationsPort } from '@neusym/contract-operations';
import { POINT_TASK_COMPLETE, TASKS_POINTS } from '@neusym/contract-tasks';
import { POINT_ACTION_AUTHORIZE, TOOLS_POINTS, TOOLS_PORT, type ToolsPort } from '@neusym/contract-tools';
import inprocBusDriver from '@neusym/driver-bus-inproc';
import memoryQueueDriver from '@neusym/driver-queue-memory';
import memoryStoreDriver from '@neusym/driver-store-memory';
import budgetKit from '@neusym/kit-budget';
import operationJournalKit from '@neusym/kit-operation-journal';
import schedulerKit from '@neusym/kit-scheduler';
import tasksKit from '@neusym/kit-tasks';
import toolGatewayKit from '@neusym/kit-tool-gateway';
import type { DriverDefinition, KitDefinition } from '@neusym/sdk';
import { createBaseplateHarness } from '@neusym/testkit';

// A write whose outcome is unknown is probed on timers, each set as the last probe ends. Each sat
// deeper in the event chain than the one before, so after a few the next probe's timer was refused at
// the kernel's event depth limit, and the write waited for a sweep although its timer had come due.

const TENANT = 't1';

const allowAll: KitDefinition = {
  manifest: {
    id: 'allow-all',
    version: '0.1.0',
    needs: { minLevel: 'draft' },
    provides: [],
    requires: [],
    optional: [],
    owns: [],
    collections: [],
    runs: [],
    authorityFor: [POINT_ACTION_AUTHORIZE, POINT_TASK_COMPLETE],
    contributes: [
      { point: POINT_ACTION_AUTHORIZE, kind: 'guard', stage: 'allow', phase: 'authority' },
      { point: POINT_TASK_COMPLETE, kind: 'guard', stage: 'allow', phase: 'authority' },
    ],
    events: { publishes: [], listens: [] },
    configSchema: { type: 'object', additionalProperties: false, properties: {} },
  },
  contracts: { points: [...TOOLS_POINTS, ...TASKS_POINTS] },
  create: () => ({ guards: { allow: () => ({ decision: 'allow' as const }) } }),
};

describe('A write probed many times and the event depth limit', () => {
  it('is settled by its twelfth probe, with no sweep', async () => {
    const h = await createBaseplateHarness({
      level: 'execute',
      levelRules: [],
      driverDefinitions: new Map<string, DriverDefinition>([
        ['store', memoryStoreDriver],
        ['bus', inprocBusDriver],
        ['queue', memoryQueueDriver],
      ]),
      kits: [tasksKit, budgetKit, schedulerKit, toolGatewayKit, operationJournalKit, allowAll],
      grants: { contextIssuer: ['scheduler'] },
      kitConfigs: { 'operation-journal': { maxProbeAttempts: 20, probeBaseDelayMs: 1_000, probeMaxDelayMs: 60_000 } },
    });
    try {
      const ctx = h.kernel.createContext({ tenantId: TENANT, actorId: 'agent' });
      let probes = 0;
      h.kernel.requirePort<ToolsPort>(TOOLS_PORT).registerTool({
        name: 'ledger.post',
        description: 'Posts an entry; the ledger answers a while later.',
        effect: 'execute',
        inputSchema: { type: 'object', additionalProperties: false, properties: {} },
        execute() {
          throw new Error('socket hang up after write');
        },
        probeOperation() {
          return ++probes < 12 ? { status: 'PENDING', reason: 'Clearing' } : { status: 'CONFIRMED', data: {} };
        },
      });
      await h.kernel.requirePort<ToolsPort>(TOOLS_PORT).invoke(ctx, { toolName: 'ledger.post', args: {}, opKey: 'entry-1' });
      const operations = h.kernel.requirePort<OperationsPort>(OPERATIONS_PORT);
      assert.equal((await operations.getByOpKey(ctx, 'entry-1'))?.status, 'UNKNOWN');

      for (let i = 0; i < 15; i++) {
        h.clock.advance(60_000);
        await h.kernel.requirePort<{ fireDue(): Promise<unknown> }>('timers@1').fireDue();
        await h.kernel.drainEvents(TENANT);
      }
      assert.equal(probes, 12);
      assert.equal((await operations.getByOpKey(ctx, 'entry-1'))?.status, 'CONFIRMED');
      assert.deepEqual(await h.kernel.listDeliveryFailures(TENANT), []);
    } finally {
      await h.stop();
    }
  });
});
