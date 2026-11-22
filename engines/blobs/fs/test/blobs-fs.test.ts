import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { buildBlobsContractCases } from '@nsym/contract-blobs';
import { createFsBlobsEngine } from '../src/index.js';

describe('@nsym/engine-blobs-fs (blobs@1 contract)', () => {
  for (const tc of buildBlobsContractCases(() => {
    const dir = mkdtempSync(join(tmpdir(), 'nsym-blobs-fs-'));
    const blobs = createFsBlobsEngine({ rootDir: dir });
    return {
      blobs,
      cleanup: async () => {
        await blobs.close?.();
        rmSync(dir, { recursive: true, force: true });
      },
    };
  })) {
    it(tc.name, async () => {
      await tc.run();
    });
  }

  it('persists blobs across engine restart and detects on-disk corruption', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nsym-blobs-fs-durability-'));
    try {
      const first = createFsBlobsEngine({ rootDir: dir });
      const put = await first.put('durable artifact body', { contentType: 'text/markdown' });
      await first.close?.();

      const reopened = createFsBlobsEngine({ rootDir: dir });
      const loaded = await reopened.get(put.sha256);
      assert.ok(loaded);
      assert.equal(new TextDecoder().decode(loaded.data), 'durable artifact body');
      assert.equal(loaded.contentType, 'text/markdown');

      // Corrupt the stored blob on disk and verify integrity check catches it
      const blobPath = join(dir, put.sha256.slice(0, 2), `${put.sha256}.blob`);
      writeFileSync(blobPath, 'corrupted bytes');
      await assert.rejects(() => reopened.get(put.sha256), /integrity check failed/i);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
