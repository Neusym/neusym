import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { ARTIFACTS_PORT, type ArtifactsPort } from '@nsym/contract-artifacts';
import { BLOBS_PORT, type BlobsEngine } from '@nsym/contract-blobs';
import { GOALS_PORT, type GoalsPort } from '@nsym/contract-goals';
import { RUNNER_CONTRACT, type RunnerEngine, type RunnerExecRequest } from '@nsym/contract-runner';
import { POINT_TASK_COMPLETE, TASKS_POINTS, TASKS_PORT, type TasksPort } from '@nsym/contract-tasks';
import { TOOLS_PORT, type ToolsPort } from '@nsym/contract-tools';
import memoryBlobsEngine from '@nsym/engine-blobs-memory';
import inprocBusEngine from '@nsym/engine-bus-inproc';
import scriptedCliHarnessEngine from '@nsym/engine-cli-harness-scripted';
import processRunnerEngine from '@nsym/engine-runner-process';
import memoryStoreEngine from '@nsym/engine-store-memory';
import artifactsKit from '@nsym/kit-artifacts';
import cliExecutorKit from '@nsym/kit-cli-executor';
import completionGateKit from '@nsym/kit-completion-gate';
import goalsKit from '@nsym/kit-goals';
import procedureExecutorKit from '@nsym/kit-procedure-executor';
import tasksKit from '@nsym/kit-tasks';
import toolGatewayKit from '@nsym/kit-tool-gateway';
import { EMPTY_CONFIG_SCHEMA, type EngineDefinition, type KitDefinition } from '@nsym/sdk';
import { bootKitInIsolation, createBaseplateHarness, SeqIdGenerator } from '@nsym/testkit';
import sandboxKit, {
  CODE_SANDBOX_VERIFY_COMMAND_NOT_ALLOWED,
  SANDBOX_VERIFY_ARCHIVE_TOOL,
} from '../src/index.js';

const engines = (): Map<string, EngineDefinition> =>
  new Map<string, EngineDefinition>([
    ['store', memoryStoreEngine],
    ['bus', inprocBusEngine],
    ['blobs', memoryBlobsEngine],
    ['runner', processRunnerEngine],
  ]);

