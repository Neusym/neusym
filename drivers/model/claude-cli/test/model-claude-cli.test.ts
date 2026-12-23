import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { buildModelContractCases, isModelError, type ModelRequest } from '@neusym/contract-model';
import type { RuntimeContext } from '@neusym/sdk';
import { cliEnv, createClaudeCliModel, replySchema, systemPrompt, transcript } from '../src/index.js';

const scratch = mkdtempSync(join(tmpdir(), 'neusym-claude-cli-test-'));
after(() => rmSync(scratch, { recursive: true, force: true }));

/**
 * A stand-in for the claude CLI: it saves its argv, stdin, cwd and environment to $FAKE_RECORD and
 * prints the messages and result $FAKE_MODE names, the way `claude -p --output-format stream-json` does.
 */
const FAKE = join(scratch, 'fake-claude.mjs');
writeFileSync(
  FAKE,
  `#!${process.execPath}
import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
let input = '';
process.stdin.on('data', (d) => (input += d));
process.stdin.on('end', () => {
  const argv = process.argv.slice(2);
  const at = argv.indexOf('--system-prompt-file');
  const system = at >= 0 ? readFileSync(argv[at + 1], 'utf8') : '';
  writeFileSync(process.env.FAKE_RECORD, JSON.stringify({ argv, input, cwd: process.cwd(), env: process.env, system }));
  const usage = { input_tokens: 10, cache_creation_input_tokens: 100, cache_read_input_tokens: 1000, output_tokens: 50 };
  const base = { type: 'result', subtype: 'success', is_error: false, total_cost_usd: 0.0123, usage, modelUsage: { 'claude-opus-5-5': {} } };
  const mode = process.env.FAKE_MODE;
  if (mode === 'tools') console.log(JSON.stringify({ ...base, structured_output: { kind: 'tool_calls', text: 'Reading it.', toolCalls: [{ toolName: 'read_item', args: { id: '42' } }, { toolName: 'not_offered', args: {} }] } }));
  else if (mode === 'answer') console.log(JSON.stringify({ ...base, structured_output: { kind: 'answer', text: 'Item 42 is fine.' } }));
  else if (mode === 'direct' || mode === 'direct-then-asked' || mode === 'direct-not-offered') {
    // The model calls tools itself; the CLI refuses each, and the model answers believing that.
    const say = (id, ...content) => console.log(JSON.stringify({ type: 'assistant', message: { id, content } }));
    const call = (name, input) => ({ type: 'tool_use', id: 'toolu_' + name, name, input });
    const refused = (name) => console.log(JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', is_error: true, content: '<tool_use_error>Error: No such tool available: ' + name + '</tool_use_error>' }] } }));
    console.log(JSON.stringify({ type: 'system', subtype: 'init', tools: ['StructuredOutput'] }));
    if (mode === 'direct-not-offered') {
      say('msg_1', call('Bash', { command: 'ls' }));
      refused('Bash');
    } else {
      say('msg_1', { type: 'text', text: 'Reading both.' });
      say('msg_1', call('read_item', { id: '42' }));
      refused('read_item');
      say('msg_1', call('read_item', { id: '43' }));
      refused('read_item');
      say('msg_2', call('read_item', { id: 'retry' }));
      refused('read_item');
    }
    const asked = { kind: 'tool_calls', toolCalls: [{ toolName: 'read_item', args: { id: 'asked' } }] };
    const gaveUp = { kind: 'answer', text: 'read_item is not available.', structured: { verdict: 'escalate' } };
    const reply = mode === 'direct-then-asked' ? asked : gaveUp;
    say('msg_3', call('StructuredOutput', reply));
    console.log(JSON.stringify({ ...base, structured_output: reply }));
  }
  else if (mode === 'crash-midway') {
    console.log(JSON.stringify({ type: 'system', subtype: 'init', tools: ['StructuredOutput'] }));
    process.stderr.write('lost the connection');
    process.exitCode = 1;
  }
  else if (mode === 'result-only') console.log(JSON.stringify({ ...base, result: '\`\`\`json\\n{"kind":"answer","text":"from result"}\\n\`\`\`' }));
  else if (mode === 'error') console.log(JSON.stringify({ ...base, subtype: 'error_during_execution', is_error: true, api_error_status: 429, result: 'Usage limit reached.' }));
  else if (mode === 'hang') setTimeout(() => {}, 60000);
  else if (mode === 'flood') process.stdout.write('x'.repeat(200 * 1024), () => process.exit(0));
  else if (mode === 'spawn-and-hang' || mode === 'ignore-term') {
    // Like a CLI running a helper process: both must stop when the call is stopped.
    if (mode === 'ignore-term') process.on('SIGTERM', () => {});
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    writeFileSync(process.env.FAKE_RECORD + '.pids', JSON.stringify([process.pid, child.pid]));
    setInterval(() => {}, 1000);
  }
  else { process.stderr.write('boom'); process.exit(3); }
});
`
);
chmodSync(FAKE, 0o755);

