import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { PLATFORM_LEVEL_POLICY } from '@neusym/contract-levels';
import { computeWorkspaceDigestLock, parseYaml } from '@neusym/loader';
import { BuilderAgent } from '../src/agent.js';
import { levelBaseline, loadKitCatalog } from '../src/catalog.js';
import { readDraft } from '../src/draft.js';
import { planDraft } from '../src/plan.js';
import { DraftSession } from '../src/session.js';
import type { ToolNote } from '../src/tools.js';

const ROOT = fileURLToPath(new URL('../../../..', import.meta.url));
const ENV = fileURLToPath(new URL('../../env', import.meta.url));
const catalog = loadKitCatalog(ROOT, [ROOT]);
const scratch = mkdtempSync(join(tmpdir(), 'neusym-build-agent-'));
after(() => rmSync(scratch, { recursive: true, force: true }));

/** The shipped builder environment with the scripted model the `test` profile binds, so no key is needed. */
function offlineEnv(): string {
  const ws = parseYaml(readFileSync(join(ENV, 'api', 'workspace.yaml'), 'utf8')) as Record<string, unknown>;
  delete ws.bindingOverrides;
  const dir = join(scratch, 'env');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'workspace.json'), JSON.stringify(ws));
  return dir;
}

type Turn = Record<string, unknown> | ((request: { messages: readonly { role: string; content: string }[] }) => Record<string, unknown>);
const call = (id: string, toolName: string, args: Record<string, unknown> = {}): Turn => ({ toolCalls: [{ id, toolName, args }], finishReason: 'tool_calls' });
const say = (text: string): Turn => ({ text, finishReason: 'stop' });

async function open(target: string, turns: Turn[]) {
  const session = new DraftSession(target, catalog, ROOT, { gitInit: false });
  const notes: ToolNote[] = [];
  const agent = await BuilderAgent.open({
    envDir: offlineEnv(),
    session,
    fallbackRoot: ROOT,
    env: {},
    // Opus 5.5's list price, so the budget's dollar cap applies as it would live.
    runtimeOverrides: { model: { turns, prices: { inputUsdPerToken: 4e-6, outputUsdPerToken: 20e-6 } } },
    onNote: (n) => notes.push(n),
  });
  return { session, agent, notes };
}

const review = levelBaseline(catalog, 'review', ['harness']).kits.map((k) => k.id);

describe('builder environments', () => {
  it('ship the same environment twice, apart from where the model answers from', async () => {
    const read = (name: string) => parseYaml(readFileSync(join(ENV, name, 'workspace.yaml'), 'utf8')) as Record<string, unknown>;
    const api = read('api');
    const sub = read('subscription');
    const model = (ws: Record<string, unknown>) => (ws.bindingOverrides as { model: { driver: string } }).model.driver;
    assert.equal(model(api), '@neusym/driver-model-ai-sdk');
    assert.equal(model(sub), '@neusym/driver-model-claude-cli');
    delete api.bindingOverrides;
    delete sub.bindingOverrides;
    assert.deepEqual(sub, api);
    for (const name of ['api', 'subscription']) {
      const plan = await planDraft(readDraft(join(ENV, name)), ROOT);
      assert.ok(plan.ok, `${name}: ${JSON.stringify(plan)}`);
    }
  });

  it('declare every kit and driver they boot, and the profiles package, in package.json', () => {
    // Installed, an environment under env/ resolves its packages from the builder's own
    // node_modules and those above it: npm puts them there only if package.json names them.
    const pkg = JSON.parse(readFileSync(join(ENV, '..', 'package.json'), 'utf8')) as Record<string, Record<string, string> | undefined>;
    const declared = new Set([...Object.keys(pkg.dependencies ?? {}), ...Object.keys(pkg.peerDependencies ?? {})]);
    const booted = new Set<string>();
    for (const name of ['api', 'subscription']) {
      // The lock lists exactly what a boot loads: each kit, each driver the plan selects, and the
      // contracts and libs those depend on (which come with them).
      const lock = computeWorkspaceDigestLock({ workspaceDir: join(ENV, name), levelPolicy: PLATFORM_LEVEL_POLICY, fallbackDirs: [ROOT] });
      for (const key of Object.keys(lock.packages)) {
        const pkgName = key.slice(0, key.lastIndexOf('@'));
        if (pkgName.startsWith('@neusym/kit-') || pkgName.startsWith('@neusym/driver-')) booted.add(pkgName);
      }
    }
    assert.ok(booted.has('@neusym/kit-harness') && booted.has('@neusym/driver-model-claude-cli') && booted.has('@neusym/driver-store-memory'));
    assert.deepEqual([...booted].filter((p) => !declared.has(p)).sort(), []);
    // Kits and drivers are peers: the builder never imports them, the loader finds them beside it.
    assert.deepEqual(Object.keys(pkg.peerDependencies ?? {}).sort(), [...booted].sort());
    assert.ok(declared.has('@neusym/profiles'), 'profile: test resolves @neusym/profiles');
  });
});

