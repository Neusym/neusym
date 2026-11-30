import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { buildBlobsContractCases } from '@neusym/contract-blobs';
import { createFsBlobsEngine, fsBlobsTenantDir } from '../src/index.js';

/** Writes a blob the way blobs-fs stored it before review #2: `<rootDir>/<xx>/<sha256>.blob`, no tenant. */
function writeLegacyBlob(rootDir: string, text: string, contentType: string): string {
  const sha256 = createHash('sha256').update(text, 'utf8').digest('hex');
  const shardDir = join(rootDir, sha256.slice(0, 2));
  mkdirSync(shardDir, { recursive: true });
  writeFileSync(join(shardDir, `${sha256}.blob`), text);
  writeFileSync(join(shardDir, `${sha256}.meta.json`), JSON.stringify({ sha256, sizeBytes: Buffer.byteLength(text), contentType }));
  return sha256;
}

describe('@neusym/engine-blobs-fs (blobs@1 contract)', () => {
  for (const tc of buildBlobsContractCases(() => {
    const dir = mkdtempSync(join(tmpdir(), 'neusym-blobs-fs-'));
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
    const dir = mkdtempSync(join(tmpdir(), 'neusym-blobs-fs-durability-'));
    try {
      const first = createFsBlobsEngine({ rootDir: dir });
      const put = await first.put('tenant-a', 'durable artifact body', { contentType: 'text/markdown' });
      await first.close?.();

      const reopened = createFsBlobsEngine({ rootDir: dir });
      const loaded = await reopened.get('tenant-a', put.sha256);
      assert.ok(loaded);
      assert.equal(new TextDecoder().decode(loaded.data), 'durable artifact body');
      assert.equal(loaded.contentType, 'text/markdown');

      // Corrupt the stored blob on disk and verify integrity check catches it
      const blobPath = join(dir, fsBlobsTenantDir('tenant-a'), put.sha256.slice(0, 2), `${put.sha256}.blob`);
      writeFileSync(blobPath, 'corrupted bytes');
      await assert.rejects(() => reopened.get('tenant-a', put.sha256), /integrity check failed/i);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('review #2: keeps each tenant in its own directory, whatever characters its id holds', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'neusym-blobs-fs-tenants-'));
    try {
      const blobs = createFsBlobsEngine({ rootDir: dir });
      // Ids that would traverse, nest, or collide on a case-insensitive filesystem as raw path segments.
      const ids = ['../escape', 'a/b', 'Acme', 'acme', '.', 'x'.repeat(300)];
      for (const id of ids) await blobs.put(id, `content of ${id}`);
      assert.deepEqual(readdirSync(dir), ['tenants']);
      assert.equal(readdirSync(join(dir, 'tenants')).length, ids.length);
      for (const id of ids) {
        assert.match(fsBlobsTenantDir(id), /^tenants[\\/][0-9a-f]{64}$/);
        const sha256 = createHash('sha256').update(`content of ${id}`, 'utf8').digest('hex');
        assert.equal(await blobs.has(id, sha256), true);
        for (const other of ids) if (other !== id) assert.equal(await blobs.has(other, sha256), false);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('review #2: refuses to start over unscoped blobs from before tenant scoping, touching nothing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'neusym-blobs-fs-legacy-'));
    try {
      const sha256 = writeLegacyBlob(dir, 'stored before review #2', 'text/markdown');
      assert.throws(
        () => createFsBlobsEngine({ rootDir: dir }),
        (err: unknown) =>
          (err as { code?: unknown }).code === 'BLOBS_LEGACY_UNSCOPED' && /legacyTenantId/.test((err as Error).message)
      );
      // Nothing moved or deleted.
      assert.equal(existsSync(join(dir, sha256.slice(0, 2), `${sha256}.blob`)), true);
      assert.equal(existsSync(join(dir, sha256.slice(0, 2), `${sha256}.meta.json`)), true);
      assert.equal(existsSync(join(dir, 'tenants')), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('review #2: moves unscoped blobs from before tenant scoping to legacyTenantId, readable by that tenant only', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'neusym-blobs-fs-legacy-'));
    try {
      const first = writeLegacyBlob(dir, 'legacy artifact one', 'text/markdown');
      const second = writeLegacyBlob(dir, 'legacy artifact two', 'application/json');
      // Already present for the tenant (a move interrupted after this blob): kept, the old copy dropped.
      mkdirSync(join(dir, fsBlobsTenantDir('tenant-a'), second.slice(0, 2)), { recursive: true });
      writeFileSync(join(dir, fsBlobsTenantDir('tenant-a'), second.slice(0, 2), `${second}.blob`), 'legacy artifact two');
      // An interrupted write's temp file is not a blob, and is left alone.
      writeFileSync(join(dir, first.slice(0, 2), `${first}.blob.tmp-1-1`), 'partial');

      const blobs = createFsBlobsEngine({ rootDir: dir, legacyTenantId: 'tenant-a' });
      const one = await blobs.get('tenant-a', first);
      assert.equal(one && new TextDecoder().decode(one.data), 'legacy artifact one');
      assert.equal(one?.contentType, 'text/markdown');
      const two = await blobs.get('tenant-a', second);
      assert.equal(two && new TextDecoder().decode(two.data), 'legacy artifact two');
      assert.equal(two?.contentType, 'application/json');
      assert.equal(await blobs.has('tenant-b', first), false);
      assert.equal(await blobs.get('tenant-b', second), undefined);

      // The old layout is gone (except the shard still holding the temp file), so a restart needs no config.
      assert.equal(existsSync(join(dir, second.slice(0, 2))), second.slice(0, 2) === first.slice(0, 2));
      assert.deepEqual(readdirSync(join(dir, first.slice(0, 2))), [`${first}.blob.tmp-1-1`]);
      const restarted = createFsBlobsEngine({ rootDir: dir });
      assert.equal(await restarted.has('tenant-a', first), true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
