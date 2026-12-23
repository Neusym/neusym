import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';
import { PLATFORM_LEVEL_POLICY, PLATFORM_LEVEL_RULES } from '@neusym/contract-levels';
import { TASKS_PORT, type TasksPort } from '@neusym/contract-tasks';
import { TOOLS_PORT, type ToolDefinition, type ToolsPort } from '@neusym/contract-tools';
import { createDemoTools } from '@neusym/example-connector-demo';
import { bootKernel } from '@neusym/kernel';
import { loadDriversFromProfile, loadKitDefinition, loadProfileBySpec, loadWorkspaceConfig } from '@neusym/loader';
import { FakeClock, SeqIdGenerator } from '@neusym/testkit';
import type { ScriptedTurn } from '@neusym/driver-model-scripted';
import { altTasksKit } from './alt-tasks-kit.js';

const dir = resolve(import.meta.dirname, '../../../examples/demo-product/status-report');
const workspace = loadWorkspaceConfig(dir);
const inspect = (itemId = 'item-1', id = 'lookup') => ({
  toolCalls: [{ id, toolName: 'demo_inspect', args: { itemId } }],
});

async function report(options: {
  turns?: ScriptedTurn[];
  fetchFn?: typeof fetch;
  alternateTasks?: boolean;
  tool?: ToolDefinition;
  clock?: FakeClock;
  prompt?: string;
  /** The guard's verdicts are what most cases check, so one refusal ends their run. */
  maxCompletionRetries?: number;
}) {
  const kits = await Promise.all(workspace.kits.map((spec) => loadKitDefinition(spec, dir)));
  const profile = loadProfileBySpec(workspace.profile, dir);
  const clock = options.clock ?? new FakeClock();
  const ids = new SeqIdGenerator();
  const installed = kits.map((kit) => options.alternateTasks && kit.manifest.provides.includes(TASKS_PORT) ? altTasksKit : kit);
  const loaded = await loadDriversFromProfile({
    profile, level: workspace.level, levelPolicy: PLATFORM_LEVEL_POLICY, fromDir: dir,
    kits: installed.map((kit) => kit.manifest), clock, ids,
    ...(options.fetchFn ? { bindingOverrides: { model: {
      driver: '@neusym/driver-model-openai-compat', config: { defaultModel: 'fixture-model', baseUrl: 'https://fixture.invalid/v1' },
    } } } : {}),
    runtimeOverrides: { model: options.fetchFn ? { fetchFn: options.fetchFn } : { turns: options.turns }, vault: { env: {} } },
  });
  const kernel = await bootKernel({
    level: workspace.level, levelRules: PLATFORM_LEVEL_RULES, profile, clock, ids, kits: installed,
    drivers: loaded.drivers, driverOrder: loaded.orderedPorts, grants: workspace.grants,
    kitConfigs: { ...workspace.kitConfigs, harness: { maxCompletionRetries: options.maxCompletionRetries ?? 0 } },
  });
  try {
    kernel.requirePort<ToolsPort>(TOOLS_PORT).registerTool(options.tool ?? createDemoTools()[0]!);
    const tasks = kernel.requirePort<TasksPort>(TASKS_PORT);
    const ctx = kernel.createContext({ tenantId: 'demo' });
    const task = await tasks.createTask(ctx, { prompt: options.prompt ?? 'Inspect item-1' });
    const done = await tasks.runTask(ctx, task.id);
    const run = await tasks.getRun(ctx, done.activeRunId!);
    return { task: done, observations: run!.checkpoint.observations };
  } finally {
    await kernel.stop();
  }
}

/** Exercises the real HTTP adapter and its tool-call decoding with an offline provider response. */
function wireReply(finalText: string): typeof fetch {
  return async (_url, init) => {
    const request = JSON.parse(String(init?.body)) as { messages: { role: string; content: string }[] };
    const observed = request.messages.find((message) => message.role === 'tool');
    if (observed) assert.equal(JSON.parse(observed.content).data.status, 'healthy');
    const message = observed ? { content: finalText } : {
      content: null, tool_calls: [{ id: 'lookup', type: 'function',
        function: { name: 'demo_inspect', arguments: JSON.stringify({ itemId: 'item-1' }) } }],
    };
    return Response.json({ model: 'fixture-model', choices: [{ message, finish_reason: observed ? 'stop' : 'tool_calls' }] });
  };
}