function ctx(): RuntimeContext {
  let n = 0;
  return {
    tenantId: 't1',
    traceId: 'tr-1',
    mode: 'live',
    level: 'review',
    nowMs: () => 1_767_225_600_000,
    nowIso: () => '2026-01-01T00:00:00.000Z',
    nextId: (p = 'id') => `${p}_${++n}`,
  };
}

function model(mode: string, extra: Record<string, string> = {}, timeoutMs?: number, maxOutputBytes?: number) {
  const record = join(scratch, `${mode}-${Math.random().toString(36).slice(2)}.json`);
  const m = createClaudeCliModel({
    command: FAKE,
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(maxOutputBytes !== undefined ? { maxOutputBytes } : {}),
    baseEnv: { PATH: process.env.PATH, HOME: process.env.HOME, FAKE_MODE: mode, FAKE_RECORD: record, ...extra },
    passEnv: ['FAKE_*'],
  });
  const seen = () => JSON.parse(readFileSync(record, 'utf8')) as { argv: string[]; input: string; cwd: string; env: Record<string, string>; system: string };
  // The stand-in writes the file with writeFileSync, so it can exist before it holds the list.
  const pids = async (): Promise<number[]> => {
    for (let i = 0; ; i++) {
      try {
        if (existsSync(`${record}.pids`)) return JSON.parse(readFileSync(`${record}.pids`, 'utf8')) as number[];
      } catch (err) {
        if (i >= 500) throw err;
      }
      if (i >= 500) throw new Error('the stand-in CLI never wrote its pids');
      await new Promise((r) => setTimeout(r, 20));
    }
  };
  return { m, seen, pids };
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function allDead(pids: readonly number[], withinMs: number): Promise<boolean> {
  for (let waited = 0; waited < withinMs && pids.some(isAlive); waited += 50) await new Promise((r) => setTimeout(r, 50));
  return !pids.some(isAlive);
}

const tools = [{ name: 'read_item', description: 'Reads an item.', inputSchema: { type: 'object', properties: { id: { type: 'string' } } } }];

describe('@neusym/driver-model-claude-cli (contract suite with a stand-in CLI)', () => {
  const cases = buildModelContractCases(() => ({ model: model('tools').m, ctx: ctx() }));
  for (const c of cases) it(c.name, () => c.run());
});

describe('@neusym/driver-model-claude-cli', () => {
  it('runs claude -p with its own tools, settings, MCP servers and sessions off, and maps tool calls', async () => {
    const { m, seen } = model('tools', { CLAUDECODE: '1', CLAUDE_CODE_ENTRYPOINT: 'cli', CLAUDE_CONFIG_DIR: '/cfg', CLAUDE_CODE_OAUTH_TOKEN: 'o', ANTHROPIC_API_KEY: 'sk-x', ANTHROPIC_AUTH_TOKEN: 't' });
    const request: ModelRequest = {
      messages: [
        { role: 'system', content: 'You build environments.' },
        { role: 'user', content: 'Inspect item 42' },
        { role: 'assistant', content: '', toolCalls: [{ id: 'c0', toolName: 'read_item', args: { id: '41' } }] },
        { role: 'tool', toolCallId: 'c0', name: 'read_item', content: '{"status":"ok"}' },
      ],
      tools,
    };
    const res = await m.propose(request, ctx());
    // A tool that was not offered is passed on, for the gateway to answer with UNKNOWN_TOOL.
    assert.deepEqual(res.toolCalls, [
      { id: 'call_1', toolName: 'read_item', args: { id: '42' } },
      { id: 'call_2', toolName: 'not_offered', args: {} },
    ]);
    assert.equal(res.finishReason, 'tool_calls');
    assert.equal(res.text, 'Reading it.');
    assert.deepEqual(res.usage, { inputTokens: 1110, outputTokens: 50, costUsd: 0.0123, cachedInputTokens: 1000 });
    assert.equal(res.modelId, 'claude-opus-5-5');
    const { argv, input, cwd, env } = seen();
    const seenSystem = () => seen().system;
    for (const flag of ['-p', '--no-session-persistence', '--strict-mcp-config']) assert.ok(argv.includes(flag), flag);
    assert.equal(argv[argv.indexOf('--tools') + 1], '');
    assert.equal(argv[argv.indexOf('--setting-sources') + 1], '');
    assert.equal(argv[argv.indexOf('--output-format') + 1], 'stream-json');
    assert.ok(argv.includes('--verbose'), 'print mode streams its messages only with --verbose');
    assert.equal(argv[argv.indexOf('--model') + 1], 'claude-opus-5-5');
    const promptFile = argv[argv.indexOf('--system-prompt-file') + 1]!;
    assert.ok(!argv.includes('--system-prompt'), 'the system prompt is not on the command line');
    assert.ok(!existsSync(promptFile), 'the prompt file is removed after the call');
    const system = seenSystem();
    assert.match(system, /^You build environments\./);
    assert.match(system, /## read_item\nReads an item\./);
    assert.deepEqual(JSON.parse(argv[argv.indexOf('--json-schema') + 1]!), replySchema(tools));
    assert.match(input, /### Person\nInspect item 42/);
    assert.match(input, /- read_item \(call c0\): \{"id":"41"\}/);
    assert.match(input, /### Result of read_item \(call c0\)\n\{"status":"ok"\}/);
    assert.ok(cwd.includes('neusym-claude-cli-'), 'runs in an empty folder of its own');
    assert.equal(env.CLAUDECODE, undefined);
    assert.equal(env.CLAUDE_CONFIG_DIR, '/cfg', 'where the login lives passes through');
    assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, 'o');
    assert.equal(env.CLAUDE_CODE_ENTRYPOINT, undefined);
    assert.equal(env.ANTHROPIC_API_KEY, undefined);
    assert.equal(env.ANTHROPIC_AUTH_TOKEN, undefined);
    assert.equal(env.CLAUDE_CODE_DISABLE_AUTO_MEMORY, '1');
    await m.close();
  });

  it('returns a final answer, and reads one from result text when there is no structured output', async () => {
    const a = model('answer');
    const res = await a.m.propose({ messages: [{ role: 'user', content: 'hi' }] }, ctx());
    assert.equal(res.text, 'Item 42 is fine.');
    assert.deepEqual(res.toolCalls, []);
    assert.equal(res.finishReason, 'stop');
    assert.deepEqual(JSON.parse(a.seen().argv[a.seen().argv.indexOf('--json-schema') + 1]!).properties.kind.enum, ['answer']);
    const b = model('result-only');
    assert.equal((await b.m.propose({ messages: [{ role: 'user', content: 'hi' }] }, ctx())).text, 'from result');
  });

  it('hands host tools the model called directly to the executor, instead of its answer that they are missing', async () => {
    const ask: ModelRequest = { messages: [{ role: 'user', content: 'Read 42 and 43' }], tools };
    const res = await model('direct').m.propose(ask, ctx());
    // The calls of the first message only: the retry was made believing the tool does not exist.
    assert.deepEqual(res.toolCalls, [
      { id: 'call_1', toolName: 'read_item', args: { id: '42' } },
      { id: 'call_2', toolName: 'read_item', args: { id: '43' } },
    ]);
    assert.equal(res.finishReason, 'tool_calls');
    assert.equal(res.text, undefined, 'the mistaken answer is dropped');
    assert.equal(res.structured, undefined, 'and so is its structured part');
    assert.deepEqual(res.usage, { inputTokens: 1110, outputTokens: 50, costUsd: 0.0123, cachedInputTokens: 1000 });

    // A model that then asked the right way is taken at its word.
    const asked = await model('direct-then-asked').m.propose(ask, ctx());
    assert.deepEqual(asked.toolCalls, [{ id: 'call_1', toolName: 'read_item', args: { id: 'asked' } }]);

    // A tool of the CLI's own is off on purpose, so the answer stands.
    const other = await model('direct-not-offered').m.propose(ask, ctx());
    assert.deepEqual(other.toolCalls, []);
    assert.equal(other.text, 'read_item is not available.');
    assert.equal(other.finishReason, 'stop');
  });

  it('passes effort and a per-call budget, and keeps API keys only when asked', async () => {
    const record = join(scratch, 'effort.json');
    const m = createClaudeCliModel({ command: FAKE, effort: 'high', maxBudgetUsdPerCall: 0.5, useApiKey: true, baseEnv: { PATH: process.env.PATH, FAKE_MODE: 'answer', FAKE_RECORD: record, ANTHROPIC_API_KEY: 'sk-x' }, passEnv: ['FAKE_MODE', 'FAKE_RECORD'] });
    await m.propose({ messages: [{ role: 'user', content: 'hi' }] }, ctx());
    const { argv, env } = JSON.parse(readFileSync(record, 'utf8')) as { argv: string[]; env: Record<string, string> };
    assert.equal(argv[argv.indexOf('--effort') + 1], 'high');
    assert.equal(argv[argv.indexOf('--max-budget-usd') + 1], '0.5');
    assert.equal(env.ANTHROPIC_API_KEY, 'sk-x');
    // The request's effort (an agent definition's) wins over the driver's default, up to max.
    for (const reasoningEffort of ['xhigh', 'max'] as const) {
      await m.propose({ messages: [{ role: 'user', content: 'hi' }], reasoningEffort }, ctx());
      const asked = (JSON.parse(readFileSync(record, 'utf8')) as { argv: string[] }).argv;
      assert.equal(asked[asked.indexOf('--effort') + 1], reasoningEffort);
    }
    assert.deepEqual(cliEnv({ PATH: '/bin', A: '1', CLAUDE_X: '2', ANTHROPIC_API_KEY: 'k' }, false), { PATH: '/bin', CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' });
  });

  it('passes the CLI only the host variables it needs, provider credentials only for the selected provider, and what passEnv names', () => {
    const host = {
      PATH: '/bin',
      HOME: '/home/op',
      LC_ALL: 'C.UTF-8',
      HTTPS_PROXY: 'http://proxy:3128',
      NO_PROXY: 'localhost',
      NODE_EXTRA_CA_CERTS: '/etc/ca.pem',
      ANTHROPIC_BASE_URL: 'https://gateway.example',
      CLAUDE_CODE_CLIENT_CERT: '/etc/client.pem',
      CLAUDE_CODE_ENTRYPOINT: 'cli',
      DATABASE_URL: 'postgres://secret',
      NODE_OPTIONS: '--require /tmp/hook.js',
      GITHUB_TOKEN: 'ghp_x',
      AWS_SECRET_ACCESS_KEY: 'aws-secret',
      GOOGLE_APPLICATION_CREDENTIALS: '/etc/gcp.json',
      MY_TEAM_FLAG: 'on',
      MAX_THINKING_TOKENS: '2048',
    };
    const plain = cliEnv(host, false);
    assert.deepEqual(Object.keys(plain).sort(), [
      'ANTHROPIC_BASE_URL',
      'CLAUDE_CODE_CLIENT_CERT',
      'CLAUDE_CODE_DISABLE_AUTO_MEMORY',
      'HOME',
      'HTTPS_PROXY',
      'LC_ALL',
      'NODE_EXTRA_CA_CERTS',
      'NO_PROXY',
      'PATH',
    ]);
    // Bedrock selected: the AWS credentials go too, the Google ones still do not.
    const bedrock = cliEnv({ ...host, CLAUDE_CODE_USE_BEDROCK: '1' }, false);
    assert.equal(bedrock.AWS_SECRET_ACCESS_KEY, 'aws-secret');
    assert.equal(bedrock.CLAUDE_CODE_USE_BEDROCK, '1');
    assert.equal(bedrock.GOOGLE_APPLICATION_CREDENTIALS, undefined);
    assert.equal(cliEnv({ ...host, CLAUDE_CODE_USE_BEDROCK: '0' }, false).AWS_SECRET_ACCESS_KEY, undefined);
    assert.equal(cliEnv({ ...host, CLAUDE_CODE_USE_VERTEX: '1' }, false).GOOGLE_APPLICATION_CREDENTIALS, '/etc/gcp.json');
    // passEnv adds exact names and prefixes.
    const extra = cliEnv(host, false, ['MAX_THINKING_TOKENS', 'MY_TEAM_*']);
    assert.equal(extra.MAX_THINKING_TOKENS, '2048');
    assert.equal(extra.MY_TEAM_FLAG, 'on');
    assert.equal(extra.DATABASE_URL, undefined);
  });

  it('reports CLI failures, crashes, a missing CLI and time-outs as errors', async () => {
    await assert.rejects(model('error').m.propose({ messages: [{ role: 'user', content: 'x' }] }, ctx()), /failed \(error_during_execution, status 429\): Usage limit reached\./);
    await assert.rejects(model('crash').m.propose({ messages: [{ role: 'user', content: 'x' }] }, ctx()), /exited with code 3: boom/);
    await assert.rejects(model('crash-midway').m.propose({ messages: [{ role: 'user', content: 'x' }] }, ctx()), /exited with code 1: lost the connection/);
    await assert.rejects(model('hang', {}, 1000).m.propose({ messages: [{ role: 'user', content: 'x' }] }, ctx()), /did not answer within 1000ms/);
    const missing = createClaudeCliModel({ command: join(scratch, 'no-such-cli'), baseEnv: {} });
    await assert.rejects(missing.propose({ messages: [{ role: 'user', content: 'x' }] }, ctx()), /Could not start the claude CLI/);
  });

  it('prices calls at the catalog list price of the model', async () => {
    const m = createClaudeCliModel({ command: FAKE });
    assert.deepEqual(await m.pricing(ctx()), { inputUsdPerToken: 4 / 1e6, outputUsdPerToken: 20 / 1e6, cachedInputUsdPerToken: 0.2 / 1e6 });
    assert.equal(await m.pricing(ctx(), 'opus'), undefined, 'an alias has no catalog price; use a full model id');
    assert.equal((await m.describeModel(ctx()))?.contextWindow, 1_000_000);
  });

  it('writes the conversation with one heading per turn', () => {
    const t = transcript({ messages: [{ role: 'system', content: 's' }, { role: 'user', content: 'u' }, { role: 'assistant', content: 'a' }] });
    assert.equal(t, '### Person\nu\n\n### You\na\n\nReply now through the structured output.');
  });

  it('stops a call that prints more than maxOutputBytes', async () => {
    await assert.rejects(
      model('flood', {}, undefined, 65_536).m.propose({ messages: [{ role: 'user', content: 'x' }] }, ctx()),
      /printed more than 65536 bytes/
    );
  });

  it('stops the CLI and the processes it started on time-out, with SIGKILL when it ignores SIGTERM', { skip: process.platform === 'win32' }, async () => {
    for (const mode of ['spawn-and-hang', 'ignore-term']) {
      // Long enough for the stand-in to start its helper even on a loaded machine.
      const { m, pids } = model(mode, {}, 3000);
      const call = m.propose({ messages: [{ role: 'user', content: 'x' }] }, ctx());
      const rejected = assert.rejects(call, /did not answer within 3000ms/);
      const started = await pids();
      await rejected;
      const dead = await allDead(started, 4_000);
      for (const pid of started) if (isAlive(pid)) process.kill(pid, 'SIGKILL');
      assert.ok(dead, `${mode}: a process outlived the stopped call`);
    }
  });

  it('close() stops calls still running and waits for their CLI to exit', { skip: process.platform === 'win32' }, async () => {
    const { m, pids } = model('ignore-term', {}, 60_000);
    const call = m.propose({ messages: [{ role: 'user', content: 'x' }] }, ctx());
    const started = await pids();
    const rejected = assert.rejects(call, /model driver is closing/);
    await m.close();
    await rejected;
    const dead = !started.some(isAlive);
    for (const pid of started) if (isAlive(pid)) process.kill(pid, 'SIGKILL');
    assert.ok(dead, 'a CLI process outlived close()');
  });

  it('fails with ModelError codes callers classify, and a failed call that spent tokens carries its usage', async () => {
    const failure = async (p: Promise<unknown>) => {
      try {
        await p;
      } catch (err) {
        assert.ok(isModelError(err), `not a ModelError: ${String(err)}`);
        return err;
      }
      assert.fail('the call did not fail');
    };
    const ask = { messages: [{ role: 'user' as const, content: 'x' }] };
    const limited = await failure(model('error').m.propose(ask, ctx()));
    assert.equal(limited.code, 'MODEL_RATE_LIMITED');
    assert.equal(limited.retryable, true);
    assert.equal(limited.statusCode, 429);
    assert.equal(limited.provider, 'anthropic');
    assert.equal(limited.usage?.costUsd, 0.0123);
    assert.equal(limited.usage?.inputTokens, 1110);
    assert.equal((await failure(model('crash').m.propose(ask, ctx()))).code, 'MODEL_CALL_FAILED');
    const late = await failure(model('hang', {}, 1000).m.propose(ask, ctx()));
    assert.equal(late.code, 'MODEL_TIMEOUT');
    assert.equal(late.retryable, true);
    assert.equal((await failure(model('flood', {}, undefined, 65_536).m.propose(ask, ctx()))).code, 'MODEL_INVALID_RESPONSE');
    const missing = createClaudeCliModel({ command: join(scratch, 'no-such-cli'), baseEnv: {} });
    assert.equal((await failure(missing.propose(ask, ctx()))).code, 'MODEL_UNAVAILABLE');
  });

  it('systemPrompt makes listed host tools explicitly available alongside responseSchema', () => {
    const promptWithTools = systemPrompt({
      messages: [{ role: 'system', content: 'Review the artifact.' }],
      tools,
      responseSchema: { type: 'object', properties: { verdict: { type: 'string' } } },
    });
    assert.match(promptWithTools, /# Available tools/);
    assert.match(promptWithTools, /StructuredOutput is the only tool you can call directly/);
    assert.match(promptWithTools, /only means the call had the wrong form/);
    assert.doesNotMatch(promptWithTools, /You have no tools of your own/);
    assert.match(promptWithTools, /Only after calling any needed tools/);

    const promptNoTools = systemPrompt({
      messages: [{ role: 'user', content: 'Hello' }],
    });
    assert.match(promptNoTools, /There are no tools in this session/);
    assert.doesNotMatch(promptNoTools, /# Available tools/);
  });
});
