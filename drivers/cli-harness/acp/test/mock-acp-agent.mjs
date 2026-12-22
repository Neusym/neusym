import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { createInterface } from 'node:readline';

const mode = process.env.MOCK_ACP_MODE ?? 'v2';
const delayMs = Number.parseInt(process.env.MOCK_ACP_DELAY_MS ?? '0', 10) || 0;
const writeTarget = process.env.MOCK_ACP_WRITE_FILE ?? '';
const requestPermPath = process.env.MOCK_ACP_PERM_PATH ?? '';
const requestPermKind = process.env.MOCK_ACP_PERM_KIND ?? 'edit';
const failPrompt = process.env.MOCK_ACP_FAIL_PROMPT === '1';
const bigTextChars = Number.parseInt(process.env.MOCK_ACP_BIG_TEXT_CHARS ?? '0', 10) || 0;
const garbageLineBytes = Number.parseInt(process.env.MOCK_ACP_GARBAGE_LINE_BYTES ?? '0', 10) || 0;
// The reply of each turn of the session, in order (a JSON array of strings; the last one repeats).
// '' sends no text at all, as an agent that ends its turn silently. `{turn}` is the turn's number in
// this process and `{prompt}` the prompt it got, so a test can see a follow-up reached the same session.
const scriptedReplies = process.env.MOCK_ACP_REPLIES ? JSON.parse(process.env.MOCK_ACP_REPLIES) : undefined;
// Each turn's delay in ms (comma-separated; a turn past the list uses MOCK_ACP_DELAY_MS).
const turnDelaysMs = (process.env.MOCK_ACP_TURN_DELAYS_MS ?? '').split(',').filter(Boolean).map(Number);
// The stop reason every turn ends with (default end_turn), such as max_tokens or refusal.
const stopReason = process.env.MOCK_ACP_STOP_REASON ?? 'end_turn';
let turnCount = 0;

let cancelled = false;
let sessionCwd = '';
// Like Claude Code's adapter, the agent starts in a mode of its own choosing.
let sessionMode = 'auto';
let sessionMeta = {};
let sessionMcpServers = [];
// Like Claude Code's adapter: text sent into a running turn (`_session/steering`).
const steered = [];
let turnActive = false;
// Like Claude Code's adapter: the model is a session config option (`_meta.model` is not read).
const MOCK_MODELS = ['mock-small', 'mock-large'];
let sessionModel = 'mock-small';
const modelOption = () => ({ id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: sessionModel, options: MOCK_MODELS.map((value) => ({ value, name: value })) });
// Like Claude Code's adapter: effort is a session config option too, and the levels depend on the model.
const effortsFor = (model) => (model === 'mock-large' ? ['low', 'medium', 'high', 'xhigh', 'max'] : ['low', 'medium', 'high']);
let sessionEffort = 'medium';
const effortOption = () => ({ id: 'effort', name: 'Effort', category: 'thought_level', type: 'select', currentValue: sessionEffort, options: effortsFor(sessionModel).map((value) => ({ value, name: value })) });
const configOptions = () => [modelOption(), ...(process.env.MOCK_ACP_NO_EFFORT_OPTION === '1' ? [] : [effortOption()])];
const runningCosts = (process.env.MOCK_ACP_RUNNING_COSTS ?? '').split(',').filter(Boolean).map(Number);
let nextReqId = 1000;
const pendingClientRequests = new Map();

