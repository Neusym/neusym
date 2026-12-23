import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { ARTIFACTS_PORT, type ArtifactsPort } from '@neusym/contract-artifacts';
import { BLOBS_PORT, type BlobsDriver } from '@neusym/contract-blobs';
import { GOALS_PORT, type GoalsPort } from '@neusym/contract-goals';
import { RUNNER_CONTRACT, type RunnerDriver, type RunnerExecRequest } from '@neusym/contract-runner';
import { REDACTOR_CONTRACT, REDACTOR_PORT, type RedactorPort } from '@neusym/contract-redactor';
import { POINT_TASK_COMPLETE, TASKS_POINTS, TASKS_PORT, type TasksPort } from '@neusym/contract-tasks';
import { TOOLS_PORT, type ToolsPort } from '@neusym/contract-tools';
import memoryBlobsDriver from '@neusym/driver-blobs-memory';
import inprocBusDriver from '@neusym/driver-bus-inproc';
import scriptedCliHarnessDriver from '@neusym/driver-cli-harness-scripted';
import processRunnerDriver from '@neusym/driver-runner-process';
import memoryStoreDriver from '@neusym/driver-store-memory';
import artifactsKit from '@neusym/kit-artifacts';
import cliExecutorKit from '@neusym/kit-cli-executor';
import completionGateKit from '@neusym/kit-completion-gate';
import goalsKit from '@neusym/kit-goals';
import procedureExecutorKit from '@neusym/kit-procedure-executor';
import tasksKit from '@neusym/kit-tasks';
import toolGatewayKit from '@neusym/kit-tool-gateway';
import { EMPTY_CONFIG_SCHEMA, type DriverDefinition, type KitDefinition } from '@neusym/sdk';
import { bootKitInIsolation, createBaseplateHarness, SeqIdGenerator } from '@neusym/testkit';
import sandboxKit, {
  CODE_SANDBOX_VERIFY_COMMAND_NOT_ALLOWED,
  SANDBOX_INTEGRATE_ARCHIVES_TOOL,
  SANDBOX_VERIFY_ARCHIVE_TOOL,
} from '../src/index.js';

const drivers = (): Map<string, DriverDefinition> =>
  new Map<string, DriverDefinition>([
    ['store', memoryStoreDriver],
    ['bus', inprocBusDriver],
    ['blobs', memoryBlobsDriver],
    ['runner', processRunnerDriver],
  ]);