describe('@nsym/kit-sandbox (standalone isolation)', () => {
  it('bounds inline stdout to maxExecInlineBytes, stores overflow & patches in blobs@1, and enforces allowedCommands', async () => {
    const h = await bootKitInIsolation(sandboxKit, {
      level: 'draft',
      engineDefinitions: engines(),
      extraKits: [toolGatewayKit],
      kitConfig: { maxExecInlineBytes: 32, allowedCommands: [process.execPath] },
    });
    try {
      const ctx = h.kernel.createContext({ tenantId: 'tenant-a' });
      const tools = h.kernel.requirePort<ToolsPort>(TOOLS_PORT);
      const blobs = h.kernel.requirePort<BlobsEngine>(BLOBS_PORT);

      // Disallowed command is refused
      const blocked = await tools.invoke(ctx, {
        toolName: 'sandbox.exec',
        args: { command: 'rm', args: ['-rf', '/'] },
      });
      assert.equal(blocked.status, 'error');
      assert.ok(blocked.reason?.includes('allowedCommands'));

      // Output exceeding maxExecInlineBytes is truncated inline and spilled to blobs@1; patches stored in blobs@1
      const res = await tools.invoke(ctx, {
        toolName: 'sandbox.exec',
        args: {
          command: process.execPath,
          args: ['-e', 'require("fs").writeFileSync("patch.txt","updated");process.stdout.write("A".repeat(100));'],
          extractPatch: true,
        },
      });
      assert.equal(res.status, 'ok');
      assert.equal(res.untrusted, true);
      assert.equal(res.data?.stdoutTruncated, true);
      assert.equal((res.data?.stdout as string).length, 32);
      const outSha = res.data?.stdoutBlobSha256 as string;
      const patchSha = res.data?.patchBlobSha256 as string;
      assert.ok(outSha && patchSha);

      // Spilled under the calling tenant only.
      const fullOut = await blobs.get('tenant-a', outSha);
      assert.equal(new TextDecoder().decode(fullOut?.data), 'A'.repeat(100));
      assert.equal(await blobs.has('tenant-b', outSha), false);
      const fullPatch = await blobs.get('tenant-a', patchSha);
      const parsedPatch = JSON.parse(new TextDecoder().decode(fullPatch?.data)) as { path: string; content: string }[];
      assert.equal(parsedPatch[0]?.path, 'patch.txt');
      assert.equal(parsedPatch[0]?.content, 'updated');
    } finally {
      await h.stop();
    }
  });

  it('enforces allowedWorkspaces, defaultWorkspace, cwd safety, fail-closed allowedImages, maxTimeoutMs, and patchesTruncated', async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'nsym-sbx-ws-'));
    try {
      const wsOne = join(tmpRoot, 'ws-one');
      const wsTwo = join(tmpRoot, 'ws-two');
      mkdirSync(join(wsOne, 'pkg'), { recursive: true });
      mkdirSync(wsTwo, { recursive: true });
      writeFileSync(join(wsOne, 'pkg', 'hello.txt'), 'from-ws-one', 'utf8');
      writeFileSync(join(wsTwo, 'hello.txt'), 'from-ws-two', 'utf8');

      // 1. Fail-closed allowedImages: without allowedImages configured, specifying `image` is refused
      const hNoImg = await bootKitInIsolation(sandboxKit, {
        level: 'draft',
        engineDefinitions: engines(),
        extraKits: [toolGatewayKit],
        bindingOverrides: {
          runner: {
            config: {
              testOnly: true,
              maxPatchFileBytes: 1024,
              workspaces: {
                one: { baseDir: wsOne },
                two: { baseDir: wsTwo },
              },
            },
          },
        },
        kitConfig: {
          defaultWorkspace: 'one',
          allowedWorkspaces: ['one'],
          maxTimeoutMs: 5000,
        },
      });
      try {
        const ctx = hNoImg.kernel.createContext({ tenantId: 't1' });
        const tools = hNoImg.kernel.requirePort<ToolsPort>(TOOLS_PORT);

        const imgRefused = await tools.invoke(ctx, {
          toolName: 'sandbox.exec',
          args: { command: process.execPath, args: ['-e', 'console.log(1)'], image: 'node:22-alpine' },
        });
        assert.equal(imgRefused.status, 'error');
        assert.match(imgRefused.reason ?? '', /allowedImages/);

        const wsRefused = await tools.invoke(ctx, {
          toolName: 'sandbox.exec',
          args: { command: process.execPath, args: ['-e', 'console.log(1)'], workspace: 'two' },
        });
        assert.equal(wsRefused.status, 'error');
        assert.match(wsRefused.reason ?? '', /allowedWorkspaces/);

        const cwdRefused = await tools.invoke(ctx, {
          toolName: 'sandbox.exec',
          args: { command: process.execPath, args: ['-e', 'console.log(1)'], cwd: '../escape' },
        });
        assert.equal(cwdRefused.status, 'error');
        assert.match(cwdRefused.reason ?? '', /unsafe/i);

        const timeoutRefused = await tools.invoke(ctx, {
          toolName: 'sandbox.exec',
          args: { command: process.execPath, args: ['-e', 'console.log(1)'], timeoutMs: 6000 },
        });
        assert.equal(timeoutRefused.status, 'invalid_args');

        // Uses defaultWorkspace ('one') and cwd ('pkg') and reports patchesTruncated when oversized
        const ok = await tools.invoke(ctx, {
          toolName: 'sandbox.exec',
          args: {
            command: process.execPath,
            args: [
              '-e',
              "const fs=require('node:fs');console.log(fs.readFileSync('hello.txt','utf8'));fs.writeFileSync('big.txt','X'.repeat(1500));",
            ],
            cwd: 'pkg',
            extractPatch: true,
          },
        });
        assert.equal(ok.status, 'ok', ok.reason ?? '');
        assert.equal((ok.data?.stdout as string).trim(), 'from-ws-one');
        assert.equal(ok.data?.patchesTruncated, true);
      } finally {
        await hNoImg.stop();
      }

      // 2. When allowedImages is configured, allowed images pass through to runner.exec
      const seenRequests: RunnerExecRequest[] = [];
      const stubRunnerDef: EngineDefinition<RunnerEngine> = {
        manifest: {
          id: 'runner-stub',
          version: '0.1.0',
          port: 'runner@1',
          profile: 'test',
          network: false,
          capabilities: ['offline-container'],
          requires: [],
          description: 'Stub runner verifying image forwarding',
          configSchema: { type: 'object', additionalProperties: false, properties: {} },
        },
        contract: RUNNER_CONTRACT,
        create() {
          return {
            async exec(request) {
              seenRequests.push(request);
              return {
                exitCode: 0,
                stdout: 'ok',
                stderr: '',
                stdoutTruncated: false,
                stderrTruncated: false,
                timedOut: false,
                durationMs: 1,
              };
            },
          };
        },
      };
      const hImage = await bootKitInIsolation(sandboxKit, {
        level: 'draft',
        engineDefinitions: new Map<string, EngineDefinition>([
          ['store', memoryStoreEngine],
          ['bus', inprocBusEngine],
          ['blobs', memoryBlobsEngine],
          ['runner', stubRunnerDef],
        ]),
        extraKits: [toolGatewayKit],
        kitConfig: {
          allowedImages: ['node:22-bookworm'],
        },
      });
      try {
        const ctx = hImage.kernel.createContext({ tenantId: 't1' });
        const tools = hImage.kernel.requirePort<ToolsPort>(TOOLS_PORT);
        const res = await tools.invoke(ctx, {
          toolName: 'sandbox.exec',
          args: { command: 'node', image: 'node:22-bookworm' },
        });
        assert.equal(res.status, 'ok');
        assert.equal(seenRequests[0]?.image, 'node:22-bookworm');
      } finally {
        await hImage.stop();
      }
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('verifies cli-executor tree-delta archives via sandbox.verify_archive and emits trusted scalar evidence accepted by completion-gate', async () => {
    // 1. Fail closed at boot if enableArchiveVerify is true without allowedVerifyCommands.
    await assert.rejects(
      () =>
        bootKitInIsolation(sandboxKit, {
          level: 'draft',
          engineDefinitions: engines(),
          extraKits: [toolGatewayKit, artifactsKit],
          kitConfig: { enableArchiveVerify: true },
        }),
      /allowedVerifyCommands/
    );

    const tmpRoot = mkdtempSync(join(tmpdir(), 'nsym-sbx-verify-'));
    try {
      const baseDir = join(tmpRoot, 'repo');
      const sessionRootDir = join(tmpRoot, 'sessions');
      mkdirSync(baseDir, { recursive: true });
      writeFileSync(join(baseDir, 'math.cjs'), 'module.exports = { add: (a, b) => a - b };\n', 'utf8');
      writeFileSync(
        join(baseDir, 'check.cjs'),
        'const { add } = require("./math.cjs"); if (add(2, 3) !== 5) { console.error("bad sum"); process.exit(1); } console.log("secret-free stdout check passed");\n',
        'utf8'
      );

      let storeInst: Awaited<ReturnType<typeof memoryStoreEngine.create>> | undefined;
      let blobsInst: Awaited<ReturnType<typeof memoryBlobsEngine.create>> | undefined;
      const sharedStore: EngineDefinition = {
        ...memoryStoreEngine,
        create: async (env, cfg) => (storeInst ??= await memoryStoreEngine.create(env, cfg)),
      };
      const sharedBlobs: EngineDefinition = {
        ...memoryBlobsEngine,
        // Shared across both workspaces: the first workspace's stop() must not clear the archive blob.
        create: async (env, cfg) => ({ ...(blobsInst ??= await memoryBlobsEngine.create(env, cfg)), close: async () => {} }),
      };

      let runnerRef!: RunnerEngine;
      const wrappedRunner: EngineDefinition<RunnerEngine> = {
        ...processRunnerEngine,
        async create(env, cfg) {
          runnerRef = await processRunnerEngine.create(env, cfg);
          return runnerRef;
        },
      };

      const allowCompleteBuilder: KitDefinition = {
        manifest: {
          id: 'allow-builder-complete',
          version: '0.1.0',
          needs: { minLevel: 'draft' },
          provides: [],
          requires: [],
          optional: [],
          owns: [],
          collections: [],
          runs: [],
          authorityFor: [POINT_TASK_COMPLETE],
          contributes: [{ point: POINT_TASK_COMPLETE, kind: 'guard', stage: 'allow', phase: 'authority' }],
          events: { publishes: [], listens: [] },
          configSchema: EMPTY_CONFIG_SCHEMA,
        },
        contracts: { points: TASKS_POINTS },
        create: () => ({ guards: { allow: () => ({ decision: 'allow' as const }) } }),
      };

      // Workspace 1: cli-executor fixes math.cjs and saves untrusted tree-delta archive artifact.
      const hBuilder = await createBaseplateHarness({
        ids: new SeqIdGenerator({ namespace: 'builder' }),
        level: 'draft',
        levelRules: [],
        engineDefinitions: new Map<string, EngineDefinition>([
          ['store', sharedStore],
          ['bus', inprocBusEngine],
          ['blobs', sharedBlobs],
          ['runner', wrappedRunner],
          ['cli-harness', scriptedCliHarnessEngine],
        ]),
        bindingOverrides: {
          runner: {
            config: {
              testOnly: true,
              sessionRootDir,
              workspaces: { main: { baseDir } },
            },
          },
        },
        runtimeOverrides: {
          'cli-harness': {
            defaultRun: async (req: { sessionId: string; claimEpoch: number }) => {
              await runnerRef.execInSession!({
                tenantId: 't1',
                sessionId: req.sessionId,
                claimEpoch: req.claimEpoch,
                command: process.execPath,
                args: ['-e', 'require("fs").writeFileSync("math.cjs", "module.exports = { add: (a, b) => a + b };\\n")'],
              });
              return { result: { status: 'ok', output: 'fixed math.cjs', exitCode: 0 } };
            },
          },
        },
        kits: [tasksKit, artifactsKit, cliExecutorKit, allowCompleteBuilder],
        kitConfigs: { 'cli-executor': { defaultSession: { workspace: 'main' } } },
      });

      let archiveArtifactId = '';
      try {
        const bCtx = hBuilder.kernel.createContext({ tenantId: 't1', actorId: 'builder-1' });
        const bTasks = hBuilder.kernel.requirePort<TasksPort>(TASKS_PORT);
        const bArtifacts = hBuilder.kernel.requirePort<ArtifactsPort>(ARTIFACTS_PORT);

        const buildTask = await bTasks.createTask(bCtx, { prompt: 'Fix add()' });
        const buildDone = await bTasks.runTask(bCtx, buildTask.id);
        assert.equal(buildDone.status, 'completed');

        const list = await bArtifacts.listArtifacts(bCtx, { taskId: buildTask.id });
        const archiveArt = list.find((a) => a.contentType === 'application/vnd.nsym.tree-delta+json');
        assert.ok(archiveArt);
        assert.notEqual(archiveArt.trusted, true, 'cli-executor archive starts untrusted');
        archiveArtifactId = archiveArt.id;
      } finally {
        await hBuilder.stop();
      }

      // Workspace 2: procedure-executor runs sandbox.verify_archive, minting trusted scalar evidence checked by completion-gate!
      const hVerifier = await createBaseplateHarness({
        ids: new SeqIdGenerator({ namespace: 'verifier' }),
        level: 'draft',
        levelRules: [],
        engineDefinitions: new Map<string, EngineDefinition>([
          ['store', sharedStore],
          ['bus', inprocBusEngine],
          ['blobs', sharedBlobs],
          ['runner', processRunnerEngine],
        ]),
        bindingOverrides: {
          runner: {
            config: {
              testOnly: true,
              sessionRootDir,
              workspaces: { main: { baseDir } },
            },
          },
        },
        kits: [
          tasksKit,
          goalsKit,
          artifactsKit,
          toolGatewayKit,
          sandboxKit,
          procedureExecutorKit,
          completionGateKit,
        ],
        kitConfigs: {
          tasks: {
            allowedCreateRoles: ['default', 'verifier'],
          },
          sandbox: {
            defaultWorkspace: 'main',
            allowedWorkspaces: ['main'],
            enableArchiveVerify: true,
            allowedVerifyCommands: [{ command: process.execPath, args: ['check.cjs'] }],
          },
          'procedure-executor': {
            tools: { verifier: SANDBOX_VERIFY_ARCHIVE_TOOL },
          },
        },
      });

      try {
        const vCtx = hVerifier.kernel.createContext({ tenantId: 't1', actorId: 'verifier-1' });
        const vTools = hVerifier.kernel.requirePort<ToolsPort>(TOOLS_PORT);
        const vGoals = hVerifier.kernel.requirePort<GoalsPort>(GOALS_PORT);
        const vTasks = hVerifier.kernel.requirePort<TasksPort>(TASKS_PORT);
        const vArtifacts = hVerifier.kernel.requirePort<ArtifactsPort>(ARTIFACTS_PORT);
        const vBlobs = hVerifier.kernel.requirePort<BlobsEngine>(BLOBS_PORT);

        // Non-allowlisted verify command is rejected with SANDBOX_VERIFY_COMMAND_NOT_ALLOWED.
        const deniedCmd = await vTools.invoke(vCtx, {
          toolName: SANDBOX_VERIFY_ARCHIVE_TOOL,
          args: { archiveArtifactId, command: 'sh', args: ['-c', 'echo bad'] },
        });
        assert.equal(deniedCmd.status, 'error');
        assert.equal(deniedCmd.code, CODE_SANDBOX_VERIFY_COMMAND_NOT_ALLOWED);

        // The allowlisted command with free arguments or another working directory is refused too:
        // otherwise `node -e 0` would mint a trusted passed: true.
        for (const attempt of [
          { args: ['-e', '0'] },
          { args: [] },
          { args: ['check.cjs'], cwd: 'sub' },
        ]) {
          const denied = await vTools.invoke(vCtx, {
            toolName: SANDBOX_VERIFY_ARCHIVE_TOOL,
            args: { archiveArtifactId, command: process.execPath, ...attempt },
          });
          assert.equal(denied.status, 'error', JSON.stringify(attempt));
          assert.equal(denied.code, CODE_SANDBOX_VERIFY_COMMAND_NOT_ALLOWED);
        }

        // Goal requires trusted evidence { passed: true }.
        const goal = await vGoals.createGoal(vCtx, {
          title: 'Verify candidate archive passes check.cjs',
          kind: 'finite',
          requireEvidence: true,
          acceptanceCriteria: [
            {
              id: 'c-verify-pass',
              description: 'Verification command exited 0',
              requiredEvidenceFields: [{ path: 'passed', equals: true }],
            },
          ],
        });

        const verifyTask = await vTasks.createTask(vCtx, {
          prompt: 'Verify archive artifact',
          goalId: goal.id,
          workerRole: 'verifier',
          procedureInput: {
            archiveArtifactId,
            command: process.execPath,
            args: ['check.cjs'],
          },
        });
        const verifyDone = await vTasks.runTask(vCtx, verifyTask.id);
        assert.equal(verifyDone.status, 'completed', verifyDone.haltReason ?? '');

        const evidenceList = await vArtifacts.listArtifacts(vCtx, { taskId: verifyTask.id });
        assert.equal(evidenceList.length, 1);
        assert.equal(evidenceList[0]!.trusted, true);
        const content = await vArtifacts.getArtifactContent(vCtx, evidenceList[0]!.id);
        const parsed = JSON.parse(content!.text!) as Record<string, unknown>;
        assert.equal(parsed.passed, true);
        assert.equal(parsed.exitCode, 0);
        assert.equal(parsed.timedOut, false);
        assert.equal(parsed.archiveArtifactId, archiveArtifactId);
        assert.equal(typeof parsed.archiveTaskId, 'string', 'verdict names the task that produced the archive');
        assert.equal(parsed.command, process.execPath);
        assert.deepEqual(parsed.args, ['check.cjs']);
        assert.equal('stdout' in parsed, false, 'trusted scalar evidence must omit raw stdout');
        assert.equal('stderr' in parsed, false, 'trusted scalar evidence must omit raw stderr');
        assert.equal(typeof parsed.stdoutBlobSha256, 'string');
        const outBlob = await vBlobs.get('t1', parsed.stdoutBlobSha256 as string);
        assert.match(new TextDecoder().decode(outBlob?.data), /check passed/);
      } finally {
        await hVerifier.stop();
      }
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