describe('verified item status', () => {
  for (const model of ['scripted', 'openai-compat']) {
    for (const alternateTasks of [false, true]) {
      it(`accepts agreement and refuses contradiction with ${model} and ${alternateTasks ? 'alternative' : 'standard'} tasks`, async () => {
        for (const status of ['healthy', 'offline']) {
          const text = `item-1 is ${status}.`;
          const backend = model === 'scripted' ? { turns: [inspect(), { text }] } : { fetchFn: wireReply(text) };
          const { task, observations } = await report({ ...backend, alternateTasks });
          assert.deepEqual(observations?.[0]?.evidence, { itemId: 'item-1', status: 'healthy' });
          if (status === 'healthy') {
            assert.equal(task.status, 'completed');
            assert.equal(task.output, text);
          } else {
            assert.equal(task.status, 'failed');
            assert.equal(task.haltCode, 'STATUS_CONTRADICTED');
            assert.equal(task.output, undefined);
          }
        }
      });
    }
  }

  it('lets the model correct a refused answer, and keeps the last one of a model that does not', async () => {
    const run = (name: string) =>
      report({ turns: JSON.parse(readFileSync(resolve(dir, 'turns', `${name}.json`), 'utf8')) as ScriptedTurn[], maxCompletionRetries: 2 });
    const { task: corrected } = await run('corrected');
    assert.deepEqual([corrected.status, corrected.output, corrected.refusedAnswer], ['completed', 'item-1 is healthy.', undefined]);
    const { task: wrong } = await run('contradicting');
    assert.deepEqual([wrong.status, wrong.haltCode, wrong.output], ['failed', 'STATUS_CONTRADICTED', undefined]);
    assert.equal(wrong.refusedAnswer?.output, 'item-1 is offline.');
  });

  it('accepts a different observed status and refuses evidence for another item', async () => {
    const tool = createDemoTools({ items: { 'item-1': { status: 'offline', summary: 'Under maintenance' } } })[0]!;
    const real = await report({ tool, turns: [inspect(), { text: 'item-1 is offline.' }] });
    assert.equal(real.task.status, 'completed');
    const other = await report({ turns: [inspect('item-2'), { text: 'item-1 is not_found.' }] });
    assert.equal(other.task.haltCode, 'STATUS_CONTRADICTED');
  });

  it('refuses absent, untrusted, and expired evidence even when the answer is correct', async () => {
    const text = 'item-1 is healthy.';
    const missing = await report({ turns: [{ text }] });
    assert.equal(missing.task.haltCode, 'STATUS_UNVERIFIED');
    const original = createDemoTools()[0]!;
    const tool: ToolDefinition = { ...original, async execute(args, env) {
      return { ...await original.execute(args, env), untrusted: true };
    } };
    const untrusted = await report({ tool, turns: [inspect(), { text }] });
    assert.equal(untrusted.observations?.[0]?.evidence, undefined);
    assert.equal(untrusted.task.haltCode, 'STATUS_UNVERIFIED');

    const clock = new FakeClock();
    const expired = await report({ clock, turns: [inspect(), () => {
      clock.advance(60_001);
      return { text, modelId: 'offline', toolCalls: [], finishReason: 'stop', usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 } };
    }] });
    assert.equal(expired.task.haltCode, 'STATUS_UNVERIFIED');
  });

  it('requires the latest inspection and a unique call id', async () => {
    const original = createDemoTools()[0]!;
    let reads = 0;
    const tool: ToolDefinition = {
      ...original,
      async execute(args, env) {
        if (++reads === 2) throw new Error('Source unavailable');
        return original.execute(args, env);
      },
    };
    const text = 'item-1 is healthy.';
    const latestFailed = await report({ tool, turns: [inspect(), inspect('item-1', 'retry'), { text }] });
    assert.equal(latestFailed.task.haltCode, 'STATUS_UNVERIFIED');
    const duplicate = await report({ turns: [inspect(), inspect(), { text }] });
    assert.equal(duplicate.task.haltCode, 'STATUS_UNVERIFIED');
  });

  it('checks all released claims and refuses additional or contradictory content', async () => {
    const extra = await report({ turns: [inspect(), { text: 'item-1 is healthy. It is offline.' }] });
    assert.equal(extra.task.haltCode, 'STATUS_REPORT_INVALID');
    const inconsistent = await report({ turns: [inspect(), { text: 'item-1 is offline.', structured: { itemId: 'item-1', status: 'healthy' } }] });
    assert.equal(inconsistent.task.haltCode, 'STATUS_REPORT_INVALID');
    assert.equal(inconsistent.task.structuredOutput, undefined);
    const structured = await report({ turns: [inspect(), { structured: { itemId: 'item-1', status: 'healthy' } }] });
    assert.equal(structured.task.status, 'completed');
  });
});