describe('@neusym/kit-sandbox (standalone isolation)', () => {
  it('bounds inline stdout to maxExecInlineBytes, stores overflow & patches in blobs@1, and enforces allowedCommands', async () => {
    const h = await bootKitInIsolation(sandboxKit, {
      level: 'draft',
      driverDefinitions: drivers(),
      extraKits: [toolGatewayKit],
      kitConfig: { maxExecInlineBytes: 32, allowedCommands: [process.execPath] },
    });
    try {
      const ctx = h.kernel.createContext({ tenantId: 'tenant-a' });
      const tools = h.kernel.requirePort<ToolsPort>(TOOLS_PORT);
      const blobs = h.kernel.requirePort<BlobsDriver>(BLOBS_PORT);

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
    const tmpRoot = mkdtempSync(join(tmpdir(), 'neusym-sbx-ws-'));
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
        driverDefinitions: drivers(),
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
      const stubRunnerDef: DriverDefinition<RunnerDriver> = {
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
        driverDefinitions: new Map<string, DriverDefinition>([
          ['store', memoryStoreDriver],
          ['bus', inprocBusDriver],
          ['blobs', memoryBlobsDriver],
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
          driverDefinitions: drivers(),
          extraKits: [toolGatewayKit, artifactsKit],
          kitConfig: { enableArchiveVerify: true },
        }),
      /allowedVerifyCommands/
    );

    const tmpRoot = mkdtempSync(join(tmpdir(), 'neusym-sbx-verify-'));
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

      let storeInst: Awaited<ReturnType<typeof memoryStoreDriver.create>> | undefined;
      let blobsInst: Awaited<ReturnType<typeof memoryBlobsDriver.create>> | undefined;
      const sharedStore: DriverDefinition = {
        ...memoryStoreDriver,
        create: async (env, cfg) => (storeInst ??= await memoryStoreDriver.create(env, cfg)),
      };
      const sharedBlobs: DriverDefinition = {
        ...memoryBlobsDriver,
        // Shared across both workspaces: the first workspace's stop() must not clear the archive blob.
        create: async (env, cfg) => ({ ...(blobsInst ??= await memoryBlobsDriver.create(env, cfg)), close: async () => {} }),
      };

      let runnerRef!: RunnerDriver;
      const wrappedRunner: DriverDefinition<RunnerDriver> = {
        ...processRunnerDriver,
        async create(env, cfg) {
          runnerRef = await processRunnerDriver.create(env, cfg);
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
        driverDefinitions: new Map<string, DriverDefinition>([
          ['store', sharedStore],
          ['bus', inprocBusDriver],
          ['blobs', sharedBlobs],
          ['runner', wrappedRunner],
          ['cli-harness', scriptedCliHarnessDriver],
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
        const archiveArt = list.find((a) => a.contentType === 'application/vnd.neusym.tree-delta+json');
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
        driverDefinitions: new Map<string, DriverDefinition>([
          ['store', sharedStore],
          ['bus', inprocBusDriver],
          ['blobs', sharedBlobs],
          ['runner', processRunnerDriver],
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
        const vBlobs = hVerifier.kernel.requirePort<BlobsDriver>(BLOBS_PORT);

        // Non-allowlisted verify command is rejected with SANDBOX_VERIFY_COMMAND_NOT_ALLOWED.
        const deniedCmd = await vTools.invoke(vCtx, {
          toolName: SANDBOX_VERIFY_ARCHIVE_TOOL,
          args: { archiveArtifactId, command: 'sh', args: ['-c', 'echo bad'] },
        });
        assert.equal(deniedCmd.status, 'error');
        assert.equal(deniedCmd.code, CODE_SANDBOX_VERIFY_COMMAND_NOT_ALLOWED);
        assert.equal(deniedCmd.untrusted, false, 'a refusal in the kit\'s own words does not taint the run');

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

        const verifyArtifacts = await vArtifacts.listArtifacts(vCtx, { taskId: verifyTask.id });
        const evidenceArts = verifyArtifacts.filter((a) => a.kind === 'evidence');
        assert.equal(evidenceArts.length, 1);
        assert.equal(evidenceArts[0]!.trusted, true);
        const content = await vArtifacts.getArtifactContent(vCtx, evidenceArts[0]!.id);
        const parsed = JSON.parse(content!.text!) as Record<string, unknown>;
        assert.equal(parsed.passed, true);
        assert.equal(parsed.exitCode, 0);
        assert.equal(parsed.timedOut, false);
        assert.equal(parsed.archiveArtifactId, archiveArtifactId);
        assert.match(String(parsed.resultDigestSha256), /^[0-9a-f]{64}$/);
        assert.equal(typeof parsed.archiveTaskId, 'string', 'verdict names the task that produced the archive');
        assert.equal(parsed.command, process.execPath);
        assert.deepEqual(parsed.args, ['check.cjs']);
        assert.equal('stdout' in parsed, false, 'trusted scalar evidence must omit raw stdout');
        assert.equal('stderr' in parsed, false, 'trusted scalar evidence must omit raw stderr');
        assert.equal(typeof parsed.stdoutBlobSha256, 'string');
        assert.equal(typeof parsed.logArtifactId, 'string', 'bounded untrusted log artifact id is recorded');
        const logArt = verifyArtifacts.find((a) => a.id === parsed.logArtifactId);
        assert.ok(logArt, 'log artifact saved under verify task');
        assert.equal(logArt.kind, 'data');
        assert.notEqual(logArt.trusted, true, 'verify log artifact must stay untrusted');
        const logContent = await vArtifacts.getArtifactContent(vCtx, logArt.id);
        assert.match(logContent?.text ?? '', /check passed/);
        const outBlob = await vBlobs.get('t1', parsed.stdoutBlobSha256 as string);
        assert.match(new TextDecoder().decode(outBlob?.data), /check passed/);
      } finally {
        await hVerifier.stop();
      }
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('supports dynamic baseDir (gated by allowBaseDir), archiveArtifactIds fan-in, and redacted untrusted verify log artifacts respecting capture', async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'neusym-sandbox-multi-'));
    const dossierDir = join(tmpRoot, 'dossier');
    const sessionRootA = join(tmpRoot, 'sessions-a');
    const sessionRootV = join(tmpRoot, 'sessions-v');
    mkdirSync(dossierDir, { recursive: true });
    writeFileSync(
      join(dossierDir, 'check-dossier.cjs'),
      `const fs = require('node:fs');
const a = fs.existsSync('sec-a.txt') ? fs.readFileSync('sec-a.txt', 'utf8').trim() : '';
const b = fs.existsSync('sec-b.txt') ? fs.readFileSync('sec-b.txt', 'utf8').trim() : '';
if (a === 'ALPHA_OK' && b === 'BETA_OK') {
  console.log('dossier checks passed');
  process.exit(0);
}
console.error('MISSING_SECTION: a=' + a + ' b=' + b + ' token=sk_live_verify_leak_999');
process.exit(1);
`,
      'utf8'
    );

    try {
      let storeInst: Awaited<ReturnType<typeof memoryStoreDriver.create>> | undefined;
      let blobsInst: Awaited<ReturnType<typeof memoryBlobsDriver.create>> | undefined;
      const storeDef: DriverDefinition = {
        ...memoryStoreDriver,
        create: async (env, cfg) => (storeInst ??= await memoryStoreDriver.create(env, cfg)),
      };
      const blobsDef: DriverDefinition = {
        ...memoryBlobsDriver,
        create: async (env, cfg) => ({ ...(blobsInst ??= await memoryBlobsDriver.create(env, cfg)), close: async () => {} }),
      };
      const allowAll: KitDefinition = {
        manifest: {
          id: 'allow-complete-multi',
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
        create: () => ({ guards: { allow: async () => ({ decision: 'allow' as const }) } }),
      };
      const stubSecrets: KitDefinition = {
        manifest: {
          id: 'stub-secrets-verify',
          version: '0.1.0',
          needs: { minLevel: 'draft' },
          provides: [REDACTOR_PORT],
          requires: [],
          optional: [],
          owns: [],
          collections: [],
          runs: [],
          authorityFor: [],
          contributes: [],
          events: { publishes: [], listens: [] },
          configSchema: EMPTY_CONFIG_SCHEMA,
        },
        contracts: { ports: [REDACTOR_CONTRACT] },
        create: () => {
          const port: RedactorPort = {
            warmTenant: async () => {},
            redactText: (_ctx, text) => text.replaceAll('sk_live_verify_leak_999', '[REDACTED]'),
            redactValue: <T,>(_ctx: unknown, v: T): T => v,
            containsSecret: (_ctx, text) => text.includes('sk_live_verify_leak_999'),
          };
          return { ports: { [REDACTOR_PORT]: port } };
        },
      };

      // Produce two disjoint archives against dossierDir.
      const hAuthor = await createBaseplateHarness({
        level: 'draft',
        levelRules: [],
        ids: new SeqIdGenerator({ namespace: 'auth' }),
        driverDefinitions: new Map<string, DriverDefinition>([
          ['store', storeDef],
          ['bus', inprocBusDriver],
          ['blobs', blobsDef],
          ['runner', processRunnerDriver],
          ['cli-harness', scriptedCliHarnessDriver],
        ]),
        bindingOverrides: {
          runner: {
            config: { testOnly: true, sessionRootDir: sessionRootA, workspaces: { dossier: { baseDir: dossierDir } } },
          },
        },
        runtimeOverrides: {
          'cli-harness': {
            runs: [
              {
                commands: [{ command: process.execPath, args: ['-e', "require('fs').writeFileSync('sec-a.txt','ALPHA_OK\\n')"] }],
                result: { status: 'ok', output: 'wrote a', exitCode: 0 },
              },
              {
                commands: [{ command: process.execPath, args: ['-e', "require('fs').writeFileSync('sec-b.txt','BETA_OK\\n')"] }],
                result: { status: 'ok', output: 'wrote b', exitCode: 0 },
              },
            ],
          },
        },
        kits: [tasksKit, artifactsKit, cliExecutorKit, allowAll],
        kitConfigs: { 'cli-executor': { defaultSession: { workspace: 'dossier' } } },
      });

      let artA!: string;
      let artB!: string;
      try {
        const aCtx = hAuthor.kernel.createContext({ tenantId: 't1', actorId: 'author-1' });
        const aTasks = hAuthor.kernel.requirePort<TasksPort>(TASKS_PORT);
        const aArtifacts = hAuthor.kernel.requirePort<ArtifactsPort>(ARTIFACTS_PORT);
        const tA = await aTasks.createTask(aCtx, { prompt: 'Write sec-a' });
        assert.equal((await aTasks.runTask(aCtx, tA.id)).status, 'completed');
        artA = (await aArtifacts.listArtifacts(aCtx, { taskId: tA.id }))[0]!.id;
        const tB = await aTasks.createTask(aCtx, { prompt: 'Write sec-b' });
        assert.equal((await aTasks.runTask(aCtx, tB.id)).status, 'completed');
        artB = (await aArtifacts.listArtifacts(aCtx, { taskId: tB.id }))[0]!.id;
      } finally {
        await hAuthor.stop();
      }

      // 1. Default allowBaseDir: false refuses baseDir.
      const hStrict = await bootKitInIsolation(sandboxKit, {
        level: 'draft',
        driverDefinitions: new Map<string, DriverDefinition>([
          ['store', storeDef],
          ['bus', inprocBusDriver],
          ['blobs', blobsDef],
          ['runner', processRunnerDriver],
        ]),
        bindingOverrides: {
          runner: { config: { testOnly: true, sessionRootDir: sessionRootV } },
        },
        extraKits: [toolGatewayKit, artifactsKit],
        kitConfig: {
          enableArchiveVerify: true,
          allowedVerifyCommands: [{ command: process.execPath, args: ['check-dossier.cjs'] }],
        },
      });
      try {
        const sCtx = hStrict.kernel.createContext({ tenantId: 't1', actorId: 'v-1' });
        const sTools = hStrict.kernel.requirePort<ToolsPort>(TOOLS_PORT);
        const denied = await sTools.invoke(sCtx, {
          toolName: SANDBOX_VERIFY_ARCHIVE_TOOL,
          args: {
            archiveArtifactId: artA,
            baseDir: dossierDir,
            command: process.execPath,
            args: ['check-dossier.cjs'],
          },
        });
        assert.equal(denied.status, 'error');
        assert.match(denied.reason ?? '', /allowBaseDir/);
      } finally {
        await hStrict.stop();
      }

      // 2. allowBaseDir: true + redactor@1: single archive fails with redacted untrusted logArtifactId; capture='metadata' skips log;
      //    archiveArtifactIds: [artA, artB] passes!
      const hVerify = await bootKitInIsolation(sandboxKit, {
        level: 'draft',
        driverDefinitions: new Map<string, DriverDefinition>([
          ['store', storeDef],
          ['bus', inprocBusDriver],
          ['blobs', blobsDef],
          ['runner', processRunnerDriver],
        ]),
        bindingOverrides: {
          runner: { config: { testOnly: true, sessionRootDir: sessionRootV, allowedMountRoots: [tmpRoot] } },
        },
        extraKits: [toolGatewayKit, artifactsKit, stubSecrets],
        kitConfig: {
          enableArchiveVerify: true,
          allowBaseDir: true,
          allowedVerifyCommands: [{ command: process.execPath, args: ['check-dossier.cjs'] }],
        },
      });
      try {
        const vTools = hVerify.kernel.requirePort<ToolsPort>(TOOLS_PORT);
        const vArtifacts = hVerify.kernel.requirePort<ArtifactsPort>(ARTIFACTS_PORT);

        const failCtx = hVerify.kernel.createContext({ tenantId: 't1', actorId: 'v-1', taskId: 'task-v-fail' });
        const failed = await vTools.invoke(failCtx, {
          toolName: SANDBOX_VERIFY_ARCHIVE_TOOL,
          args: {
            archiveArtifactId: artA,
            baseDir: dossierDir,
            command: process.execPath,
            args: ['check-dossier.cjs'],
          },
        });
        assert.equal(failed.status, 'ok', `verify failed: ${failed.code ?? ''} ${failed.reason ?? ''}`);
        const failData = failed.data as Record<string, unknown>;
        assert.equal(failData.passed, false);
        assert.equal('stderr' in failData, false);
        assert.equal(typeof failData.logArtifactId, 'string');
        const logArt = (await vArtifacts.getArtifactContent(failCtx, failData.logArtifactId as string))!;
        assert.equal(logArt.artifact.kind, 'data');
        assert.notEqual(logArt.artifact.trusted, true);
        assert.match(logArt.text ?? '', /MISSING_SECTION/);
        assert.equal((logArt.text ?? '').includes('sk_live_verify_leak_999'), false, 'verify log must redact secrets');
        assert.match(logArt.text ?? '', /\[REDACTED\]/);

        // capture='metadata' omits logArtifactId and does not save a log artifact.
        const metaCtx = hVerify.kernel.createContext({
          tenantId: 't1',
          actorId: 'v-1',
          taskId: 'task-v-meta',
          capture: 'metadata',
        });
        const metaRes = await vTools.invoke(metaCtx, {
          toolName: SANDBOX_VERIFY_ARCHIVE_TOOL,
          args: {
            archiveArtifactId: artA,
            baseDir: dossierDir,
            command: process.execPath,
            args: ['check-dossier.cjs'],
          },
        });
        assert.equal(metaRes.status, 'ok');
        assert.equal((metaRes.data as Record<string, unknown>).logArtifactId, undefined);
        assert.equal((await vArtifacts.listArtifacts(metaCtx, { taskId: 'task-v-meta' })).length, 0);

        // Multi-archive fan-in [artA, artB] passes!
        const passCtx = hVerify.kernel.createContext({ tenantId: 't1', actorId: 'v-1', taskId: 'task-v-pass' });
        const passed = await vTools.invoke(passCtx, {
          toolName: SANDBOX_VERIFY_ARCHIVE_TOOL,
          args: {
            archiveArtifactIds: [artA, artB],
            baseDir: dossierDir,
            command: process.execPath,
            args: ['check-dossier.cjs'],
          },
        });
        assert.equal(passed.status, 'ok');
        const passData = passed.data as Record<string, unknown>;
        assert.equal(passData.passed, true);
        assert.deepEqual(passData.archiveArtifactIds, [artA, artB]);
        assert.match(
          String(passData.resultDigestSha256),
          /^[0-9a-f]{64}$/,
          'multi-archive verification must bind evidence to the combined applied tree SHA-256 digest'
        );
      } finally {
        await hVerify.stop();
      }

      // 3. Operator-configured verifyMounts lets sandbox.verify_archive run an external read-only
      //    verifier script against a dynamic baseDir that does not contain the script itself.
      const extVerifierDir = join(tmpRoot, 'ext-verifier');
      mkdirSync(extVerifierDir, { recursive: true });
      writeFileSync(
        join(extVerifierDir, 'run-check.cjs'),
        `const fs = require('node:fs');
const ok = fs.existsSync('sec-a.txt') && fs.readFileSync('sec-a.txt', 'utf8').trim() === 'ALPHA_OK';
if (!ok) { console.error('ext check failed'); process.exit(1); }
console.log('ext mounted check passed');
`,
        'utf8'
      );
      const hMount = await bootKitInIsolation(sandboxKit, {
        level: 'draft',
        driverDefinitions: new Map<string, DriverDefinition>([
          ['store', storeDef],
          ['bus', inprocBusDriver],
          ['blobs', blobsDef],
          ['runner', processRunnerDriver],
        ]),
        bindingOverrides: {
          runner: { config: { testOnly: true, sessionRootDir: sessionRootV, allowedMountRoots: [tmpRoot] } },
        },
        extraKits: [toolGatewayKit, artifactsKit],
        kitConfig: {
          enableArchiveVerify: true,
          allowBaseDir: true,
          verifyMounts: [{ hostPath: extVerifierDir, target: '.ext-verifier' }],
          allowedVerifyCommands: [{ command: process.execPath, args: ['.ext-verifier/run-check.cjs'] }],
        },
      });
      try {
        const mCtx = hMount.kernel.createContext({ tenantId: 't1', actorId: 'v-mount', taskId: 'task-v-mount' });
        const mTools = hMount.kernel.requirePort<ToolsPort>(TOOLS_PORT);
        const mRes = await mTools.invoke(mCtx, {
          toolName: SANDBOX_VERIFY_ARCHIVE_TOOL,
          args: {
            archiveArtifactId: artA,
            baseDir: dossierDir,
            command: process.execPath,
            args: ['.ext-verifier/run-check.cjs'],
          },
        });
        assert.equal(mRes.status, 'ok', mRes.reason ?? '');
        assert.equal((mRes.data as Record<string, unknown>).passed, true);
      } finally {
        await hMount.stop();
      }
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('sandbox.integrate_archives handles disjoint fan-in, ast-merge-3way same-file additions, conflict bundles, and cross-archive symbol drift', async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'neusym-sbx-integrate-'));
    try {
      const repoDir = join(tmpRoot, 'repo');
      const sessionRoot = join(tmpRoot, 'sessions');
      mkdirSync(join(repoDir, 'src'), { recursive: true });
      writeFileSync(
        join(repoDir, 'src', 'discount.mjs'),
        [
          'export function calculateDiscount(subtotal, pct) {',
          '  const discountAmount = subtotal * (pct / 100);',
          '  return { effectivePct: pct, discountAmount };',
          '}',
          '',
        ].join('\n'),
        'utf8'
      );
      writeFileSync(
        join(repoDir, 'src', 'service.mjs'),
        'export function baseOp(x) {\n  return x + 1;\n}\n',
        'utf8'
      );
      writeFileSync(
        join(repoDir, 'config.json'),
        JSON.stringify({ currencies: ['USD'], rates: { US: 0.08 } }, null, 2) + '\n',
        'utf8'
      );
      writeFileSync(
        join(repoDir, 'verify.mjs'),
        [
          "import assert from 'node:assert/strict';",
          "import { existsSync, readFileSync } from 'node:fs';",
          "const cfg = JSON.parse(readFileSync('./config.json', 'utf8'));",
          'assert.ok(Array.isArray(cfg.currencies));',
          "if (existsSync('./src/consumer.mjs')) {",
          "  const mod = await import('./src/consumer.mjs');",
          '  const res = mod.preview(100, 10);',
          "  assert.equal(typeof res.amount, 'number', 'expected numeric discount amount');",
          '  assert.equal(res.amount, 10);',
          '}',
          "console.log('integrate verify ok');",
        ].join('\n'),
        'utf8'
      );

      let runnerRef!: RunnerDriver;
      const wrappedRunner: DriverDefinition<RunnerDriver> = {
        ...processRunnerDriver,
        async create(env, cfg) {
          runnerRef = await processRunnerDriver.create(env, cfg);
          return runnerRef;
        },
      };

      const h = await bootKitInIsolation(sandboxKit, {
        level: 'draft',
        driverDefinitions: new Map<string, DriverDefinition>([
          ['store', memoryStoreDriver],
          ['bus', inprocBusDriver],
          ['blobs', memoryBlobsDriver],
          ['runner', wrappedRunner],
        ]),
        bindingOverrides: {
          runner: {
            config: {
              testOnly: true,
              sessionRootDir: sessionRoot,
              workspaces: { main: { baseDir: repoDir } },
            },
          },
        },
        extraKits: [toolGatewayKit, artifactsKit],
        kitConfig: {
          defaultWorkspace: 'main',
          allowedWorkspaces: ['main'],
          enableArchiveVerify: true,
          allowedVerifyCommands: [{ command: process.execPath, args: ['verify.mjs'] }],
        },
      });

      try {
        const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'integrator-1', taskId: 'task-int' });
        const tools = h.kernel.requirePort<ToolsPort>(TOOLS_PORT);
        const artifacts = h.kernel.requirePort<ArtifactsPort>(ARTIFACTS_PORT);

        const produceArchive = async (key: string, script: string): Promise<string> => {
          const ses = await runnerRef.openSession!({
            tenantId: 't1',
            sessionKey: key,
            claimEpoch: 1,
            workspace: 'main',
          });
          const res = await runnerRef.execInSession!({
            tenantId: 't1',
            sessionId: ses.sessionId,
            claimEpoch: 1,
            command: process.execPath,
            args: ['-e', script],
          });
          assert.equal(res.exitCode, 0, res.stderr);
          const arch = await runnerRef.exportSessionArchive!({
            tenantId: 't1',
            sessionId: ses.sessionId,
            claimEpoch: 1,
          });
          await runnerRef.closeSession!({ tenantId: 't1', sessionId: ses.sessionId, claimEpoch: 1 });
          const saved = await artifacts.saveArtifact(ctx, {
            key: `arch/${key}`,
            kind: 'data',
            content: JSON.stringify(arch),
            contentType: 'application/vnd.neusym.tree-delta+json',
          });
          return saved.artifact.id;
        };

        // 1. Disjoint parallel archives -> integrated + mergedArchiveArtifactId
        const disjointA = await produceArchive('disj-a', 'require("fs").writeFileSync("a.txt", "alpha", "utf8");');
        const disjointB = await produceArchive('disj-b', 'require("fs").writeFileSync("b.txt", "beta", "utf8");');
        const resDisjoint = await tools.invoke(ctx, {
          toolName: SANDBOX_INTEGRATE_ARCHIVES_TOOL,
          args: {
            archiveArtifactIds: [disjointA, disjointB],
            command: process.execPath,
            args: ['verify.mjs'],
          },
        });
        assert.equal(resDisjoint.status, 'ok', resDisjoint.reason ?? '');
        assert.equal(resDisjoint.untrusted, false);
        assert.equal(resDisjoint.data?.passed, true);
        assert.equal(resDisjoint.data?.status, 'integrated');
        assert.equal(resDisjoint.data?.symbolDriftDetected, false);
        assert.equal(typeof resDisjoint.data?.mergedArchiveArtifactId, 'string');
        const mergedArt = await artifacts.getArtifactContent(ctx, resDisjoint.data?.mergedArchiveArtifactId as string);
        assert.ok(mergedArt);
        const mergedParsed = JSON.parse(mergedArt.text!) as { entries: Array<{ path: string }> };
        assert.ok(mergedParsed.entries.some((e) => e.path === 'a.txt'));
        assert.ok(mergedParsed.entries.some((e) => e.path === 'b.txt'));

        // 2. Same-file parallel additions under ast-merge-3way -> integrated cleanly
        const hotA = await produceArchive(
          'hot-a',
          [
            'const fs = require("fs");',
            'fs.appendFileSync("src/service.mjs", "\\nexport function featA() { return 1; }\\n", "utf8");',
            'const c = JSON.parse(fs.readFileSync("config.json", "utf8")); c.currencies.push("CAD"); c.rates.CA = 0.13;',
            'fs.writeFileSync("config.json", JSON.stringify(c, null, 2) + "\\n", "utf8");',
          ].join(' ')
        );
        const hotB = await produceArchive(
          'hot-b',
          [
            'const fs = require("fs");',
            'fs.appendFileSync("src/service.mjs", "\\nexport function featB() { return 2; }\\n", "utf8");',
            'const c = JSON.parse(fs.readFileSync("config.json", "utf8")); c.currencies.push("AUD"); c.rates.AU = 0.1;',
            'fs.writeFileSync("config.json", JSON.stringify(c, null, 2) + "\\n", "utf8");',
          ].join(' ')
        );
        const resHot = await tools.invoke(ctx, {
          toolName: SANDBOX_INTEGRATE_ARCHIVES_TOOL,
          args: {
            archiveArtifactIds: [hotA, hotB],
            conflictStrategy: 'ast-merge-3way',
            command: process.execPath,
            args: ['verify.mjs'],
          },
        });
        assert.equal(resHot.status, 'ok', resHot.reason ?? '');
        assert.equal(resHot.data?.passed, true);
        assert.equal(resHot.data?.status, 'integrated');

        // 3. True overlapping conflict -> status: 'conflict', conflictArtifactId saved
        const confA = await produceArchive(
          'conf-a',
          'require("fs").writeFileSync("src/service.mjs", "export function baseOp(x) {\\n  return x + 10;\\n}\\n", "utf8");'
        );
        const confB = await produceArchive(
          'conf-b',
          'require("fs").writeFileSync("src/service.mjs", "export function baseOp(x) {\\n  return x + 20;\\n}\\n", "utf8");'
        );
        const resConflict = await tools.invoke(ctx, {
          toolName: SANDBOX_INTEGRATE_ARCHIVES_TOOL,
          args: {
            archiveArtifactIds: [confA, confB],
            conflictStrategy: 'ast-merge-3way',
            command: process.execPath,
            args: ['verify.mjs'],
          },
        });
        assert.equal(resConflict.status, 'ok', resConflict.reason ?? '');
        // The conflict path names a file the agents wrote, so the result is untrusted.
        assert.equal(resConflict.untrusted, true);
        assert.equal(resConflict.data?.passed, false);
        assert.equal(resConflict.data?.status, 'conflict');
        assert.equal(resConflict.data?.conflictPath, 'src/service.mjs');
        const conflictArtId = resConflict.data?.conflictArtifactId as string;
        assert.equal(typeof conflictArtId, 'string');
        const conflictBundle = await artifacts.getArtifactContent(ctx, conflictArtId);
        assert.equal(conflictBundle?.artifact.contentType, 'application/vnd.neusym.merge-conflict+json');
        const parsedBundle = JSON.parse(conflictBundle!.text!) as { conflictPath: string; conflicts: unknown[] };
        assert.equal(parsedBundle.conflictPath, 'src/service.mjs');
        assert.ok(parsedBundle.conflicts.length >= 1);

        // 3b. Three archives with two conflicting files: every conflicting path is reported (not only
        //     the first), under a 3-way merge and under "fail" alike.
        const triA = await produceArchive(
          'tri-a',
          [
            'const fs = require("fs");',
            'fs.writeFileSync("src/service.mjs", "export function baseOp(x) {\\n  return x + 10;\\n}\\n", "utf8");',
            'fs.writeFileSync("config.json", JSON.stringify({ currencies: ["EUR"], rates: { US: 0.08 } }, null, 2) + "\\n", "utf8");',
          ].join(' ')
        );
        const triB = await produceArchive(
          'tri-b',
          'require("fs").writeFileSync("src/service.mjs", "export function baseOp(x) {\\n  return x + 20;\\n}\\n", "utf8");'
        );
        const triC = await produceArchive(
          'tri-c',
          'require("fs").writeFileSync("config.json", JSON.stringify({ currencies: ["GBP"], rates: { US: 0.08 } }, null, 2) + "\\n", "utf8");'
        );
        for (const conflictStrategy of ['text-merge-3way', 'fail'] as const) {
          const resTri = await tools.invoke(ctx, {
            toolName: SANDBOX_INTEGRATE_ARCHIVES_TOOL,
            args: {
              archiveArtifactIds: [triA, triB, triC],
              conflictStrategy,
              command: process.execPath,
              args: ['verify.mjs'],
            },
          });
          assert.equal(resTri.status, 'ok', resTri.reason ?? '');
          assert.equal(resTri.data?.status, 'conflict', conflictStrategy);
          assert.equal(resTri.data?.conflictPath, 'src/service.mjs', conflictStrategy);
          assert.deepEqual(
            [...(resTri.data?.conflictPaths as string[])].sort(),
            ['config.json', 'src/service.mjs'],
            conflictStrategy
          );
          assert.equal(resTri.data?.conflictPathCount, 2);
          const triBundle = await artifacts.getArtifactContent(ctx, resTri.data?.conflictArtifactId as string);
          const parsedTri = JSON.parse(triBundle!.text!) as { conflictPaths: string[]; conflictFiles?: Array<{ path: string; hunks?: unknown[] }> };
          assert.deepEqual([...parsedTri.conflictPaths].sort(), ['config.json', 'src/service.mjs']);
          if (conflictStrategy === 'text-merge-3way') {
            // Each conflicting file keeps its own hunks for a fixer.
            assert.deepEqual(parsedTri.conflictFiles?.map((f) => f.path).sort(), ['config.json', 'src/service.mjs']);
            assert.ok(parsedTri.conflictFiles?.every((f) => (f.hunks?.length ?? 0) >= 1));
          }
        }

        // 4. Disjoint semantic drift -> symbolDriftDetected: true, status: 'verify_failed', returns logArtifactId & findings
        const driftProducer = await produceArchive(
          'drift-producer',
          `require("fs").writeFileSync("src/discount.mjs", ${JSON.stringify(
            [
              'export function calculateDiscount(subtotal, pct) {',
              '  const discountTotal = subtotal * (pct / 100);',
              '  return { effectivePct: pct, discountTotal };',
              '}',
              '',
            ].join('\n')
          )}, "utf8");`
        );
        const driftConsumer = await produceArchive(
          'drift-consumer',
          `require("fs").writeFileSync("src/consumer.mjs", ${JSON.stringify(
            [
              "import { calculateDiscount } from './discount.mjs';",
              'export function preview(subtotal, pct) {',
              '  const d = calculateDiscount(subtotal, pct);',
              '  return { amount: d.discountAmount };',
              '}',
              '',
            ].join('\n')
          )}, "utf8");`
        );
        const resDrift = await tools.invoke(ctx, {
          toolName: SANDBOX_INTEGRATE_ARCHIVES_TOOL,
          args: {
            archiveArtifactIds: [driftProducer, driftConsumer],
            command: process.execPath,
            args: ['verify.mjs'],
            checkSymbolDrift: true,
          },
        });
        assert.equal(resDrift.status, 'ok', resDrift.reason ?? '');
        // Drift findings quote module paths, symbol names and signatures from agent-written code.
        assert.equal(resDrift.untrusted, true);
        assert.equal(resDrift.data?.passed, false);
        assert.equal(resDrift.data?.status, 'verify_failed');
        assert.equal(resDrift.data?.symbolDriftDetected, true);
        assert.equal(typeof resDrift.data?.logArtifactId, 'string');
        const findings = resDrift.data?.symbolDriftFindings as Array<{ symbolName: string; consumerPath: string }>;
        assert.ok(findings.some((f) => f.symbolName === 'calculateDiscount' && f.consumerPath === 'src/consumer.mjs'));

        // 5. Parallel archives that each carry the same earlier change (builders that start from the
        //    base plus a shared groundwork archive): the new file it adds and its changed export merge
        //    as one change, and a builder written against the changed export is no drift.
        const groundwork = [
          'const fs = require("fs");',
          `fs.writeFileSync("src/types.mjs", ${JSON.stringify('export const DISCOUNT_FIELDS = ["discountTotal"];\n')}, "utf8");`,
          `fs.writeFileSync("src/discount.mjs", ${JSON.stringify(
            [
              'export function calculateDiscount(subtotal, pct) {',
              '  const discountTotal = subtotal * (pct / 100);',
              '  return { effectivePct: pct, discountTotal };',
              '}',
              '',
            ].join('\n')
          )}, "utf8");`,
        ].join(' ');
        const teamA = await produceArchive(
          'team-a',
          `${groundwork} fs.writeFileSync("src/report.mjs", "export const report = () => 'r';\\n", "utf8");`
        );
        const teamB = await produceArchive(
          'team-b',
          `${groundwork} fs.writeFileSync("src/consumer.mjs", ${JSON.stringify(
            [
              "import { calculateDiscount } from './discount.mjs';",
              'export function preview(subtotal, pct) {',
              '  const d = calculateDiscount(subtotal, pct);',
              '  return { amount: d.discountTotal };',
              '}',
              '',
            ].join('\n')
          )}, "utf8");`
        );
        const resTeam = await tools.invoke(ctx, {
          toolName: SANDBOX_INTEGRATE_ARCHIVES_TOOL,
          args: {
            archiveArtifactIds: [teamA, teamB],
            command: process.execPath,
            args: ['verify.mjs'],
          },
        });
        assert.equal(resTeam.status, 'ok', resTeam.reason ?? '');
        assert.equal(resTeam.data?.status, 'integrated', JSON.stringify(resTeam.data));
        assert.equal(resTeam.data?.passed, true);
        assert.equal(resTeam.data?.symbolDriftDetected, false);
        assert.equal(resTeam.untrusted, false);
        const teamMerged = JSON.parse(
          (await artifacts.getArtifactContent(ctx, resTeam.data?.mergedArchiveArtifactId as string))!.text!
        ) as { entries: Array<{ path: string }> };
        assert.deepEqual(
          teamMerged.entries.map((e) => e.path).sort(),
          ['src/consumer.mjs', 'src/discount.mjs', 'src/report.mjs', 'src/types.mjs']
        );
      } finally {
        await h.stop();
      }
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('sandbox.integrate_archives records whether the symbol drift check ran, and never reports an unchecked merge as integrated', async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'neusym-sbx-drift-check-'));
    try {
      const repoDir = join(tmpRoot, 'repo');
      mkdirSync(repoDir, { recursive: true });
      writeFileSync(join(repoDir, 'verify.mjs'), "console.log('ok');\n", 'utf8');

      const boot = async (sessionRoot: string, withReadSessionFiles: boolean) => {
        let runnerRef!: RunnerDriver;
        const wrappedRunner: DriverDefinition<RunnerDriver> = {
          ...processRunnerDriver,
          async create(env, cfg) {
            runnerRef = await processRunnerDriver.create(env, cfg);
            if (withReadSessionFiles) return runnerRef;
            const { readSessionFiles: _omit, ...withoutRead } = runnerRef;
            return withoutRead as RunnerDriver;
          },
        };
        const h = await bootKitInIsolation(sandboxKit, {
          level: 'draft',
          driverDefinitions: new Map<string, DriverDefinition>([
            ['store', memoryStoreDriver],
            ['bus', inprocBusDriver],
            ['blobs', memoryBlobsDriver],
            ['runner', wrappedRunner],
          ]),
          bindingOverrides: {
            runner: { config: { testOnly: true, sessionRootDir: sessionRoot, workspaces: { main: { baseDir: repoDir } } } },
          },
          extraKits: [toolGatewayKit, artifactsKit],
          kitConfig: {
            defaultWorkspace: 'main',
            enableArchiveVerify: true,
            allowedVerifyCommands: [{ command: process.execPath, args: ['verify.mjs'] }],
          },
        });
        const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'integrator-1', taskId: 'task-int' });
        const tools = h.kernel.requirePort<ToolsPort>(TOOLS_PORT);
        const artifacts = h.kernel.requirePort<ArtifactsPort>(ARTIFACTS_PORT);
        const produce = async (key: string, file: string): Promise<string> => {
          const ses = await runnerRef.openSession!({ tenantId: 't1', sessionKey: key, claimEpoch: 1, workspace: 'main' });
          await runnerRef.execInSession!({
            tenantId: 't1',
            sessionId: ses.sessionId,
            claimEpoch: 1,
            command: process.execPath,
            args: ['-e', `require("fs").writeFileSync(${JSON.stringify(file)}, "x", "utf8");`],
          });
          const arch = await runnerRef.exportSessionArchive!({ tenantId: 't1', sessionId: ses.sessionId, claimEpoch: 1 });
          await runnerRef.closeSession!({ tenantId: 't1', sessionId: ses.sessionId, claimEpoch: 1 });
          const saved = await artifacts.saveArtifact(ctx, {
            key: `arch/${key}`,
            kind: 'data',
            content: JSON.stringify(arch),
            contentType: 'application/vnd.neusym.tree-delta+json',
          });
          return saved.artifact.id;
        };
        const integrate = (archiveArtifactIds: string[], extra: Record<string, unknown> = {}) =>
          tools.invoke(ctx, {
            toolName: SANDBOX_INTEGRATE_ARCHIVES_TOOL,
            args: { archiveArtifactIds, command: process.execPath, args: ['verify.mjs'], ...extra },
          });
        return { h, tools, produce, integrate };
      };

      const full = await boot(join(tmpRoot, 'sessions-full'), true);
      try {
        const evidenceFields = full.tools.getTool(SANDBOX_INTEGRATE_ARCHIVES_TOOL)?.dataContract?.evidenceFields ?? [];
        assert.ok(evidenceFields.includes('symbolDriftCheck'), 'a gate can read whether drift was checked');
        assert.ok(evidenceFields.includes('failOnSymbolDrift'));

        const a = await full.produce('a', 'a.txt');
        const b = await full.produce('b', 'b.txt');
        const checked = await full.integrate([a, b]);
        assert.equal(checked.status, 'ok', checked.reason ?? '');
        assert.equal(checked.data?.status, 'integrated');
        assert.equal(checked.data?.symbolDriftCheck, 'checked');
        assert.equal(checked.data?.failOnSymbolDrift, false);

        const off = await full.integrate([a, b], { checkSymbolDrift: false });
        assert.equal(off.status, 'ok', off.reason ?? '');
        assert.equal(off.data?.passed, true);
        assert.equal(off.data?.status, 'integrated_unchecked');
        assert.equal(off.data?.symbolDriftCheck, 'off');

        // Asked to fail on drift it was not allowed to look for: fail closed.
        const contradictory = await full.integrate([a, b], { checkSymbolDrift: false, failOnSymbolDrift: true });
        assert.equal(contradictory.status, 'ok', contradictory.reason ?? '');
        assert.equal(contradictory.data?.passed, false);
        assert.equal(contradictory.data?.status, 'integrated_unchecked');
        assert.equal(contradictory.data?.failOnSymbolDrift, true);

        // One archive has no other archive to drift against.
        const single = await full.integrate([a], { checkSymbolDrift: false });
        assert.equal(single.data?.status, 'integrated');
        assert.equal(single.data?.symbolDriftCheck, 'not_needed');
      } finally {
        await full.h.stop();
      }

      const bare = await boot(join(tmpRoot, 'sessions-bare'), false);
      try {
        const a = await bare.produce('a', 'a.txt');
        const b = await bare.produce('b', 'b.txt');
        const unsupported = await bare.integrate([a, b]);
        assert.equal(unsupported.status, 'ok', unsupported.reason ?? '');
        assert.equal(unsupported.data?.status, 'integrated_unchecked');
        assert.equal(unsupported.data?.symbolDriftCheck, 'unsupported');
      } finally {
        await bare.h.stop();
      }
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('sandbox.verify_archive with expectBaseFail runs the base first and passes only a change that fixes a failing base', async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'neusym-sbx-base-fail-'));
    try {
      const repoDir = join(tmpRoot, 'repo');
      mkdirSync(repoDir, { recursive: true });
      // Fails on the base (no fixed.txt), passes once the change adds it.
      writeFileSync(
        join(repoDir, 'check.mjs'),
        "import { existsSync } from 'node:fs';\nif (!existsSync('fixed.txt')) { console.error('bug still present'); process.exit(3); }\nconsole.log('fixed');\n",
        'utf8'
      );
      // Passes everywhere: a "regression test" that does not reproduce anything.
      writeFileSync(join(repoDir, 'always.mjs'), "console.log('always green');\n", 'utf8');
      // Hangs on the base: a timeout is not a reproduced failure.
      writeFileSync(
        join(repoDir, 'hang.mjs'),
        "import { existsSync } from 'node:fs';\nif (!existsSync('fixed.txt')) await new Promise((r) => setTimeout(r, 10_000));\n",
        'utf8'
      );

      let runnerRef!: RunnerDriver;
      const opened: { readonly sessionKey: string; readonly applied: boolean }[] = [];
      const wrappedRunner: DriverDefinition<RunnerDriver> = {
        ...processRunnerDriver,
        async create(env, cfg) {
          runnerRef = await processRunnerDriver.create(env, cfg);
          return {
            ...runnerRef,
            openSession: (req) => {
              opened.push({
                sessionKey: req.sessionKey,
                applied: req.applyArchive !== undefined || req.applyArchives !== undefined,
              });
              return runnerRef.openSession!(req);
            },
          };
        },
      };
      const h = await bootKitInIsolation(sandboxKit, {
        level: 'draft',
        driverDefinitions: new Map<string, DriverDefinition>([
          ['store', memoryStoreDriver],
          ['bus', inprocBusDriver],
          ['blobs', memoryBlobsDriver],
          ['runner', wrappedRunner],
        ]),
        bindingOverrides: {
          runner: {
            config: { testOnly: true, sessionRootDir: join(tmpRoot, 'sessions'), workspaces: { main: { baseDir: repoDir } } },
          },
        },
        extraKits: [toolGatewayKit, artifactsKit],
        kitConfig: {
          defaultWorkspace: 'main',
          enableArchiveVerify: true,
          allowedVerifyCommands: [
            { command: process.execPath, args: ['check.mjs'] },
            { command: process.execPath, args: ['always.mjs'] },
            { command: process.execPath, args: ['hang.mjs'] },
          ],
        },
      });
      try {
        const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'verifier-1', taskId: 'task-v' });
        const tools = h.kernel.requirePort<ToolsPort>(TOOLS_PORT);
        const artifacts = h.kernel.requirePort<ArtifactsPort>(ARTIFACTS_PORT);

        const ses = await runnerRef.openSession!({ tenantId: 't1', sessionKey: 'producer', claimEpoch: 1, workspace: 'main' });
        await runnerRef.execInSession!({
          tenantId: 't1',
          sessionId: ses.sessionId,
          claimEpoch: 1,
          command: process.execPath,
          args: ['-e', 'require("fs").writeFileSync("fixed.txt", "yes", "utf8");'],
        });
        const archive = await runnerRef.exportSessionArchive!({ tenantId: 't1', sessionId: ses.sessionId, claimEpoch: 1 });
        await runnerRef.closeSession!({ tenantId: 't1', sessionId: ses.sessionId, claimEpoch: 1 });
        const archiveArtifactId = (
          await artifacts.saveArtifact(ctx, {
            key: 'arch/fix',
            kind: 'data',
            content: JSON.stringify(archive),
            contentType: 'application/vnd.neusym.tree-delta+json',
          })
        ).artifact.id;
        opened.length = 0;

        const verify = (script: string, extra: Record<string, unknown> = {}) =>
          tools.invoke(ctx, {
            toolName: SANDBOX_VERIFY_ARCHIVE_TOOL,
            args: { archiveArtifactId, command: process.execPath, args: [script], expectBaseFail: true, ...extra },
          });

        // 1. The base fails and the change fixes it: two sessions, base first and unmodified.
        const fixed = await verify('check.mjs');
        assert.equal(fixed.status, 'ok', fixed.reason ?? '');
        assert.equal(fixed.untrusted, false);
        assert.equal(fixed.data?.passed, true);
        assert.equal(fixed.data?.baseFailed, true);
        assert.equal(fixed.data?.baseExitCode, 3);
        assert.equal(fixed.data?.exitCode, 0);
        assert.equal(fixed.data?.archiveArtifactId, archiveArtifactId);
        assert.deepEqual(
          opened.map((o) => [o.sessionKey.split(':')[0], o.applied]),
          [
            ['verify-base', false],
            ['verify', true],
          ]
        );

        // 2. The base does not fail: the change proves nothing, so the second session never opens.
        opened.length = 0;
        const vacuous = await verify('always.mjs', { retryVisible: false });
        assert.equal(vacuous.status, 'ok', vacuous.reason ?? '');
        assert.equal(vacuous.untrusted, false);
        assert.equal(vacuous.data?.passed, false);
        assert.equal(vacuous.data?.baseFailed, false);
        assert.equal(vacuous.data?.baseExitCode, 0);
        assert.equal(vacuous.data?.exitCode, 0);
        assert.equal(vacuous.data?.retryVisible, false);
        assert.equal(typeof vacuous.data?.baseDigestSha256, 'string');
        assert.equal(vacuous.data?.resultDigestSha256, undefined, 'no change was applied');
        assert.deepEqual(opened.map((o) => [o.sessionKey.split(':')[0], o.applied]), [['verify-base', false]]);
        const baseLog = await artifacts.getArtifactContent(ctx, vacuous.data?.logArtifactId as string);
        assert.match(baseLog?.text ?? '', /always green/);
        assert.equal(baseLog?.artifact.metadata?.baseFailed, false);
        assert.equal(baseLog?.artifact.metadata?.retryVisible, false);

        // 3. The base times out: not a reproduced failure either.
        opened.length = 0;
        const hung = await verify('hang.mjs', { timeoutMs: 300 });
        assert.equal(hung.status, 'ok', hung.reason ?? '');
        assert.equal(hung.data?.passed, false);
        assert.equal(hung.data?.baseFailed, false);
        assert.equal(hung.data?.baseTimedOut, true);
        assert.equal(opened.length, 1);
      } finally {
        await h.stop();
      }
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('verifies an archive from a cli-executor session with sessionMounts over the same base, with or without the mount', async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'neusym-sbx-mounted-'));
    try {
      const baseDir = join(tmpRoot, 'repo');
      const depsDir = join(tmpRoot, 'deps');
      mkdirSync(baseDir, { recursive: true });
      mkdirSync(join(depsDir, 'calc'), { recursive: true });
      writeFileSync(join(depsDir, 'calc', 'index.cjs'), 'module.exports = { twice: (n) => n * 2 };\n');
      writeFileSync(join(baseDir, 'app.cjs'), 'module.exports = () => 0;\n');
      // The check uses the dependency when it is mounted, and only the app otherwise.
      writeFileSync(
        join(baseDir, 'check.cjs'),
        [
          "const fs = require('node:fs');",
          "const app = require('./app.cjs');",
          "if (app() !== 42) { console.error('bad app'); process.exit(1); }",
          "if (fs.existsSync('.deps/calc/index.cjs') && require('./.deps/calc/index.cjs').twice(21) !== app()) process.exit(1);",
          "console.log('ok');",
        ].join('\n') + '\n'
      );

      let storeInst: Awaited<ReturnType<typeof memoryStoreDriver.create>> | undefined;
      let blobsInst: Awaited<ReturnType<typeof memoryBlobsDriver.create>> | undefined;
      const sharedStore: DriverDefinition = {
        ...memoryStoreDriver,
        create: async (env, cfg) => (storeInst ??= await memoryStoreDriver.create(env, cfg)),
      };
      const sharedBlobs: DriverDefinition = {
        ...memoryBlobsDriver,
        create: async (env, cfg) => ({ ...(blobsInst ??= await memoryBlobsDriver.create(env, cfg)), close: async () => {} }),
      };
      let runnerRef!: RunnerDriver;
      const wrappedRunner: DriverDefinition<RunnerDriver> = {
        ...processRunnerDriver,
        async create(env, cfg) {
          runnerRef = await processRunnerDriver.create(env, cfg);
          return runnerRef;
        },
      };
      const allowComplete: KitDefinition = {
        manifest: {
          id: 'allow-complete-mounted',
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

      // The agent's session holds the dependency at .deps; it writes app.cjs using it.
      const hBuilder = await createBaseplateHarness({
        ids: new SeqIdGenerator({ namespace: 'builder' }),
        level: 'draft',
        levelRules: [],
        driverDefinitions: new Map<string, DriverDefinition>([
          ['store', sharedStore],
          ['bus', inprocBusDriver],
          ['blobs', sharedBlobs],
          ['runner', wrappedRunner],
          ['cli-harness', scriptedCliHarnessDriver],
        ]),
        bindingOverrides: {
          runner: {
            config: {
              testOnly: true,
              sessionRootDir: join(tmpRoot, 'sessions-b'),
              allowedMountRoots: [tmpRoot],
              workspaces: { main: { baseDir } },
            },
          },
        },
        runtimeOverrides: {
          'cli-harness': {
            defaultRun: async (req: { sessionId: string; claimEpoch: number }) => {
              const res = await runnerRef.execInSession!({
                tenantId: 't1',
                sessionId: req.sessionId,
                claimEpoch: req.claimEpoch,
                command: process.execPath,
                args: [
                  '-e',
                  'const { twice } = require("./.deps/calc/index.cjs"); require("fs").writeFileSync("app.cjs", "module.exports = () => " + twice(21) + ";\\n");',
                ],
              });
              return { result: { status: res.exitCode === 0 ? 'ok' : 'failed', output: res.stderr || 'wrote app.cjs', exitCode: res.exitCode ?? 1 } };
            },
          },
        },
        kits: [tasksKit, artifactsKit, cliExecutorKit, allowComplete],
        kitConfigs: {
          'cli-executor': { defaultSession: { workspace: 'main' }, sessionMounts: [{ hostPath: depsDir, target: '.deps' }] },
        },
      });
      let archiveArtifactId = '';
      try {
        const bCtx = hBuilder.kernel.createContext({ tenantId: 't1', actorId: 'builder-1' });
        const bTasks = hBuilder.kernel.requirePort<TasksPort>(TASKS_PORT);
        const bArtifacts = hBuilder.kernel.requirePort<ArtifactsPort>(ARTIFACTS_PORT);
        const built = await bTasks.runTask(bCtx, (await bTasks.createTask(bCtx, { prompt: 'Make app return 42' })).id);
        assert.equal(built.status, 'completed', built.haltReason ?? '');
        const archiveArt = (await bArtifacts.listArtifacts(bCtx, { taskId: built.id })).find(
          (a) => a.contentType === 'application/vnd.neusym.tree-delta+json'
        );
        assert.ok(archiveArt);
        archiveArtifactId = archiveArt.id;
      } finally {
        await hBuilder.stop();
      }

      // The verifier applies it over the same base: without the mount, and with it as verifyMounts.
      for (const verifyMounts of [[], [{ hostPath: depsDir, target: '.deps' }]]) {
        const hVerify = await bootKitInIsolation(sandboxKit, {
          level: 'draft',
          driverDefinitions: new Map<string, DriverDefinition>([
            ['store', sharedStore],
            ['bus', inprocBusDriver],
            ['blobs', sharedBlobs],
            ['runner', processRunnerDriver],
          ]),
          bindingOverrides: {
            runner: {
              config: {
                testOnly: true,
                sessionRootDir: join(tmpRoot, `sessions-v${verifyMounts.length}`),
                allowedMountRoots: [tmpRoot],
                workspaces: { main: { baseDir } },
              },
            },
          },
          extraKits: [toolGatewayKit, artifactsKit],
          kitConfig: {
            defaultWorkspace: 'main',
            allowedWorkspaces: ['main'],
            enableArchiveVerify: true,
            verifyMounts,
            allowedVerifyCommands: [{ command: process.execPath, args: ['check.cjs'] }],
          },
        });
        try {
          const vCtx = hVerify.kernel.createContext({ tenantId: 't1', actorId: 'verifier-1', taskId: `task-v${verifyMounts.length}` });
          const res = await hVerify.kernel.requirePort<ToolsPort>(TOOLS_PORT).invoke(vCtx, {
            toolName: SANDBOX_VERIFY_ARCHIVE_TOOL,
            args: { archiveArtifactId, command: process.execPath, args: ['check.cjs'] },
          });
          assert.equal(res.status, 'ok', `${verifyMounts.length} mounts: ${res.reason ?? ''}`);
          assert.equal((res.data as Record<string, unknown>).passed, true, `${verifyMounts.length} mounts`);
        } finally {
          await hVerify.stop();
        }
      }
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
