import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { POINT_CONTEXT_BUILD } from '@neusym/contract-executor';
import { RELEASES_PORT, type CanaryTargetAssignment, type ReleaseTargetKind } from '@neusym/contract-releases';
import inprocBusDriver from '@neusym/driver-bus-inproc';
import memoryStoreDriver from '@neusym/driver-store-memory';
import type { DriverDefinition } from '@neusym/sdk';
import { bootKitInIsolation } from '@neusym/testkit';
import rulesKit from '../src/index.js';

describe('@neusym/kit-rules rule-table canary samples', () => {
  it("asks releases@1 for a live task's rule-table canaries as its context is built, outside any guard", async () => {
    const asked: Array<{ taskId: string; kind: ReleaseTargetKind; mode: string }> = [];
    const releasesStub = {
      resolveCanaryTargetsForTask: async (
        ctx: { mode?: string },
        taskId: string,
        kind: ReleaseTargetKind
      ): Promise<readonly CanaryTargetAssignment[]> => {
        asked.push({ taskId, kind, mode: ctx.mode ?? 'live' });
        return [];
      },
    };
    const h = await bootKitInIsolation(rulesKit, {
      driverDefinitions: new Map<string, DriverDefinition>([
        ['store', memoryStoreDriver],
        ['bus', inprocBusDriver],
      ]),
      stubPorts: { [RELEASES_PORT]: releasesStub },
    });
    try {
      const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'op', taskId: 'task-1' });
      // The run's context build asks (and so the release manager can record the sample); it adds nothing.
      const items = await h.kernel.runContextPipeline(POINT_CONTEXT_BUILD, ctx, { taskId: 'task-1' }, []);
      assert.deepEqual(items, []);
      assert.deepEqual(asked, [{ taskId: 'task-1', kind: 'rule_table', mode: 'live' }]);

      // The build input names the task when the context does not.
      const noTaskCtx = h.kernel.createContext({ tenantId: 't1', actorId: 'op' });
      await h.kernel.runContextPipeline(POINT_CONTEXT_BUILD, noTaskCtx, { taskId: 'task-2' }, []);
      assert.deepEqual(asked.at(-1), { taskId: 'task-2', kind: 'rule_table', mode: 'live' });

      // No task, or a shadow replay: nothing to ask.
      const before = asked.length;
      await h.kernel.runContextPipeline(POINT_CONTEXT_BUILD, noTaskCtx, {}, []);
      const shadow = h.kernel.createContext({ tenantId: 't1', actorId: 'op', taskId: 'task-3', mode: 'shadow', traceId: 'tr-1' });
      await h.kernel.runContextPipeline(POINT_CONTEXT_BUILD, shadow, { taskId: 'task-3' }, []);
      assert.equal(asked.length, before);
    } finally {
      await h.stop();
    }
  });
});
