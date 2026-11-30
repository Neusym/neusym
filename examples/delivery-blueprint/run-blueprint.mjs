#!/usr/bin/env node
/**
 * Neusym Event-Driven Hybrid Delivery Blueprint Runner
 *
 * Demonstrates deterministic zero-LLM gates (`preflight` + `integrate-gate` via procedure-executor)
 * composed with parallel agentic workers (`worker-a`, `worker-b` via planner DAG fan-out/fan-in),
 * frozen blackboard contracts (`plan.contract`), conditional `conflict-resolver` (`when`), and
 * `independent-review` + `reversibility-gate` commits.
 *
 * Usage:
 *   node examples/delivery-blueprint/run-blueprint.mjs --mode scripted
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { openWorkspace } from '@neusym/cli';
import { ARTIFACTS_PORT } from '@neusym/contract-artifacts';
import { BLACKBOARD_PORT } from '@neusym/contract-blackboard';
import { DIAGNOSTICS_PORT } from '@neusym/contract-diagnostics';
import { GOALS_PORT } from '@neusym/contract-goals';
import { PLAN_CONTRACT_CONTEXT_KIND, PLANNER_PORT } from '@neusym/contract-planner';
import { REVIEW_PORT } from '@neusym/contract-review';
import {
  computeTreeDigest,
  extractExportedSymbols,
  RUNNER_SESSION_ARCHIVE_FORMAT,
  validateSessionArchive,
} from '@neusym/contract-runner';
import { SAGA_PORT } from '@neusym/contract-saga';
import { TASKS_PORT } from '@neusym/contract-tasks';
import { TOOLS_PORT } from '@neusym/contract-tools';
import { createAcpCliHarness } from '@neusym/engine-cli-harness-acp';
import { createProcessRunnerEngine } from '@neusym/engine-runner-process';
import { readConfigFile } from '@neusym/loader';
import {
  createOperatorServer,
  loadWebhookConfigFile,
  registerWebhookProducers,
  signWebhookPayload,
} from '@neusym/server';
import { sha256Hex, stableJson } from '@neusym/sdk';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '../..');
const SAMPLE_REPO_DIR = resolve(HERE, '../coding-benchmark/repo');
const TREE_DELTA_CONTENT_TYPE = 'application/vnd.neusym.tree-delta+json';
const VERIFY_CMD = 'node';
const VERIFY_ARGS = ['--test', 'test/pricing.test.js', 'test/checkout.test.js', 'test/api.test.js'];

function initGreenRepo(repoDir) {
  cpSync(SAMPLE_REPO_DIR, repoDir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Neusym Blueprint'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'blueprint@neusym.local'], { cwd: repoDir, stdio: 'ignore' });

  // Apply the baseline bugfixes so tests start green before parallel feature delivery
  const moneyPath = join(repoDir, 'src/domain/money.js');
  const discPath = join(repoDir, 'src/domain/discount.js');
  const chkPath = join(repoDir, 'src/services/checkout.js');
  writeFileSync(
    moneyPath,
    readFileSync(moneyPath, 'utf8')
      .replace(
        'return currency.toUpperCase();',
        'const normalized = currency.trim().toUpperCase();\n  if (!BILLING_CONFIG.supportedCurrencies.includes(normalized)) throw new RangeError(`Unsupported currency: "${normalized}"`);\n  return normalized;'
      )
      .replace('return amount;', 'return Math.round((amount + Number.EPSILON) * 100) / 100;'),
    'utf8'
  );
  writeFileSync(
    discPath,
    readFileSync(discPath, 'utf8').replace(
      'const effectivePct = couponPct + loyaltyPct;',
      'if (couponPct < 0 || couponPct > 100 || loyaltyPct < 0 || loyaltyPct > 100) throw new RangeError("invalid pct");\n  const effectivePct = Math.min(couponPct + loyaltyPct, BILLING_CONFIG.maxCombinedDiscountPct);'
    ),
    'utf8'
  );
  writeFileSync(
    chkPath,
    readFileSync(chkPath, 'utf8')
      .replace(
        'export function processCheckout(store, input) {',
        'export function processCheckout(store, input) {\n  if (input.idempotencyKey) { const ex = store.getByIdempotencyKey(input.idempotencyKey); if (ex) return { ...ex, replayed: true }; }'
      )
      .replace('calculateTax(subtotal,', 'calculateTax(discount.discountedSubtotal,'),
    'utf8'
  );
  execFileSync('git', ['add', '-A'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'Baseline green repo'], { cwd: repoDir, stdio: 'ignore' });
}

function walkFiles(rootDir, cur = rootDir, out = []) {
  for (const name of readdirSync(cur).sort()) {
    if (name === '.git' || name === 'node_modules') continue;
    const full = join(cur, name);
    const st = statSync(full);
    if (st.isDirectory()) walkFiles(rootDir, full, out);
    else if (st.isFile()) {
      const rel = relative(rootDir, full).split('\\').join('/');
      const bytes = readFileSync(full);
      out.push({ path: rel, kind: 'file', mode: st.mode & 0o777, sha256: sha256Hex(bytes) });
    }
  }
  return out;
}

function safePath(repoDir, rel) {
  const full = resolve(repoDir, rel);
  const root = resolve(repoDir);
  if (full !== root && !full.startsWith(root + sep)) throw new Error(`Escaping path: ${rel}`);
  return full;
}

function buildArchive(repoDir, overlay, sessionId) {
  const baseEntries = walkFiles(repoDir);
  const baseDigestSha256 = computeTreeDigest(baseEntries);
  const byPath = new Map(baseEntries.map((e) => [e.path, e]));
  const entries = [];
  for (const [rel, content] of [...overlay.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    const bytes = Buffer.from(content, 'utf8');
    const mode = byPath.get(rel)?.mode ?? 0o644;
    const digest = sha256Hex(bytes);
    byPath.set(rel, { path: rel, kind: 'file', mode, sha256: digest });
    entries.push({ path: rel, kind: 'file', mode, sha256: digest, contentBase64: bytes.toString('base64') });
  }
  const archive = {
    format: RUNNER_SESSION_ARCHIVE_FORMAT,
    sessionId,
    claimEpoch: 1,
    baseDigestSha256,
    resultDigestSha256: computeTreeDigest([...byPath.values()]),
    entries,
  };
  validateSessionArchive(archive);
  return archive;
}

function createRoutedTurns(routes, max = 64) {
  const cursors = routes.map(() => 0);
  const dispatch = (req) => {
    const userMsgs = req.messages.filter((m) => m.role === 'user');
    const target = String(userMsgs[userMsgs.length - 1]?.content ?? '');
    for (let i = 0; i < routes.length; i++) {
      if (routes[i].match(target)) {
        const idx = cursors[i]++;
        const fn = routes[i].turns[Math.min(idx, routes[i].turns.length - 1)];
        return fn(req);
      }
    }
    return { text: 'ok', toolCalls: [], usage: { inputTokens: 100, outputTokens: 20, costUsd: 0.0005 }, modelId: 'scripted-bp', finishReason: 'stop' };
  };
  return Array.from({ length: max }, () => dispatch);
}

function reply(toolCalls, text = '') {
  return {
    text,
    toolCalls,
    usage: { inputTokens: 400, outputTokens: 120, costUsd: 0.002 },
    modelId: 'scripted-blueprint',
    finishReason: toolCalls.length > 0 ? 'tool_calls' : 'stop',
  };
}

function registerBlueprintTools(session, repoDir, state) {
  const tools = session.port(TOOLS_PORT);
  const artifacts = session.port(ARTIFACTS_PORT);
  const blackboard = session.port(BLACKBOARD_PORT);

  const getOverlay = (taskId) => {
    const key = taskId ?? 'default';
    let map = state.overlays.get(key);
    if (!map) {
      map = new Map();
      state.overlays.set(key, map);
    }
    return { key, map };
  };

  tools.registerTool({
    name: 'blueprint.preflight',
    description: 'Deterministic 0-LLM preflight: hashes base tree, extracts exported symbols, and publishes frozen blackboard interface contract.',
    effect: 'draft',
    inputSchema: {
      type: 'object',
      required: ['resourceScope'],
      additionalProperties: false,
      properties: {
        resourceScope: { type: 'string', minLength: 1 },
        contractPaths: { type: 'array' },
      },
    },
    async execute(args, env) {
      const entries = walkFiles(repoDir);
      const baseDigestSha256 = computeTreeDigest(entries);
      const symbolMap = {};
      const pathsToScan = Array.isArray(args.contractPaths) ? args.contractPaths : ['src/domain/discount.js', 'src/services/checkout.js'];
      for (const rel of pathsToScan) {
        const full = safePath(repoDir, rel);
        if (existsSync(full)) {
          symbolMap[rel] = extractExportedSymbols(rel, readFileSync(full, 'utf8')).map((s) => ({
            name: s.name,
            kind: s.kind,
            signature: s.signature,
          }));
        }
      }
      const contract = await blackboard.publishContract(env.ctx, {
        resourceScope: args.resourceScope,
        contractKey: 'core-domain-interfaces',
        boundPaths: ['src/domain/money.js'],
        summary: 'Frozen domain symbol map extracted at preflight',
        schemaOrSignature: symbolMap,
        freeze: true,
        allowRevision: true,
        authorKind: 'system',
      });
      await blackboard.putNote(env.ctx, {
        resourceScope: args.resourceScope,
        key: 'preflight-symbol-map',
        kind: 'symbol_map',
        data: { baseDigestSha256, symbolMap },
      });
      return {
        untrusted: false,
        data: {
          baseDigestSha256,
          contractVersion: contract.version,
          symbolFiles: Object.keys(symbolMap),
        },
      };
    },
  });

  tools.registerTool({
    name: 'repo.read_file',
    description: 'Read a file from the task overlay or repo HEAD.',
    effect: 'read',
    inputSchema: {
      type: 'object',
      required: ['path'],
      additionalProperties: false,
      properties: { path: { type: 'string', minLength: 1 } },
    },
    async execute(args, env) {
      const { map } = getOverlay(env.ctx.taskId);
      const content = map.has(args.path) ? map.get(args.path) : readFileSync(safePath(repoDir, args.path), 'utf8');
      return { untrusted: false, data: { path: args.path, content } };
    },
  });

  tools.registerTool({
    name: 'repo.edit_file',
    description: 'Stage an edit in the per-task overlay and export a tree-delta archive artifact.',
    effect: 'draft',
    inputSchema: {
      type: 'object',
      required: ['path'],
      additionalProperties: false,
      properties: {
        path: { type: 'string', minLength: 1 },
        oldText: { type: 'string' },
        newText: { type: 'string' },
        content: { type: 'string' },
      },
    },
    async execute(args, env) {
      const { key, map } = getOverlay(env.ctx.taskId);
      const current = map.has(args.path) ? map.get(args.path) : readFileSync(safePath(repoDir, args.path), 'utf8');
      const next = typeof args.content === 'string' ? args.content : current.replace(args.oldText, args.newText);
      map.set(args.path, next);
      const archive = buildArchive(repoDir, map, env.ctx.nextId('bp'));
      const saved = await artifacts.saveArtifact(env.ctx, {
        key: `delta/${key}`,
        kind: 'data',
        content: JSON.stringify(archive),
        contentType: TREE_DELTA_CONTENT_TYPE,
        ...(env.ctx.taskId ? { taskId: env.ctx.taskId } : {}),
        ...(env.ctx.runId ? { runId: env.ctx.runId } : {}),
      });
      state.latestArchiveByTask.set(key, saved.artifact.id);
      return { untrusted: false, data: { archiveArtifactId: saved.artifact.id } };
    },
  });

  tools.registerTool({
    name: 'repo.run_tests',
    description: 'Verify current task archive via sandbox.verify_archive.',
    effect: 'draft',
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
    async execute(_args, env) {
      const { key } = getOverlay(env.ctx.taskId);
      const archiveArtifactId = state.latestArchiveByTask.get(key);
      const res = await tools.invoke(env.ctx, {
        toolName: 'sandbox.verify_archive',
        args: { archiveArtifactId, command: VERIFY_CMD, args: VERIFY_ARGS },
      });
      return { untrusted: false, data: { passed: res.status === 'ok' && res.data?.passed === true, archiveArtifactId } };
    },
  });

  tools.registerTool({
    name: 'repo.apply_patch',
    description: 'Apply verified archive artifact to the repo and commit.',
    effect: 'execute',
    inputSchema: {
      type: 'object',
      required: ['archiveArtifactId'],
      additionalProperties: false,
      properties: {
        archiveArtifactId: { type: 'string', minLength: 1 },
        commitMessage: { type: 'string' },
      },
    },
    async execute(args, env) {
      const loaded = await artifacts.getArtifactContent(env.ctx, args.archiveArtifactId);
      const archive = JSON.parse(loaded.text ?? new TextDecoder('utf-8').decode(loaded.content));
      validateSessionArchive(archive);
      for (const entry of archive.entries) {
        if (entry.kind === 'file' && entry.contentBase64 !== undefined) {
          const target = safePath(repoDir, entry.path);
          mkdirSync(dirname(target), { recursive: true });
          writeFileSync(target, Buffer.from(entry.contentBase64, 'base64'));
        }
      }
      execFileSync('git', ['add', '-A'], { cwd: repoDir, stdio: 'ignore' });
      const status = execFileSync('git', ['status', '--porcelain'], { cwd: repoDir, encoding: 'utf8' }).trim();
      if (status) {
        execFileSync('git', ['commit', '-m', args.commitMessage ?? 'Apply integrated delivery archive'], {
          cwd: repoDir,
          stdio: 'ignore',
        });
      }
      return { untrusted: false, data: { applied: true, archiveArtifactId: args.archiveArtifactId } };
    },
  });
}

const GATE_ROLES = new Set(['preflight', 'integrator-gate', 're-verify-gate']);

function parseCliArgs(argv) {
  const opts = { mode: 'scripted', adapter: 'harness', provider: 'openai-compat', model: undefined, baseUrl: undefined };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--mode' && argv[i + 1]) opts.mode = argv[++i];
    else if (a === '--adapter' && argv[i + 1]) opts.adapter = argv[++i];
    else if (a === '--provider' && argv[i + 1]) opts.provider = argv[++i];
    else if (a === '--model' && argv[i + 1]) opts.model = argv[++i];
    else if (a === '--base-url' && argv[i + 1]) opts.baseUrl = argv[++i];
    else if (a === '--help' || a === '-h') {
      console.log(
        'Usage: node examples/delivery-blueprint/run-blueprint.mjs [--mode scripted|live] [--adapter harness|acp] [--provider <name>] [--model <name>] [--base-url <url>]'
      );
      process.exit(0);
    }
  }
  return opts;
}

async function runPlanToCompletion(workerSession, gateSession, workerCtx, gateCtx, planId, onBeforeTaskRun) {
  const planner = workerSession.port(PLANNER_PORT);
  const workerTasks = workerSession.port(TASKS_PORT);
  const gateTasks = gateSession.port(TASKS_PORT);
  const started = new Set();

  for (let tick = 0; tick < 20; tick++) {
    await gateSession.flushEvents();
    await workerSession.flushEvents();
    const plan = await planner.getPlan(workerCtx, planId);
    if (!plan || plan.status === 'completed' || plan.status === 'paused' || plan.status === 'cancelled') {
      return plan;
    }
    const runnable = plan.steps.filter((s) => s.status === 'running' && s.taskId && !started.has(s.taskId));
    if (runnable.length === 0) break;
    for (const s of runnable) {
      started.add(s.taskId);
      if (onBeforeTaskRun) await onBeforeTaskRun(s);
    }
    await Promise.all(
      runnable.map((s) => {
        if (GATE_ROLES.has(s.workerRole ?? '')) {
          return gateTasks.runTask(gateCtx, s.taskId);
        }
        return workerTasks.runTask(workerCtx, s.taskId);
      })
    );
  }
  await gateSession.flushEvents();
  await workerSession.flushEvents();
  return planner.getPlan(workerCtx, planId);
}

async function runBlueprintScenario({ name, tmpRoot, scriptedTurns, zeroLlmSteps = ['preflight', 'integrate-gate'], cliOpts, buildSteps, afterPlan }) {
  const runDir = join(tmpRoot, name);
  const workerWsDir = join(runDir, 'ws-worker');
  const gateWsDir = join(runDir, 'ws-gate');
  const repoDir = join(runDir, 'repo');
  const dbPath = join(runDir, 'shared.sqlite');
  const blobsDir = join(runDir, 'blobs');
  mkdirSync(workerWsDir, { recursive: true });
  mkdirSync(gateWsDir, { recursive: true });
  mkdirSync(blobsDir, { recursive: true });
  initGreenRepo(repoDir);

  const sharedOverrides = {
    store: {
      driver: '@neusym/engine-store-sqlite',
      config: { path: dbPath },
    },
    blobs: {
      driver: '@neusym/engine-blobs-fs',
      config: { rootDir: blobsDir },
    },
    runner: {
      driver: '@neusym/engine-runner-process',
      config: {
        testOnly: true,
        snapshotStrategy: 'auto',
        workspaces: { repo: { baseDir: repoDir } },
      },
    },
  };

  const liveModelOverride =
    cliOpts?.mode === 'live'
      ? {
          model: {
            driver: '@neusym/engine-model-openai-compat',
            config: {
              ...(cliOpts.baseUrl ? { baseUrl: cliOpts.baseUrl } : {}),
              ...(cliOpts.model ? { defaultModel: cliOpts.model } : {}),
            },
            secrets: { apiKey: 'env:MODEL_API_KEY' },
          },
        }
      : {};

  const baseWorkerWs = readConfigFile(join(HERE, 'workspace.yaml'));
  writeFileSync(
    join(workerWsDir, 'workspace.json'),
    JSON.stringify(
      { ...baseWorkerWs, bindingOverrides: { ...baseWorkerWs.bindingOverrides, ...sharedOverrides, ...liveModelOverride } },
      null,
      2
    ),
    'utf8'
  );
  const baseGateWs = readConfigFile(join(HERE, 'gate-workspace.yaml'));
  writeFileSync(
    join(gateWsDir, 'workspace.json'),
    JSON.stringify({ ...baseGateWs, bindingOverrides: { ...baseGateWs.bindingOverrides, ...sharedOverrides } }, null, 2),
    'utf8'
  );

  const workerSession = await openWorkspace(workerWsDir, {
    fallbackRoot: REPO_ROOT,
    ...(cliOpts?.mode === 'live' ? {} : { runtimeOverrides: { model: { turns: scriptedTurns } } }),
  });
  const gateSession = await openWorkspace(gateWsDir, {
    fallbackRoot: REPO_ROOT,
  });
  const state = { overlays: new Map(), latestArchiveByTask: new Map() };
  registerBlueprintTools(workerSession, repoDir, state);
  registerBlueprintTools(gateSession, repoDir, state);

  try {
    const ctx = workerSession.newContext({ actorId: 'blueprint-runner' });
    const gateCtx = gateSession.newContext({ actorId: 'blueprint-runner' });
    const goals = workerSession.port(GOALS_PORT);
    const planner = workerSession.port(PLANNER_PORT);
    const tasks = workerSession.port(TASKS_PORT);
    const artifacts = workerSession.port(ARTIFACTS_PORT);
    const gateDiag = gateSession.port(DIAGNOSTICS_PORT);

    const goal = await goals.createGoal(ctx, { title: `Delivery Blueprint: ${name}`, kind: 'finite' });
    const plan = await planner.createPlan(ctx, { goalId: goal.id, steps: buildSteps() });

    const finishedPlan = await runPlanToCompletion(workerSession, gateSession, ctx, gateCtx, plan.id, async (step) => {
      if (step.id === 'conflict-resolver') {
        const latestPlan = await planner.getPlan(ctx, plan.id);
        const gateStep = latestPlan.steps.find((s) => s.id === 'integrate-gate');
        const gateTask = await tasks.getTask(ctx, gateStep.taskId);
        const mergedId = gateTask?.structuredOutput?.mergedArchiveArtifactId;
        if (mergedId) {
          const loaded = await artifacts.getArtifactContent(ctx, mergedId);
          const arch = JSON.parse(loaded.text ?? new TextDecoder('utf-8').decode(loaded.content));
          const overlay = new Map();
          for (const e of arch.entries) {
            if (e.kind === 'file' && e.contentBase64 !== undefined) {
              overlay.set(e.path, Buffer.from(e.contentBase64, 'base64').toString('utf8'));
            }
          }
          state.overlays.set(step.taskId, overlay);
          state.latestArchiveByTask.set(step.taskId, mergedId);
        }
      }
    });

    // Assert zero LLM calls on deterministic procedure-executor steps (`preflight`, `integrate-gate`, `re-verify-gate`)
    const runs = await gateDiag.listRuns(gateCtx, { limit: 50 });
    for (const zeroLlmStepId of zeroLlmSteps) {
      const step = finishedPlan.steps.find((s) => s.id === zeroLlmStepId);
      if (!step?.taskId) {
        const details = await Promise.all(
          finishedPlan.steps.map(async (s) => {
            const t = s.taskId ? await tasks.getTask(ctx, s.taskId) : undefined;
            return {
              id: s.id,
              status: s.status,
              taskId: s.taskId,
              lastFailure: s.lastFailure,
              taskStatus: t?.status,
              haltCode: t?.haltCode,
              error: t?.errorMessage,
            };
          })
        );
        const aArts = finishedPlan.steps[1]?.taskId ? await artifacts.listArtifacts(ctx, { taskId: finishedPlan.steps[1].taskId }) : [];
        const bArts = finishedPlan.steps[2]?.taskId ? await artifacts.listArtifacts(ctx, { taskId: finishedPlan.steps[2].taskId }) : [];
        throw new Error(
          `Step "${zeroLlmStepId}" did not run; plan=${finishedPlan.status} aArts=${JSON.stringify(aArts.map((a) => ({ id: a.id, key: a.key, ct: a.contentType })))} bArts=${JSON.stringify(bArts.map((a) => ({ id: a.id, key: a.key, ct: a.contentType })))}`
        );
      }
      const stepRuns = runs.filter((r) => r.taskId === step.taskId);
      const totalTokens = stepRuns.reduce((sum, r) => sum + (r.inputTokens ?? 0) + (r.outputTokens ?? 0), 0);
      assert.equal(totalTokens, 0, `Deterministic gate "${zeroLlmStepId}" must consume 0 LLM tokens (got ${totalTokens})`);
    }

    await afterPlan({ session: workerSession, ctx, finishedPlan, repoDir, state, tasks });
  } finally {
    await gateSession.close();
    await workerSession.close();
  }
}

async function runWebhookAndSagaScenarios(tmpRoot, cliOpts) {
  const runDir = join(tmpRoot, 'webhook-and-saga');
  const wsDir = join(runDir, 'ws');
  const repoDir = join(runDir, 'repo');
  mkdirSync(wsDir, { recursive: true });
  initGreenRepo(repoDir);

  const baseWorkerWs = readConfigFile(join(HERE, 'workspace.yaml'));
  writeFileSync(
    join(wsDir, 'workspace.json'),
    JSON.stringify(
      {
        ...baseWorkerWs,
        bindingOverrides: {
          ...baseWorkerWs.bindingOverrides,
          runner: {
            driver: '@neusym/engine-runner-process',
            config: { testOnly: true, snapshotStrategy: 'auto', workspaces: { repo: { baseDir: repoDir } } },
          },
        },
      },
      null,
      2
    ),
    'utf8'
  );

  const session = await openWorkspace(wsDir, {
    fallbackRoot: REPO_ROOT,
    runtimeOverrides: { model: { turns: [] } },
  });
  try {
    // 1. HMAC Webhook Intake via webhooks.yaml + @neusym/server
    const rawHooks = loadWebhookConfigFile(join(HERE, 'webhooks.yaml'), 'default');
    const webhookSecret = 'bp-hmac-test-secret-01';
    const webhooks = {
      'issue-tracker': { ...rawHooks['issue-tracker'], secret: webhookSecret },
    };
    registerWebhookProducers(session.kernel, webhooks);
    const srv = createOperatorServer({
      kernel: session.kernel,
      webhooks,
      tokens: { 'tok-bp-op': { tenantId: 'default', actorId: 'bp-op', roles: ['operator'] } },
    });
    const { url } = await srv.listen();
    try {
      const payload = JSON.stringify({ event: 'issues.labeled', issue: { number: 42, title: 'Ship parallel feature' } });
      const ts = String(Date.now());
      const eventId = 'evt_issue_42_1';
      const sig = signWebhookPayload(webhookSecret, ts, payload, { source: 'issue-tracker', eventId });

      // Bad signature -> 401
      const badRes = await fetch(`${url}/webhooks/issue-tracker`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-neusym-timestamp': ts,
          'x-neusym-event-id': eventId,
          'x-neusym-signature': 'sha256=' + '0'.repeat(64),
        },
        body: payload,
      });
      assert.equal(badRes.status, 401);

      // Valid signed webhook -> 202 admitted with tainted context
      const okRes = await fetch(`${url}/webhooks/issue-tracker`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-neusym-timestamp': ts,
          'x-neusym-event-id': eventId,
          'x-neusym-signature': sig,
        },
        body: payload,
      });
      assert.equal(okRes.status, 202);
      const okBody = await okRes.json();
      assert.ok(okBody.taskId, `expected taskId in webhook response: ${JSON.stringify(okBody)}`);
      const admittedTask = await session.port(TASKS_PORT).getTask(session.newContext({ actorId: 'bp-verify' }), okBody.taskId);
      assert.ok(admittedTask);
      assert.equal(admittedTask.workerRole, 'preflight');
      assert.ok(admittedTask.contextItems.some((c) => c.tainted === true));

      // Replay with same eventId -> 409
      const replayRes = await fetch(`${url}/webhooks/issue-tracker`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-neusym-timestamp': ts,
          'x-neusym-event-id': eventId,
          'x-neusym-signature': sig,
        },
        body: payload,
      });
      assert.equal(replayRes.status, 409);
    } finally {
      await srv.close();
    }

    // 2. Durable Saga Rollback on downstream failure
    const ctx = session.newContext({ actorId: 'blueprint-committer' });
    const tools = session.port(TOOLS_PORT);
    const tasks = session.port(TASKS_PORT);
    const saga = session.port(SAGA_PORT);
    const rollbackOrder = [];

    tools.registerTool({
      name: 'deploy.create_preview',
      description: 'Create temporary preview environment.',
      effect: 'execute',
      inputSchema: { type: 'object', required: ['envId'], additionalProperties: false, properties: { envId: { type: 'string' } } },
      async execute(args) {
        return { untrusted: false, data: { envId: args.envId, created: true } };
      },
    });
    tools.registerTool({
      name: 'deploy.destroy_preview',
      description: 'Compensate by tearing down temporary preview environment.',
      effect: 'execute',
      inputSchema: { type: 'object', required: ['envId'], additionalProperties: false, properties: { envId: { type: 'string' } } },
      async execute(args) {
        rollbackOrder.push(`destroy:${args.envId}`);
        return { untrusted: false, data: { envId: args.envId, destroyed: true } };
      },
    });
    tools.registerTool({
      name: 'ticket.update_status',
      description: 'Update external ticket status.',
      effect: 'execute',
      inputSchema: { type: 'object', required: ['ticketId'], additionalProperties: false, properties: { ticketId: { type: 'string' } } },
      async execute(args) {
        return { untrusted: false, data: { ticketId: args.ticketId, status: 'in_review' } };
      },
    });
    tools.registerTool({
      name: 'ticket.revert_status',
      description: 'Compensate by reverting external ticket status.',
      effect: 'execute',
      inputSchema: { type: 'object', required: ['ticketId'], additionalProperties: false, properties: { ticketId: { type: 'string' } } },
      async execute(args) {
        rollbackOrder.push(`revert:${args.ticketId}`);
        return { untrusted: false, data: { ticketId: args.ticketId, status: 'open' } };
      },
    });

    const rootTask = await tasks.createTask(ctx, { prompt: 'Commit & publish release preview', workerRole: 'committer' });
    const sg = await saga.beginSaga(ctx, { sagaKey: 'bp-release-42', rootTaskId: rootTask.id });
    await saga.registerStep(ctx, sg.id, {
      stepKey: 'preview',
      order: 1,
      forwardOpKey: 'bp:preview:42',
      forwardToolName: 'deploy.create_preview',
      compensateToolName: 'deploy.destroy_preview',
      compensateArgs: { envId: 'preview-42' },
    });
    await saga.registerStep(ctx, sg.id, {
      stepKey: 'ticket',
      order: 2,
      forwardOpKey: 'bp:ticket:101',
      forwardToolName: 'ticket.update_status',
      compensateToolName: 'ticket.revert_status',
      compensateArgs: { ticketId: 'ticket-101' },
    });

    assert.equal((await tools.invoke(ctx, { toolName: 'deploy.create_preview', args: { envId: 'preview-42' }, opKey: 'bp:preview:42' })).status, 'ok');
    assert.equal((await tools.invoke(ctx, { toolName: 'ticket.update_status', args: { ticketId: 'ticket-101' }, opKey: 'bp:ticket:101' })).status, 'ok');
    await session.flushEvents();

    // Downstream commit gate fails -> saga automatically compensates in reverse order!
    await tasks.transitionTask(ctx, rootTask.id, 'failed', { haltReason: 'Post-merge smoke test failed' });
    await session.flushEvents();

    const finalSaga = await saga.getSaga(ctx, sg.id);
    assert.equal(finalSaga?.saga.status, 'compensated');
    assert.deepEqual(rollbackOrder, ['revert:ticket-101', 'destroy:preview-42']);
  } finally {
    await session.close();
  }

  // 3. Optional ACP adapter verification (`--adapter acp`)
  if (cliOpts.adapter === 'acp') {
    const acpDir = join(tmpRoot, 'acp-adapter-check');
    const baseDir = join(acpDir, 'repo');
    const sessionRoot = join(acpDir, 'sessions');
    mkdirSync(join(baseDir, 'src'), { recursive: true });
    writeFileSync(join(baseDir, 'README.md'), '# ACP Blueprint Target\n', 'utf8');
    writeFileSync(join(baseDir, 'src', 'index.ts'), 'export const ready = true;\n', 'utf8');
    const runner = createProcessRunnerEngine({ testOnly: true, allowedMountRoots: [acpDir], sessionRootDir: sessionRoot });
    const mockAgent = resolve(REPO_ROOT, 'engines/cli-harness/acp/test/mock-acp-agent.mjs');
    const acp = createAcpCliHarness({
      runner,
      adapters: {
        default: {
          command: process.execPath,
          args: [mockAgent],
          protocolVersion: 'auto',
          permissionPolicy: 'allow-workspace',
          staticEnv: { MOCK_ACP_WRITE_FILE: 'src/acp-output.txt' },
        },
      },
    });
    try {
      const ses = await runner.openSession({ tenantId: 'default', sessionKey: 'bp-acp', claimEpoch: 1, baseDir });
      const instructions = 'Execute bounded delivery task inside session.';
      const res = await acp.run({
        tenantId: 'default',
        adapter: 'default',
        sessionId: ses.sessionId,
        claimEpoch: 1,
        instructions,
        instructionsSha256: sha256Hex(instructions),
        prompt: 'WRITE_FILE:src/acp-output.txt:hello-from-acp',
        timeoutMs: 10_000,
      });
      assert.equal(res.status, 'ok');
      const arch = await runner.exportSessionArchive({ tenantId: 'default', sessionId: ses.sessionId, claimEpoch: 1 });
      assert.ok(arch.entries.some((e) => e.path === 'src/acp-output.txt'));
      await runner.closeSession({ tenantId: 'default', sessionId: ses.sessionId, claimEpoch: 1 });
    } finally {
      await runner.close?.();
    }
  }
}

async function main() {
  const cliOpts = parseCliArgs(process.argv.slice(2));
  const tmpRoot = mkdtempSync(join(tmpdir(), 'neusym-delivery-bp-'));
  try {
    // 1. Clean parallel delivery with hot-file ast-merge-3way merge & frozen contract injection
    const cleanTurns = createRoutedTurns([
      {
        match: (s) => s.includes('[BP-WORKER-A]'),
        turns: [
          () =>
            reply([
              {
                id: 'a1',
                toolName: 'repo.edit_file',
                args: {
                  path: 'config/billing.json',
                  content:
                    JSON.stringify(
                      {
                        supportedCurrencies: ['USD', 'EUR', 'GBP', 'CAD'],
                        maxCombinedDiscountPct: 50,
                        taxRatesByRegion: { 'US-CA': 0.0825, 'US-NY': 0.08875, 'US-OR': 0, 'EU-DE': 0.19, 'CA-ON': 0.13 },
                      },
                      null,
                      2
                    ) + '\n',
                },
              },
              {
                id: 'a2',
                toolName: 'repo.edit_file',
                args: {
                  path: 'src/services/checkout.js',
                  oldText: '  store.save(order, input.idempotencyKey);\n  return order;\n}',
                  newText:
                    '  store.save(order, input.idempotencyKey);\n  return order;\n}\n\nexport function estimateCheckout(input) {\n  return sumLineItems(input.items);\n}',
                },
              },
            ]),
          () => reply([{ id: 'a3', toolName: 'repo.run_tests', args: {} }]),
          () => reply([], 'Worker A completed CAD/estimateCheckout.'),
        ],
      },
      {
        match: (s) => s.includes('[BP-WORKER-B]'),
        turns: [
          () =>
            reply([
              {
                id: 'b1',
                toolName: 'repo.edit_file',
                args: {
                  path: 'config/billing.json',
                  content:
                    JSON.stringify(
                      {
                        supportedCurrencies: ['USD', 'EUR', 'GBP', 'AUD'],
                        maxCombinedDiscountPct: 50,
                        taxRatesByRegion: { 'US-CA': 0.0825, 'US-NY': 0.08875, 'US-OR': 0, 'EU-DE': 0.19, 'AU-NSW': 0.1 },
                      },
                      null,
                      2
                    ) + '\n',
                },
              },
              {
                id: 'b2',
                toolName: 'repo.edit_file',
                args: {
                  path: 'src/services/checkout.js',
                  oldText: '  store.save(order, input.idempotencyKey);\n  return order;\n}',
                  newText:
                    '  store.save(order, input.idempotencyKey);\n  return order;\n}\n\nexport function summarizeOrder(order) {\n  return `${order.id}:${order.total}`;\n}',
                },
              },
            ]),
          () => reply([{ id: 'b3', toolName: 'repo.run_tests', args: {} }]),
          () => reply([], 'Worker B completed AUD/summarizeOrder.'),
        ],
      },
    ]);

    await runBlueprintScenario({
      name: 'clean-parallel-ast',
      tmpRoot,
      cliOpts,
      scriptedTurns: cleanTurns,
      buildSteps: () => [
        {
          id: 'preflight',
          title: 'Deterministic Preflight & Contract Freeze',
          prompt: 'Run preflight',
          workerRole: 'preflight',
          procedureInput: { resourceScope: 'delivery:main' },
        },
        {
          id: 'worker-a',
          title: 'Worker A (CAD + estimateCheckout)',
          prompt: '[BP-WORKER-A] Add CAD and estimateCheckout.',
          dependsOn: ['preflight'],
          workerRole: 'worker',
          agentDefId: 'delivery-worker@v1',
          blackboardContractsScope: 'delivery:main',
        },
        {
          id: 'worker-b',
          title: 'Worker B (AUD + summarizeOrder)',
          prompt: '[BP-WORKER-B] Add AUD and summarizeOrder.',
          dependsOn: ['preflight'],
          workerRole: 'worker',
          agentDefId: 'delivery-worker@v1',
          blackboardContractsScope: 'delivery:main',
        },
        {
          id: 'integrate-gate',
          title: 'Deterministic Speculative AST Integration Gate',
          prompt: 'Integrate parallel archives',
          dependsOn: ['worker-a', 'worker-b'],
          workerRole: 'integrator-gate',
          procedureInput: {
            archiveArtifactIds: [
              { $fromStep: 'worker-a', select: 'artifactId', contentType: TREE_DELTA_CONTENT_TYPE },
              { $fromStep: 'worker-b', select: 'artifactId', contentType: TREE_DELTA_CONTENT_TYPE },
            ],
            conflictStrategy: 'ast-merge-3way',
            command: VERIFY_CMD,
            args: VERIFY_ARGS,
          },
        },
        {
          id: 'conflict-resolver',
          title: 'Conditional Conflict Resolver',
          prompt: '[BP-INTEGRATOR] Resolve integration conflict.',
          dependsOn: ['integrate-gate'],
          workerRole: 'integrator',
          agentDefId: 'delivery-integrator@v1',
          when: { $fromStep: 'integrate-gate', path: 'passed', equals: false },
        },
      ],
      afterPlan: async ({ session, ctx, finishedPlan, repoDir, tasks }) => {
        assert.equal(finishedPlan.status, 'completed');
        assert.equal(finishedPlan.steps.find((s) => s.id === 'conflict-resolver')?.status, 'skipped');
        const workerATask = await tasks.getTask(ctx, finishedPlan.steps.find((s) => s.id === 'worker-a').taskId);
        assert.ok(
          workerATask.contextItems?.some((c) => c.kind === PLAN_CONTRACT_CONTEXT_KIND),
          'worker-a must receive frozen plan.contract context item from blackboard@1'
        );
        const gateTask = await tasks.getTask(ctx, finishedPlan.steps.find((s) => s.id === 'integrate-gate').taskId);
        assert.equal(gateTask.structuredOutput?.passed, true);
        assert.equal(gateTask.structuredOutput?.status, 'integrated');

        const tools = session.port(TOOLS_PORT);
        const applyRes = await tools.invoke(ctx, {
          toolName: 'repo.apply_patch',
          args: { archiveArtifactId: gateTask.structuredOutput.mergedArchiveArtifactId, commitMessage: 'Deliver clean parallel AST merge' },
        });
        assert.equal(applyRes.status, 'ok');
        const billing = JSON.parse(readFileSync(join(repoDir, 'config/billing.json'), 'utf8'));
        assert.ok(billing.supportedCurrencies.includes('CAD') && billing.supportedCurrencies.includes('AUD'));
      },
    });

    // 2. Semantic conflict recovery branch (triggers conditional conflict-resolver + independent-review)
    const conflictTurns = createRoutedTurns([
      {
        match: (s) => s.includes('verdict'),
        turns: [
          () => ({ text: '{"verdict":"approve","findings":[]}', structured: { verdict: 'approve', findings: [] }, toolCalls: [], usage: { inputTokens: 150, outputTokens: 30, costUsd: 0.0005 }, modelId: 'scripted-rev', finishReason: 'stop' }),
          () => ({ text: '{"verdict":"approve","findings":[]}', structured: { verdict: 'approve', findings: [] }, toolCalls: [], usage: { inputTokens: 150, outputTokens: 30, costUsd: 0.0005 }, modelId: 'scripted-rev', finishReason: 'stop' }),
        ],
      },
      {
        match: (s) => s.includes('[DRIFT-A]'),
        turns: [
          () =>
            reply([
              {
                id: 'da1',
                toolName: 'repo.edit_file',
                args: {
                  path: 'src/domain/discount.js',
                  oldText: '  const discountAmount = roundCurrency(subtotal * (effectivePct / 100));\n  return {\n    effectivePct,\n    discountAmount,\n    discountedSubtotal: roundCurrency(subtotal - discountAmount),\n  };',
                  newText: '  const discountTotal = roundCurrency(subtotal * (effectivePct / 100));\n  return {\n    effectivePct,\n    discountTotal,\n    discountedSubtotal: roundCurrency(subtotal - discountTotal),\n  };',
                },
              },
              {
                id: 'da2',
                toolName: 'repo.edit_file',
                args: { path: 'src/services/checkout.js', oldText: 'discountAmount: discount.discountAmount,', newText: 'discountAmount: discount.discountTotal,' },
              },
              {
                id: 'da3',
                toolName: 'repo.edit_file',
                args: { path: 'test/pricing.test.js', oldText: 'stacked.discountAmount', newText: 'stacked.discountTotal' },
              },
            ]),
          () => reply([{ id: 'da4', toolName: 'repo.run_tests', args: {} }]),
          () => reply([], 'Refactored discountTotal.'),
        ],
      },
      {
        match: (s) => s.includes('[DRIFT-B]'),
        turns: [
          () =>
            reply([
              {
                id: 'db1',
                toolName: 'repo.edit_file',
                args: {
                  path: 'src/api/orders.js',
                  oldText: "import { processCheckout } from '../services/checkout.js';",
                  newText: "import { calculateDiscount } from '../domain/discount.js';\nimport { processCheckout } from '../services/checkout.js';",
                },
              },
              {
                id: 'db2',
                toolName: 'repo.edit_file',
                args: {
                  path: 'src/api/orders.js',
                  oldText: '  return { status: 200, body: order };\n}',
                  newText: '  return { status: 200, body: order };\n}\n\nexport function previewDiscountHandler(s, o = {}) {\n  const r = calculateDiscount(s, o);\n  return { status: 200, body: { discount: r.discountAmount } };\n}',
                },
              },
              {
                id: 'db3',
                toolName: 'repo.edit_file',
                args: {
                  path: 'test/api.test.js',
                  oldText: "import { createOrderHandler, getOrderHandler } from '../src/api/orders.js';",
                  newText: "import { createOrderHandler, getOrderHandler, previewDiscountHandler } from '../src/api/orders.js';",
                },
              },
              {
                id: 'db4',
                toolName: 'repo.edit_file',
                args: {
                  path: 'test/api.test.js',
                  oldText: "    assert.equal(getOrderHandler(store, 'ord_9999').status, 404);\n  });\n});",
                  newText: "    assert.equal(getOrderHandler(store, 'ord_9999').status, 404);\n  });\n  it('previews discount', () => { assert.equal(previewDiscountHandler(200, { couponPct: 10 }).body.discount, 20); });\n});",
                },
              },
            ]),
          () => reply([{ id: 'db5', toolName: 'repo.run_tests', args: {} }]),
          () => reply([], 'Added previewDiscountHandler.'),
        ],
      },
      {
        match: (s) => s.includes('[BP-INTEGRATOR]'),
        turns: [
          () =>
            reply([
              {
                id: 'bi1',
                toolName: 'repo.edit_file',
                args: { path: 'src/api/orders.js', oldText: 'discount: r.discountAmount', newText: 'discount: r.discountTotal' },
              },
            ]),
          () => reply([{ id: 'bi2', toolName: 'repo.run_tests', args: {} }]),
          () => reply([], 'Healed discountTotal semantic drift and verified tests.'),
        ],
      },
    ]);

    await runBlueprintScenario({
      name: 'semantic-drift-recovery',
      tmpRoot,
      cliOpts,
      zeroLlmSteps: ['preflight', 'integrate-gate', 're-verify-gate'],
      scriptedTurns: conflictTurns,
      buildSteps: () => [
        {
          id: 'preflight',
          title: 'Deterministic Preflight',
          prompt: 'Run preflight',
          workerRole: 'preflight',
          procedureInput: { resourceScope: 'delivery:drift' },
        },
        {
          id: 'worker-a',
          title: 'Worker A (discountTotal refactor)',
          prompt: '[DRIFT-A] Rename discountAmount to discountTotal.',
          dependsOn: ['preflight'],
          workerRole: 'worker',
          agentDefId: 'delivery-worker@v1',
        },
        {
          id: 'worker-b',
          title: 'Worker B (previewDiscountHandler)',
          prompt: '[DRIFT-B] Add previewDiscountHandler.',
          dependsOn: ['preflight'],
          workerRole: 'worker',
          agentDefId: 'delivery-worker@v1',
        },
        {
          id: 'integrate-gate',
          title: 'Deterministic Integration Gate',
          prompt: 'Integrate parallel archives',
          dependsOn: ['worker-a', 'worker-b'],
          workerRole: 'integrator-gate',
          procedureInput: {
            archiveArtifactIds: [
              { $fromStep: 'worker-a', select: 'artifactId', contentType: TREE_DELTA_CONTENT_TYPE },
              { $fromStep: 'worker-b', select: 'artifactId', contentType: TREE_DELTA_CONTENT_TYPE },
            ],
            conflictStrategy: 'ast-merge-3way',
            checkSymbolDrift: true,
            command: VERIFY_CMD,
            args: VERIFY_ARGS,
          },
        },
        {
          id: 'conflict-resolver',
          title: 'Conditional Conflict Resolver',
          prompt: '[BP-INTEGRATOR] Resolve semantic drift detected by integrate-gate.',
          dependsOn: ['integrate-gate'],
          workerRole: 'integrator',
          agentDefId: 'delivery-integrator@v1',
          when: { $fromStep: 'integrate-gate', path: 'passed', equals: false },
          contextFromSteps: [{ $fromStep: 'integrate-gate', select: 'structuredOutput', label: 'integration-report' }],
        },
        {
          id: 're-verify-gate',
          title: 'Deterministic Re-Verify Gate (0 LLM)',
          prompt: 'Re-verify healed archive after conflict-resolver',
          dependsOn: ['conflict-resolver'],
          workerRole: 're-verify-gate',
          when: { $fromStep: 'integrate-gate', path: 'passed', equals: false },
          procedureInput: {
            archiveArtifactId: { $fromStep: 'conflict-resolver', select: 'artifactId', contentType: TREE_DELTA_CONTENT_TYPE },
            command: VERIFY_CMD,
            args: VERIFY_ARGS,
          },
        },
      ],
      afterPlan: async ({ session, ctx, finishedPlan, repoDir, state, tasks }) => {
        assert.equal(finishedPlan.status, 'completed');
        const gateTask = await tasks.getTask(ctx, finishedPlan.steps.find((s) => s.id === 'integrate-gate').taskId);
        assert.equal(gateTask.structuredOutput?.passed, false);
        assert.equal(gateTask.structuredOutput?.symbolDriftDetected, true);

        const resolverStep = finishedPlan.steps.find((s) => s.id === 'conflict-resolver');
        assert.equal(resolverStep?.status, 'completed', 'conflict-resolver must execute and succeed when integrate-gate fails');

        const reVerifyStep = finishedPlan.steps.find((s) => s.id === 're-verify-gate');
        assert.equal(reVerifyStep?.status, 'completed', 're-verify-gate must run deterministically after conflict-resolver');
        const reVerifyTask = await tasks.getTask(ctx, reVerifyStep.taskId);
        assert.equal(reVerifyTask.structuredOutput?.passed, true, 're-verify-gate must produce trusted passed: true verdict');

        // Review and commit the healed archive
        const healedId = state.latestArchiveByTask.get(resolverStep.taskId);
        assert.ok(healedId);
        const review = session.port(REVIEW_PORT);
        const tools = session.port(TOOLS_PORT);
        const applyArgs = { archiveArtifactId: healedId, commitMessage: 'Deliver healed semantic drift patch' };
        const revReq = await review.requestReview(ctx, {
          subjectKind: 'action',
          subjectId: 'repo.apply_patch',
          artifactIds: [healedId],
          argsHash: sha256Hex(stableJson(applyArgs)),
          instructions: 'Review healed patch and return JSON verdict.',
        });
        await session.flushEvents();
        for (const revTaskId of revReq.reviewerTaskIds) {
          await tasks.runTask(ctx, revTaskId);
        }
        await session.flushEvents();
        const applyRes = await tools.invoke(ctx, { toolName: 'repo.apply_patch', args: applyArgs });
        assert.equal(applyRes.status, 'ok', `repo.apply_patch failed: ${JSON.stringify(applyRes)}`);
        execFileSync(process.execPath, VERIFY_ARGS, { cwd: repoDir, stdio: 'ignore' });
      },
    });

    await runWebhookAndSagaScenarios(tmpRoot, cliOpts);

    console.log('PASS delivery-blueprint:');
    console.log('  ✔ preflight, integrate-gate, and re-verify-gate executed with 0 LLM tokens');
    console.log('  ✔ parallel workers received frozen blackboard contracts and merged cleanly via ast-merge-3way');
    console.log('  ✔ semantic drift triggered conditional conflict-resolver, 0-LLM re-verify-gate, independent review, and green commit');
    console.log('  ✔ HMAC-signed webhook intake (webhooks.yaml) admitted tainted tasks and rejected bad signatures/replays');
    console.log('  ✔ saga@1 automatically compensated external side effects in strict reverse order on downstream failure');
    if (cliOpts.adapter === 'acp') {
      console.log('  ✔ ACP interactive-session adapter executed and exported verified tree-delta archive');
    }
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
