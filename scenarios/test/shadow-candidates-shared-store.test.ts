import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { CONSTRAINTS_PORT, type ConstraintsPort } from '@neusym/contract-constraints';
import { EVALS_PORT, type EvalsPort } from '@neusym/contract-evals';
import { SKILLS_PORT, type SkillsPort } from '@neusym/contract-skills';
import { TASKS_PORT, type TasksPort } from '@neusym/contract-tasks';
import inprocBusDriver from '@neusym/driver-bus-inproc';
import scriptedModelDriver, { type ScriptedModel } from '@neusym/driver-model-scripted';
import memoryStoreDriver from '@neusym/driver-store-memory';
import envVaultDriver from '@neusym/driver-vault-env';
import budgetKit from '@neusym/kit-budget';
import constraintsKit from '@neusym/kit-constraints';
import evalsKit from '@neusym/kit-evals';
import harnessKit from '@neusym/kit-harness';
import injectionGuardKit from '@neusym/kit-injection-guard';
import secretsKit from '@neusym/kit-secrets';
import skillsKit from '@neusym/kit-skills';
import tasksKit from '@neusym/kit-tasks';
import tenancyKit from '@neusym/kit-tenancy';
import toolGatewayKit from '@neusym/kit-tool-gateway';
import type { DriverDefinition, StoreSlot } from '@neusym/sdk';
import { createBaseplateHarness, SeqIdGenerator, type BaseplateHarness } from '@neusym/testkit';

/** One process of a deployment: its own kernel, ids and model, over `store` when given (a second replica). */
function boot(store?: StoreSlot): Promise<BaseplateHarness> {
  return createBaseplateHarness({
    level: 'review',
    ids: new SeqIdGenerator({ namespace: store ? 'b' : 'a' }),
    kits: [
      tenancyKit,
      secretsKit,
      injectionGuardKit,
      budgetKit,
      toolGatewayKit,
      tasksKit,
      harnessKit,
      evalsKit,
      skillsKit,
      constraintsKit,
    ],
    driverDefinitions: new Map<string, DriverDefinition>([
      ['store', store ? { ...memoryStoreDriver, create: () => store } : memoryStoreDriver],
      ['bus', inprocBusDriver],
      ['vault', envVaultDriver],
      ['model', scriptedModelDriver],
    ]),
    grants: { systemStore: ['tenancy'] },
    runtimeOverrides: { vault: { env: {} }, model: { turns: [] } },
  });
}

describe('Shadow candidates on two processes sharing one store', () => {
  it('an eval bundle replays every candidate (two skills and a constraint set), and work under the replay trace on another process sees the same ones', async () => {
    const procA = await boot();
    const procB = await boot(procA.store);
    try {
      const ctx = procA.kernel.createContext({ tenantId: 't1', actorId: 'ops-1' });
      const skills = procA.kernel.requirePort<SkillsPort>(SKILLS_PORT);
      const constraints = procA.kernel.requirePort<ConstraintsPort>(CONSTRAINTS_PORT);
      const evals = procA.kernel.requirePort<EvalsPort>(EVALS_PORT);
      const tasksA = procA.kernel.requirePort<TasksPort>(TASKS_PORT);
      const modelA = procA.kernel.requirePort<ScriptedModel>('model@1');

      const skill = (name: string, v: string) =>
        skills.registerSkill(ctx, { name, workKind: 'support', title: name, instructions: `${name} playbook ${v}.` });
      const [refundV1, triageV1] = [await skill('refund', 'v1'), await skill('triage', 'v1')];
      await skills.setActiveSkill(ctx, { skillVersionId: refundV1.id });
      await skills.setActiveSkill(ctx, { skillVersionId: triageV1.id });
      const [refundV2, triageV2] = [await skill('refund', 'v2'), await skill('triage', 'v2')];
      const rules = (v: string) =>
        constraints.registerConstraintSet(ctx, { name: 'core', entries: [{ id: `core-${v}`, kind: 'always', rule: `Cite the ticket id ${v}.` }] });
      await constraints.setActiveConstraintSet(ctx, { constraintSetVersionId: (await rules('v1')).id });
      const coreV2 = await rules('v2');
      const bundleTargets = [
        { kind: 'skill' as const, id: refundV2.id },
        { kind: 'skill' as const, id: triageV2.id },
        { kind: 'constraint_set' as const, id: coreV2.id },
      ];
      const sawCandidates = (call: { request: { messages: readonly unknown[] } } | undefined): void => {
        assert.ok(call, 'the model was called');
        const text = JSON.stringify(call.request.messages);
        for (const v2 of ['refund playbook v2.', 'triage playbook v2.', 'Cite the ticket id v2.']) {
          assert.ok(text.includes(v2), `the call saw "${v2}"`);
        }
        for (const v1 of ['refund playbook v1.', 'triage playbook v1.', 'Cite the ticket id v1.']) {
          assert.ok(!text.includes(v1), `the call did not see "${v1}"`);
        }
      };

      // A live run, captured as a case and replayed with the whole bundle.
      modelA.enqueue({ text: 'Ticket 7 refunded.' });
      const live = await tasksA.createTask(ctx, { prompt: 'Refund ticket 7' });
      await tasksA.runTask(ctx, live.id);
      await evals.captureCase(ctx, { suite: 'support', taskId: live.id, expect: { outputIncludes: ['refunded'] } });
      modelA.enqueue({ text: 'Ticket 7 refunded.' });
      const report = await evals.runSuite(ctx, 'support', { bundleTargets });
      assert.equal(report.passRate, 1);
      sawCandidates(modelA.getCalls().find((c) => c.traceId.endsWith(`:eval:${report.id}`)));
      // The run cleared what it bound: nothing is left for its trace.
      for (const collection of ['skill_packages', 'constraint_sets']) {
        assert.deepEqual(await procA.store.query('t1', collection, { index: 'by_kind', values: ['shadow'] }), []);
      }

      // The bundle bound for a replay trace (as an eval run does), and a task of that trace run by
      // the other process (as a worker picks up a queued replay task): it sees the same candidates.
      const shadowA = procA.kernel.createContext({ tenantId: 't1', actorId: 'ops-1', traceId: 'tr-1:eval:run-9', mode: 'shadow' });
      await skills.setShadowSkillOverride!(shadowA, refundV2.id);
      await skills.setShadowSkillOverride!(shadowA, triageV2.id);
      await constraints.setShadowConstraintSetOverride!(shadowA, coreV2.id);
      const shadowB = procB.kernel.createContext({ tenantId: 't1', actorId: 'ops-1', traceId: 'tr-1:eval:run-9', mode: 'shadow' });
      const tasksB = procB.kernel.requirePort<TasksPort>(TASKS_PORT);
      const modelB = procB.kernel.requirePort<ScriptedModel>('model@1');
      modelB.enqueue({ text: 'Ticket 8 refunded.' });
      const replayTask = await tasksB.createTask(shadowB, { prompt: 'Refund ticket 8' });
      assert.equal((await tasksB.runTask(shadowB, replayTask.id)).status, 'completed');
      sawCandidates(modelB.getCalls().at(-1));
    } finally {
      await procB.stop();
      await procA.stop();
    }
  });
});
