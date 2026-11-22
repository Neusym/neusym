import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { BLOBS_PORT, type BlobsEngine } from '@nsym/contract-blobs';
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

      const fullOut = await blobs.get(outSha);
      assert.equal(new TextDecoder().decode(fullOut?.data), 'A'.repeat(100));
      const fullPatch = await blobs.get(patchSha);
      const parsedPatch = JSON.parse(new TextDecoder().decode(fullPatch?.data)) as { path: string; content: string }[];
      assert.equal(parsedPatch[0]?.path, 'patch.txt');
      assert.equal(parsedPatch[0]?.content, 'updated');
    } finally {
      await h.stop();
    }
  });
});
