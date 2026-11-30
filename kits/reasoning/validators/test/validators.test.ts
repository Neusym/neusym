import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { POINT_MEMORY_ADMIT } from '@neusym/contract-memory';
import { POINT_TASK_COMPLETE } from '@neusym/contract-tasks';
import { POINT_ACTION_AUTHORIZE } from '@neusym/contract-tools';
import inprocBusEngine from '@neusym/engine-bus-inproc';
import memoryStoreEngine from '@neusym/engine-store-memory';
import type { EngineDefinition } from '@neusym/sdk';
import { bootKitInIsolation } from '@neusym/testkit';
import validatorsKit from '../src/index.js';

const engines = (): Map<string, EngineDefinition> =>
  new Map<string, EngineDefinition>([
    ['store', memoryStoreEngine],
    ['bus', inprocBusEngine],
  ]);

describe('@neusym/kit-validators (standalone isolation)', () => {
  it('enforces action.authorize invariants (args, goalRevision, opKey)', async () => {
    const h = await bootKitInIsolation(validatorsKit, { level: 'draft', engineDefinitions: engines() });
    try {
      const ctx = h.kernel.createContext({ tenantId: 'tenant-a' });

      const badArgs = await h.kernel.runGuards(POINT_ACTION_AUTHORIZE, ctx, {
        toolName: 'demo.read',
        effect: 'read',
        args: ['not-an-object'] as unknown as Record<string, unknown>,
      });
      assert.equal(badArgs.decision, 'deny');
      assert.equal(badArgs.code, 'VALIDATOR_INVALID_ARGS');

      const badRev = await h.kernel.runGuards(POINT_ACTION_AUTHORIZE, ctx, {
        toolName: 'demo.read',
        effect: 'read',
        args: {},
        goalRevision: 0,
      });
      assert.equal(badRev.decision, 'deny');
      assert.equal(badRev.code, 'VALIDATOR_INVALID_GOAL_REVISION');

      const badOpKey = await h.kernel.runGuards(POINT_ACTION_AUTHORIZE, ctx, {
        toolName: 'demo.read',
        effect: 'read',
        args: {},
        opKey: '   ',
      });
      assert.equal(badOpKey.decision, 'deny');
      assert.equal(badOpKey.code, 'VALIDATOR_INVALID_OP_KEY');

      const nanArg = await h.kernel.runGuards(POINT_ACTION_AUTHORIZE, ctx, {
        toolName: 'demo.read',
        effect: 'read',
        args: { count: Number.NaN },
      });
      assert.equal(nanArg.decision, 'deny');
      assert.equal(nanArg.code, 'VALIDATOR_NON_FINITE_ARGS');

      const ok = await h.kernel.runGuards(POINT_ACTION_AUTHORIZE, ctx, {
        toolName: 'demo.read',
        effect: 'read',
        args: { item: 'a' },
        goalRevision: 2,
        opKey: 'op-1',
      });
      assert.equal(ok.decision, 'allow');
    } finally {
      await h.stop();
    }
  });

  it('enforces task.complete and memory.admit invariants', async () => {
    const h = await bootKitInIsolation(validatorsKit, { level: 'draft', engineDefinitions: engines() });
    try {
      const ctx = h.kernel.createContext({ tenantId: 'tenant-a' });

      const empty = await h.kernel.runGuards(POINT_TASK_COMPLETE, ctx, {
        taskId: 't-1',
        output: '   ',
        evidenceIds: [],
      });
      assert.equal(empty.decision, 'deny');
      assert.equal(empty.code, 'VALIDATOR_EMPTY_COMPLETION');

      const dupEvidence = await h.kernel.runGuards(POINT_TASK_COMPLETE, ctx, {
        taskId: 't-1',
        output: 'done',
        evidenceIds: ['ev-1', 'ev-1'],
      });
      assert.equal(dupEvidence.decision, 'deny');
      assert.equal(dupEvidence.code, 'VALIDATOR_INVALID_EVIDENCE_IDS');

      const badMem = await h.kernel.runGuards(POINT_MEMORY_ADMIT, ctx, {
        claimId: 'c-1',
        source: 'run-1',
        content: '   ',
      });
      assert.equal(badMem.decision, 'deny');
      assert.equal(badMem.code, 'VALIDATOR_INVALID_MEMORY_CLAIM');

      const goodMem = await h.kernel.runGuards(POINT_MEMORY_ADMIT, ctx, {
        claimId: 'c-1',
        source: 'run-1',
        content: { fact: 'ok' },
      });
      assert.equal(goodMem.decision, 'allow');
    } finally {
      await h.stop();
    }
  });
});