describe('builder agent', () => {
  it('writes a draft, fixes what plan refuses, and closes only after draft_plan passes', async () => {
    const target = join(scratch, 'support-bot');
    let refusalSeen = '';
    const { session, agent, notes } = await open(target, [
      call('c1', 'level_baseline', { level: 'review', executor: 'harness' }),
      call('c2', 'draft_write', { level: 'review', kits: review.filter((k) => k !== 'budget') }),
      // A failed plan comes back as an error and taints the run; draft_write must still be able to fix it.
      call('c3', 'draft_plan'),
      call('c4', 'draft_write', { level: 'review', kits: [...review, 'retrieval', 'search-keyword'] }),
      say('Done.'),
      (req) => {
        refusalSeen = req.messages.at(-1)?.content ?? '';
        // A function turn answers in full: the driver fills defaults only for object turns.
        return { modelId: 'scripted', ...(call('c5', 'draft_plan') as Record<string, unknown>), usage: { inputTokens: 10, outputTokens: 5, costUsd: 0.00014 } };
      },
      say('Level review: the bot only reads and answers. Added retrieval and search-keyword for document search. Grant: tenancy (systemStore).'),
    ]);
    try {
      const turn = await agent.send('A support bot that answers from our docs; it must not change anything.');
      assert.equal(turn.status, 'completed', JSON.stringify(turn));
      assert.match(turn.output ?? '', /Level review/);
      assert.match(refusalSeen, /plan-passes|draft_plan/, 'the refusal named the unmet criterion');
      assert.deepEqual(
        notes.map((n) => `${n.tool}:${n.ok}`),
        ['level_baseline:true', 'draft_write:false', 'draft_plan:false', 'draft_write:true', 'draft_plan:true']
      );
      const onDisk = readDraft(target);
      assert.ok(onDisk.kits.includes('@neusym/kit-retrieval@0.1.0'));
      assert.deepEqual(onDisk.grants.systemStore, ['tenancy']);
      assert.equal((await planDraft(onDisk, ROOT)).ok, true);
      assert.equal(session.plan?.ok, true);
    } finally {
      await agent.close();
    }
  });

  it('refuses to close a build turn whose draft never passed the plan', async () => {
    const target = join(scratch, 'never-planned');
    const { agent } = await open(target, [
      call('c1', 'draft_write', { level: 'review', kits: ['harness'] }),
      say('Done.'),
      say('Done, really.'),
      say('Still done.'),
    ]);
    try {
      const turn = await agent.send('Anything.');
      assert.notEqual(turn.status, 'completed');
      assert.equal(turn.haltCode, 'TASK_CRITERIA_UNMET', JSON.stringify(turn));
      // What it answered is still told, to the person and to its next turn.
      assert.equal(turn.output, undefined);
      assert.match(turn.refusedAnswer ?? '', /^(Done|Done, really|Still done)\.$/);
      assert.ok(agent.compose('next').includes(`You: (${turn.status}: TASK_CRITERIA_UNMET) ${turn.refusedAnswer}`), agent.compose('next'));
    } finally {
      await agent.close();
    }
  });

  it('answers a ? question with read tools only and leaves the draft alone', async () => {
    const target = join(scratch, 'question');
    const { agent, notes } = await open(target, [
      call('c1', 'kit_describe', { id: 'budget' }),
      call('c2', 'draft_write', { level: 'commit', kits: ['approvals'] }),
      say('budget caps spend, tokens and steps before each model step and tool call.'),
    ]);
    try {
      const turn = await agent.send('? what does budget do');
      assert.equal(turn.status, 'completed', JSON.stringify(turn));
      assert.deepEqual(notes.map((n) => n.tool), ['kit_describe'], 'draft_write never ran for the advisor');
      assert.equal(readDraft(target).existed, false);
      assert.match(agent.compose('next'), /Person: \? what does budget do\nYou: budget caps spend/);
    } finally {
      await agent.close();
    }
  });
});
