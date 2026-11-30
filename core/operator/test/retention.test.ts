import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DIAGNOSTICS_PORT } from '@neusym/contract-diagnostics';
import { EVALS_PORT } from '@neusym/contract-evals';
import { TASKS_PORT } from '@neusym/contract-tasks';
import { WORKSPACE_UI_PORT } from '@neusym/contract-workspace-ui';
import type { RuntimeContext } from '@neusym/sdk';
import { pruneRetention, RetentionTargetUnavailableError, type RetentionKernel } from '../src/index.js';

const BEFORE = '2026-11-01T00:00:00.000Z';
const ctx = { tenantId: 't1' } as RuntimeContext;

/** A kernel whose ports record each prune; `omit` leaves ports out. */
function fakeKernel(omit: readonly string[] = []) {
  const calls: string[] = [];
  const ports: Record<string, unknown> = {
    [TASKS_PORT]: {
      pruneTasks: async (c: RuntimeContext, o: { beforeIso: string }) => {
        calls.push(`tasks:${c.tenantId}:${o.beforeIso}`);
        return { removedTasks: 2, removedRuns: 3, keptTasks: 1 };
      },
    },
    [WORKSPACE_UI_PORT]: {
      pruneActivity: async (c: RuntimeContext) => {
        calls.push(`activity:${c.tenantId}`);
        return { removed: 4, kept: 0 };
      },
    },
    [DIAGNOSTICS_PORT]: {
      pruneFeedback: async () => {
        calls.push('feedback');
        return { removed: 1, kept: 1 };
      },
    },
    [EVALS_PORT]: {
      pruneRecordings: async () => {
        calls.push('evals');
        return { removed: 0, kept: 5, before: BEFORE };
      },
    },
  };
  for (const port of omit) delete ports[port];
  const kernel = {
    getPort: <T>(port: string) => ports[port] as T | undefined,
    settleEvents: async () => {
      calls.push('settle');
    },
    pruneEvents: async (tenantId: string) => {
      calls.push(`events:${tenantId}`);
      return { removed: 7, kept: 2 };
    },
  } as unknown as RetentionKernel;
  return { kernel, calls };
}

describe('@neusym/operator pruneRetention', () => {
  it('prunes every target by default, the activity feed with the tasks, and settles deliveries before the events', async () => {
    const { kernel, calls } = fakeKernel();
    const result = await pruneRetention(kernel, ctx, { beforeIso: BEFORE });
    assert.deepEqual(calls, [`tasks:t1:${BEFORE}`, 'activity:t1', 'feedback', 'evals', 'settle', 'events:t1']);
    assert.deepEqual(result, {
      tenantId: 't1',
      before: BEFORE,
      tasks: { removedTasks: 2, removedRuns: 3, keptTasks: 1 },
      activity: { removed: 4, kept: 0 },
      feedback: { removed: 1, kept: 1 },
      evals: { removed: 0, kept: 5, before: BEFORE },
      events: { removed: 7, kept: 2 },
    });
  });

  it('skips a target whose port is missing when none were named', async () => {
    const { kernel, calls } = fakeKernel([DIAGNOSTICS_PORT, EVALS_PORT]);
    const result = await pruneRetention(kernel, ctx, { beforeIso: BEFORE });
    assert.deepEqual(calls, [`tasks:t1:${BEFORE}`, 'activity:t1', 'settle', 'events:t1']);
    assert.equal('feedback' in result, false);
    assert.equal('evals' in result, false);
  });

  it('prunes only the named targets, and refuses a named target it cannot prune before pruning any', async () => {
    const named = fakeKernel();
    await pruneRetention(named.kernel, ctx, { beforeIso: BEFORE, targets: ['feedback', 'events'] });
    assert.deepEqual(named.calls, ['feedback', 'settle', 'events:t1']);

    const missing = fakeKernel([DIAGNOSTICS_PORT]);
    await assert.rejects(pruneRetention(missing.kernel, ctx, { beforeIso: BEFORE, targets: ['tasks', 'feedback'] }), (err) => {
      assert.ok(err instanceof RetentionTargetUnavailableError);
      assert.equal(err.target, 'feedback');
      assert.equal(err.port, DIAGNOSTICS_PORT);
      return true;
    });
    assert.deepEqual(missing.calls, [], 'tasks were pruned before the missing feedback port was refused');
  });

  it('refuses a cutoff that is not a timestamp and a target it does not know', async () => {
    const { kernel, calls } = fakeKernel();
    await assert.rejects(pruneRetention(kernel, ctx, { beforeIso: 'last week' }), /ISO-8601/);
    await assert.rejects(
      pruneRetention(kernel, ctx, { beforeIso: BEFORE, targets: ['spans' as 'tasks'] }),
      /Unknown retention target "spans"/
    );
    assert.deepEqual(calls, []);
  });
});
