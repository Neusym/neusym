import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { BLOBS_PORT, type BlobsEngine } from '@nsym/contract-blobs';
import { RUNNER_CONTRACT, type RunnerEngine, type RunnerExecRequest } from '@nsym/contract-runner';
import { TOOLS_PORT, type ToolsPort } from '@nsym/contract-tools';
import memoryBlobsEngine from '@nsym/engine-blobs-memory';
import inprocBusEngine from '@nsym/engine-bus-inproc';
import processRunnerEngine from '@nsym/engine-runner-process';
import memoryStoreEngine from '@nsym/engine-store-memory';
import toolGatewayKit from '@nsym/kit-tool-gateway';
import type { EngineDefinition } from '@nsym/sdk';
import { bootKitInIsolation } from '@nsym/testkit';
import sandboxKit from '../src/index.js';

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
});
