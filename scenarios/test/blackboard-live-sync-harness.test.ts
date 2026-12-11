import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  BLACKBOARD_ACQUIRE_TOOL,
  BLACKBOARD_LIST_TOOL,
  BLACKBOARD_PORT,
  type BlackboardPort,
} from '@neusym/contract-blackboard';
import { PLATFORM_LEVEL_RULES } from '@neusym/contract-levels';
import { TASKS_PORT, type TasksPort } from '@neusym/contract-tasks';
import memoryBlobsDriver from '@neusym/driver-blobs-memory';
import inprocBusDriver from '@neusym/driver-bus-inproc';
import scriptedModelDriver, { type ScriptedModel } from '@neusym/driver-model-scripted';
import memoryQueueDriver from '@neusym/driver-queue-memory';
import memoryStoreDriver from '@neusym/driver-store-memory';
import memoryTelemetryDriver from '@neusym/driver-telemetry-memory';
import envVaultDriver from '@neusym/driver-vault-env';
import blackboardKit from '@neusym/kit-blackboard';
import budgetKit from '@neusym/kit-budget';
import harnessKit from '@neusym/kit-harness';
import injectionGuardKit from '@neusym/kit-injection-guard';
import intakeKit from '@neusym/kit-intake';
import secretsKit from '@neusym/kit-secrets';
import tasksKit from '@neusym/kit-tasks';
import tenancyKit from '@neusym/kit-tenancy';
import toolGatewayKit from '@neusym/kit-tool-gateway';
import type { DriverDefinition } from '@neusym/sdk';
import { createBaseplateHarness } from '@neusym/testkit';

const CONTRACT_TEXT = 'orders API is frozen';
const TAINTED_CONTRACT_TEXT = 'billing API copied from a model-written plan';
const PEER_NOTE_TEXT = 'peer note: orders endpoint allows 50 rps';
const OTHER_SCOPE_TEXT = 'note on a scope the run does not lease';

describe('blackboard live sync reaches a harness run that leases a scope mid-run', () => {
  it('delivers the frozen contracts and peer notes of a scope leased at step 0 on step 1, once, through context.delta, trusting only a contract the system froze from clean context', async () => {
    const h = await createBaseplateHarness({
      level: 'review',
      kits: [
        tenancyKit,
        secretsKit,
        injectionGuardKit,
        budgetKit,
        toolGatewayKit,
        tasksKit,
        intakeKit,
        harnessKit,
        blackboardKit,
      ],
      driverDefinitions: new Map<string, DriverDefinition>([
        ['store', memoryStoreDriver],
        ['bus', inprocBusDriver],
        ['queue', memoryQueueDriver],
        ['blobs', memoryBlobsDriver],
        ['vault', envVaultDriver],
        ['model', scriptedModelDriver],
        ['telemetry', memoryTelemetryDriver],
      ]),
      levelRules: PLATFORM_LEVEL_RULES,
      grants: { systemStore: ['tenancy'] },
      kitConfigs: { harness: { enableContextDelta: true } },
      runtimeOverrides: { vault: { env: {} }, model: { turns: [] } },
    });

    try {
      const ctx = h.kernel.createContext({ tenantId: 't-bb-delta', actorId: 'ops-1' });
      const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);
      const blackboard = h.kernel.requirePort<BlackboardPort>(BLACKBOARD_PORT);
      const model = h.kernel.requirePort<ScriptedModel>('model@1');
      const peer = h.kernel.createContext({
        tenantId: 't-bb-delta',
        actorId: 'peer',
        runId: 'run-peer',
        taskId: 'task-peer',
      });

      await blackboard.publishContract(ctx, {
        resourceScope: 'repo',
        contractKey: 'orders-api',
        boundPaths: ['src/api/orders.ts'],
        summary: CONTRACT_TEXT,
        schemaOrSignature: { createOrder: '(input: OrderInput) => Order' },
        freeze: true,
        authorKind: 'system',
      });
      // Frozen by the system too, but from tainted context (a plan a model wrote).
      await blackboard.publishContract(ctx, {
        resourceScope: 'repo',
        contractKey: 'billing-api',
        boundPaths: ['src/api/billing.ts'],
        summary: TAINTED_CONTRACT_TEXT,
        schemaOrSignature: { charge: '(input: ChargeInput) => Receipt' },
        freeze: true,
        authorKind: 'system',
        tainted: true,
      });
      await blackboard.putNote(peer, {
        resourceScope: 'repo',
        key: 'orders-rate',
        kind: 'constraint',
        data: { text: PEER_NOTE_TEXT },
      });
      await blackboard.putNote(peer, {
        resourceScope: 'elsewhere',
        key: 'other-scope',
        kind: 'discovery',
        data: { text: OTHER_SCOPE_TEXT },
      });

      model.enqueue(
        { toolCalls: [{ id: 'a1', toolName: BLACKBOARD_ACQUIRE_TOOL, args: { resourceScope: 'repo', paths: ['src/alpha.ts'] } }] },
        { toolCalls: [{ id: 'l1', toolName: BLACKBOARD_LIST_TOOL, args: { resourceScope: 'repo' } }] },
        { text: 'Done.' }
      );
      const task = await tasks.createTask(ctx, { prompt: 'Change src/alpha.ts' });
      const done = await tasks.runTask(ctx, task.id);
      assert.equal(done.status, 'completed', `${done.haltCode}: ${done.haltReason}`);

      const calls = model.getCalls();
      assert.equal(calls.length, 3);
      const [step0, step1, step2] = calls.map((c) => c.request.messages);
      const count = (msgs: typeof step0, text: string) => msgs!.filter((m) => m.content.includes(text)).length;

      // Step 0 ran before the lease: the board had nothing for it.
      assert.equal(count(step0, CONTRACT_TEXT), 0);
      assert.equal(count(step0, PEER_NOTE_TEXT), 0);

      // Step 1 gets the leased scope's contracts and peer note, appended after step 0's messages,
      // which stay where they were, through the context.build filters. injection-guard (the taint
      // phase every review-or-higher level requires) trusts only the system, user and policy
      // sources: the contract the system froze from clean context comes as `policy` and stays
      // trusted; the one frozen from tainted context and the peer's note are reference data.
      for (let i = 0; i < step0!.length; i++) assert.deepEqual(step1![i], step0![i]);
      const trusted = step1!.find((m) => m.content.includes(CONTRACT_TEXT));
      assert.equal(trusted?.role, 'system');
      assert.ok(trusted?.content.startsWith('[context:blackboard.live_sync:policy]'), String(trusted?.content));
      for (const text of [TAINTED_CONTRACT_TEXT, PEER_NOTE_TEXT]) {
        const msg = step1!.find((m) => m.content.includes(text));
        assert.equal(msg?.role, 'user');
        assert.ok(msg?.content.startsWith('[untrusted context:blackboard.live_sync:blackboard]'), String(msg?.content));
      }
      assert.equal(count(step1, CONTRACT_TEXT), 1);
      assert.equal(count(step1, TAINTED_CONTRACT_TEXT), 1);
      assert.equal(count(step1, PEER_NOTE_TEXT), 1);

      // Seen items are not sent again, and a scope the run does not lease never reaches it.
      assert.equal(count(step2, CONTRACT_TEXT), 1);
      assert.equal(count(step2, TAINTED_CONTRACT_TEXT), 1);
      assert.equal(count(step2, PEER_NOTE_TEXT), 1);
      for (const msgs of [step0, step1, step2]) assert.equal(count(msgs, OTHER_SCOPE_TEXT), 0);
    } finally {
      await h.stop();
    }
  });
});