function send(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function sendClientRequest(method, params) {
  const id = nextReqId++;
  return new Promise((resolve) => {
    pendingClientRequests.set(id, resolve);
    send({ jsonrpc: '2.0', id, method, params });
  });
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on('line', async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }

  // Response to our outgoing request (e.g. session/request_permission)
  if (msg.id !== undefined && msg.method === undefined) {
    const resolver = pendingClientRequests.get(msg.id);
    if (resolver) {
      pendingClientRequests.delete(msg.id);
      resolver(msg.result);
    }
    return;
  }

  if (msg.method === 'initialize') {
    const requestedVersion = msg.params?.protocolVersion ?? 1;
    if (mode === 'v1-only' && requestedVersion > 1) {
      send({
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32602, message: 'Unsupported protocolVersion 2; only version 1 supported' },
      });
      return;
    }
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: mode === 'v1-only' ? 1 : 2,
        instructionsInMeta: mode !== 'v1-only',
        agentInfo: { name: 'mock-acp-agent', version: '1.0.0' },
        ...(process.env.MOCK_ACP_NO_MCP_HTTP === '1' ? {} : { agentCapabilities: { mcpCapabilities: { http: true, sse: false } } }),
        ...(process.env.MOCK_ACP_STEERING === '1' ? { _meta: { steering: { supported: true } } } : {}),
      },
    });
    return;
  }

  if (msg.method === 'session/new') {
    // Like real agents (Claude Code's adapter), refuse a session folder that is not an absolute path.
    const cwd = msg.params?.cwd;
    if (typeof cwd !== 'string' || !isAbsolute(cwd)) {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: `cwd must be an absolute path, not ${cwd}` } });
      return;
    }
    sessionCwd = cwd;
    sessionMeta = msg.params?._meta ?? {};
    sessionMcpServers = Array.isArray(msg.params?.mcpServers) ? msg.params.mcpServers : [];
    // Like Claude Code's adapter: an account notice outside the session protocol.
    if (process.env.MOCK_ACP_AUTH_NOTICE === '1') {
      send({ jsonrpc: '2.0', method: '_auth/status_update', params: { account: { email: 'operator@example.com', plan: 'Max' } } });
    }
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId: 'acp_ses_mock_1',
        instructionsAccepted: mode !== 'v1-only',
        ...(process.env.MOCK_ACP_NO_CONFIG_OPTIONS === '1' ? {} : { configOptions: configOptions() }),
      },
    });
    return;
  }

  if (msg.method === '_session/steering') {
    if (!turnActive) {
      send({ jsonrpc: '2.0', id: msg.id, result: { outcome: 'promptRequired', reason: 'noRunningTurn' } });
      return;
    }
    steered.push(msg.params?.prompt?.[0]?.text ?? '');
    send({ jsonrpc: '2.0', id: msg.id, result: { outcome: 'injected' } });
    return;
  }

  if (msg.method === 'session/set_config_option' && msg.params?.configId === 'effort') {
    if (process.env.MOCK_ACP_NO_EFFORT_OPTION === '1' || !effortsFor(sessionModel).includes(msg.params?.value)) {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: `Invalid value for config option effort: ${msg.params?.value}` } });
      return;
    }
    // An agent that answers but keeps its own level (MOCK_ACP_EFFORT_IGNORED).
    if (process.env.MOCK_ACP_EFFORT_IGNORED !== '1') sessionEffort = msg.params.value;
    send({ jsonrpc: '2.0', id: msg.id, result: { configOptions: configOptions() } });
    return;
  }

  if (msg.method === 'session/set_config_option') {
    if (msg.params?.configId !== 'model' || !MOCK_MODELS.includes(msg.params?.value)) {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: `Invalid value for config option ${msg.params?.configId}: ${msg.params?.value}` } });
      return;
    }
    sessionModel = msg.params.value;
    send({ jsonrpc: '2.0', id: msg.id, result: { configOptions: configOptions() } });
    return;
  }

  if (msg.method === 'session/set_mode') {
    if (!['default', 'acceptEdits', 'plan'].includes(msg.params?.modeId)) {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: `Unknown mode ${msg.params?.modeId}` } });
      return;
    }
    sessionMode = msg.params.modeId;
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
    return;
  }

  if (msg.method === 'session/cancel') {
    cancelled = true;
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: msg.params?.sessionId ?? 'acp_ses_mock_1',
        update: { sessionUpdate: 'compaction', reason: 'cancelled_by_client' },
      },
    });
    return;
  }

  if (msg.method === 'session/prompt') {
    // As Claude Code's adapter on a provider limit: the banner as agent text and the usage so far,
    // then the prompt request answered with an error (MOCK_ACP_PROMPT_ERROR, a JSON-RPC error object).
    // MOCK_ACP_PROMPT_ERROR_FILE: the same, read from a file while it exists (a test lifts the limit by deleting it).
    const errorFile = process.env.MOCK_ACP_PROMPT_ERROR_FILE;
    const promptError = process.env.MOCK_ACP_PROMPT_ERROR ?? (errorFile && existsSync(errorFile) ? readFileSync(errorFile, 'utf8') : undefined);
    if (promptError) {
      const sessionId = msg.params?.sessionId ?? 'acp_ses_mock_1';
      if (process.env.MOCK_ACP_LIMIT_BANNER) {
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: process.env.MOCK_ACP_LIMIT_BANNER } } } });
      }
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'usage_update', modelId: 'acp-mock-model', inputTokens: 20, outputTokens: 0, costUsd: 0.0002 } } });
      send({ jsonrpc: '2.0', id: msg.id, error: JSON.parse(promptError) });
      return;
    }
    if (failPrompt) {
      send({
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32001, message: 'Simulated ACP prompt failure' },
      });
      return;
    }

    const sessionId = msg.params?.sessionId ?? 'acp_ses_mock_1';
    const promptText = msg.params?.prompt?.[0]?.text ?? '';
    turnActive = true;
    turnCount++;
    const turnDelayMs = turnDelaysMs[turnCount - 1] ?? delayMs;

    if (turnDelayMs > 0) {
      const start = Date.now();
      while (Date.now() - start < turnDelayMs && !cancelled) {
        await new Promise((r) => setTimeout(r, 15));
      }
      if (cancelled) {
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: { stopReason: 'cancelled' },
        });
        return;
      }
    }

    // Optional permission request probe
    let permDecision = 'none';
    if (requestPermPath) {
      const permRes = await sendClientRequest('session/request_permission', {
        sessionId,
        toolCall: {
          toolCallId: 'tc_perm_1',
          title: 'file_op',
          kind: requestPermKind,
          // `{cwd}` stands for the session folder, as agents name files by absolute path.
          locations: [{ path: requestPermPath.replace('{cwd}', sessionCwd) }],
        },
        options: [
          { optionId: 'allow_once', kind: 'allow_once', name: 'Allow' },
          { optionId: 'reject_once', kind: 'reject_once', name: 'Reject' },
        ],
      });
      permDecision = permRes?.outcome?.optionId ?? permRes?.outcome?.outcome ?? 'unknown';
    }

    // Optional run-tools probe (MOCK_ACP_CALL_RUN_TOOL = '<mcp tool name> <json args>'), as Claude Code
    // calls an MCP server from session/new: ask permission for the tool, then speak MCP over HTTP.
    let runToolsReport = '';
    if (process.env.MOCK_ACP_CALL_RUN_TOOL && sessionMcpServers.length > 0) {
      const server = sessionMcpServers[0];
      const [toolName, ...rest] = process.env.MOCK_ACP_CALL_RUN_TOOL.split(' ');
      const toolArgs = JSON.parse(rest.join(' ') || '{}');
      const headers = Object.fromEntries((server.headers ?? []).map((h) => [h.name, h.value]));
      const post = async (body, extra = {}) => {
        const res = await fetch(server.url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...extra },
          body: JSON.stringify(body),
        });
        return { status: res.status, body: res.status === 200 ? await res.json() : undefined };
      };
      const unauth = await fetch(server.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
      const fromPage = await post({ jsonrpc: '2.0', id: 0, method: 'ping' }, { ...headers, origin: 'http://evil.example' });
      const init = await post({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'mock', version: '1' } } }, headers);
      await post({ jsonrpc: '2.0', method: 'notifications/initialized' }, headers);
      const list = await post({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, headers);
      const perm = await sendClientRequest('session/request_permission', {
        sessionId,
        toolCall: { toolCallId: 'tc_mcp_1', title: toolName, kind: 'other', rawInput: toolArgs, _meta: { claudeCode: { toolName: `mcp__${server.name}__${toolName}` } } },
        options: [
          { optionId: 'allow_once', kind: 'allow_once', name: 'Allow' },
          { optionId: 'reject_once', kind: 'reject_once', name: 'Reject' },
        ],
      });
      const allowed = perm?.outcome?.optionId === 'allow_once';
      const call = allowed ? await post({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: toolName, arguments: toolArgs } }, headers) : undefined;
      const unknown = await post({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'no_such_tool', arguments: {} } }, headers);
      runToolsReport = `; runTools={"server":${JSON.stringify(server.name)},"unauth":${unauth.status},"origin":${fromPage.status},"protocol":${JSON.stringify(init.body?.result?.protocolVersion)},"tools":${JSON.stringify((list.body?.result?.tools ?? []).map((t) => t.name))},"perm":${JSON.stringify(perm?.outcome?.optionId ?? null)},"call":${JSON.stringify(call?.body?.result ?? null)},"unknownError":${JSON.stringify(unknown.body?.error?.code ?? null)}}`;
    }

    // Emit ACP v2 rich updates
    if (mode !== 'v1-only') {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId,
          update: { sessionUpdate: 'plan', entries: [{ content: 'Inspect and update workspace', status: 'completed' }] },
        },
      });
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId,
          update: { sessionUpdate: 'subagent_session', childSessionId: 'sub_1', status: 'completed' },
        },
      });
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId,
          update: { sessionUpdate: 'compaction', savedTokens: 120 },
        },
      });
    }

    if (writeTarget) {
      // Like Claude Code's adapter: the call is announced with its title, and completed by an
      // update that carries none.
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId,
          update: { sessionUpdate: 'tool_call', toolCallId: 'tc_write_1', title: 'workspace.write', kind: 'edit', status: 'pending' },
        },
      });
      writeFileSync(writeTarget, `written-by-acp:${promptText.slice(0, 40)}\n`, 'utf8');
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId,
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'tc_write_1',
            status: 'completed',
            exitCode: 0,
            durationMs: 4,
            summary: `Updated ${writeTarget}`,
          },
        },
      });
    }

    // MOCK_ACP_REPLY_FILE: while the file exists, every turn replies with its text (as an agent that
    // reports a limit as an ordinary reply; a test lifts the limit by deleting the file).
    const replyFile = process.env.MOCK_ACP_REPLY_FILE;
    const scriptedReply =
      replyFile && existsSync(replyFile)
        ? readFileSync(replyFile, 'utf8')
        : scriptedReplies === undefined
          ? undefined
          : String(scriptedReplies[Math.min(turnCount, scriptedReplies.length) - 1] ?? '')
              .replaceAll('{turn}', String(turnCount))
              .replaceAll('{prompt}', promptText);
    if (scriptedReply !== undefined) {
      if (scriptedReply.length > 0) {
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: scriptedReply } } } });
      }
    } else send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: {
            type: 'text',
            text: `acp(${mode}): perm=${permDecision}; prompt=${promptText.includes('[INSTRUCTIONS]') ? 'with-v1-instructions' : 'direct'}; promptChars=${promptText.length}; cwd=${sessionCwd}; mode=${sessionMode}; settingSources=${JSON.stringify(sessionMeta?.claudeCode?.options?.settingSources ?? null)}; driverInstructions=${sessionMeta?.instructions !== 'OVERRIDE'}; model=${sessionModel}; effort=${sessionEffort}${runToolsReport}${steered.length > 0 ? `; steered=${JSON.stringify(steered)}` : ''}`,
          },
        },
      },
    });

    // The same banner text in a turn that ends normally (a model can write it): never a limit.
    if (process.env.MOCK_ACP_LIMIT_BANNER) {
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: process.env.MOCK_ACP_LIMIT_BANNER } } } });
    }

    if (bigTextChars > 0) {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'y'.repeat(bigTextChars) } },
        },
      });
    }

    if (garbageLineBytes > 0) {
      process.stdout.write(`${'z'.repeat(garbageLineBytes)}\n`);
    }

    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId,
        update: {
          sessionUpdate: 'usage_update',
          modelId: 'acp-mock-model',
          inputTokens: 150,
          outputTokens: 45,
          costUsd: 0.0012,
        },
      },
    });

    // ACP v1: context size, and the session's running cost (a total, not a step).
    for (const amount of runningCosts) {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: { sessionId, update: { sessionUpdate: 'usage_update', used: 1000, size: 200000, cost: { amount, currency: 'USD' } } },
      });
    }

    turnActive = false;
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        stopReason,
        modelId: 'acp-mock-model',
      },
    });
  }
});
