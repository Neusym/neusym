import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { buildBlobsContractCases } from '@neusym/contract-blobs';
import { createFsBlobsDriver, fsBlobsTenantDir } from '../src/index.js';

/** Writes a blob the way blobs-fs stored it before review #2: `<rootDir>/<xx>/<sha256>.blob`, no tenant. */
function writeLegacyBlob(rootDir: string, text: string, contentType: string): string {
  const sha256 = createHash('sha256').update(text, 'utf8').digest('hex');
  const shardDir = join(rootDir, sha256.slice(0, 2));
  mkdirSync(shardDir, { recursive: true });
  writeFileSync(join(shardDir, `${sha256}.blob`), text);
  writeFileSync(join(shardDir, `${sha256}.meta.json`), JSON.stringify({ sha256, sizeBytes: Buffer.byteLength(text), contentType }));
  return sha256;
}

describe('@neusym/driver-blobs-fs (blobs@1 contract)', () => {
  for (const tc of buildBlobsContractCases(() => {
    const dir = mkdtempSync(join(tmpdir(), 'neusym-blobs-fs-'));
    const blobs = createFsBlobsDriver({ rootDir: dir });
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

  it('persists blobs across driver restart and detects on-disk corruption', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'neusym-blobs-fs-durability-'));
    try {
      const first = createFsBlobsDriver({ rootDir: dir });
      const put = await first.put('tenant-a', 'durable artifact body', { contentType: 'text/markdown' });
      await first.close?.();

      const reopened = createFsBlobsDriver({ rootDir: dir });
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
      const blobs = createFsBlobsDriver({ rootDir: dir });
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
        () => createFsBlobsDriver({ rootDir: dir }),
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

      const blobs = createFsBlobsDriver({ rootDir: dir, legacyTenantId: 'tenant-a' });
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
      const restarted = createFsBlobsDriver({ rootDir: dir });
      assert.equal(await restarted.has('tenant-a', first), true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  /** Where blobs-fs keeps a tenant's blob and its metadata. */
  const filesOf = (dir: string, tenantId: string, sha256: string) => {
    const shardDir = join(dir, fsBlobsTenantDir(tenantId), sha256.slice(0, 2));
    return { shardDir, blobPath: join(shardDir, `${sha256}.blob`), metaPath: join(shardDir, `${sha256}.meta.json`) };
  };

  it('writes the metadata before it publishes the blob, so a put that stops part way never leaves a blob without it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'neusym-blobs-fs-order-'));
    try {
      const blobs = createFsBlobsDriver({ rootDir: dir });
      const text = 'published after its metadata';
      const sha256 = createHash('sha256').update(text).digest('hex');
      const { shardDir, blobPath, metaPath } = filesOf(dir, 'tenant-a', sha256);
      // A non-empty directory where the blob goes: renaming the finished blob into place fails.
      mkdirSync(join(blobPath, 'occupied'), { recursive: true });
      await assert.rejects(() => blobs.put('tenant-a', text, { contentType: 'text/markdown' }));
      assert.equal(JSON.parse(readFileSync(metaPath, 'utf8')).contentType, 'text/markdown');
      assert.deepEqual(readdirSync(shardDir).sort(), [`${sha256}.blob`, `${sha256}.meta.json`], 'no temporary file is left');

      rmSync(blobPath, { recursive: true });
      assert.equal(await blobs.has('tenant-a', sha256), false, 'metadata alone is no blob');
      const put = await blobs.put('tenant-a', text, { contentType: 'text/markdown' });
      assert.equal(put.created, true);
      assert.equal((await blobs.get('tenant-a', put.sha256))?.contentType, 'text/markdown');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('repairs, on the next put of the same bytes, a blob a crash left without metadata, with metadata cut short, or cut short itself', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'neusym-blobs-fs-repair-'));
    try {
      const blobs = createFsBlobsDriver({ rootDir: dir });
      const text = 'repaired by the next put';
      const put = await blobs.put('tenant-a', text, { contentType: 'text/markdown' });
      const { blobPath, metaPath } = filesOf(dir, 'tenant-a', put.sha256);

      unlinkSync(metaPath);
      assert.equal((await blobs.put('tenant-a', text, { contentType: 'text/markdown' })).created, false);
      assert.equal((await blobs.get('tenant-a', put.sha256))?.contentType, 'text/markdown');

      writeFileSync(metaPath, '');
      assert.equal((await blobs.get('tenant-a', put.sha256))?.contentType, 'application/octet-stream', 'served, as binary');
      await blobs.put('tenant-a', text, { contentType: 'text/markdown' });
      assert.equal((await blobs.get('tenant-a', put.sha256))?.contentType, 'text/markdown');

      writeFileSync(blobPath, '');
      assert.equal((await blobs.put('tenant-a', text, { contentType: 'text/markdown' })).created, true);
      const loaded = await blobs.get('tenant-a', put.sha256);
      assert.equal(loaded && new TextDecoder().decode(loaded.data), text);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('writes through a fresh temporary file of its own, never a file or link already there (another process with the same pid)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'neusym-blobs-fs-tmp-'));
    try {
      const blobs = createFsBlobsDriver({ rootDir: dir });
      const text = 'written through its own temporary file';
      const sha256 = createHash('sha256').update(text).digest('hex');
      const { shardDir, blobPath, metaPath } = filesOf(dir, 'tenant-a', sha256);
      mkdirSync(shardDir, { recursive: true });
      const outside = join(dir, 'outside.txt');
      writeFileSync(outside, 'untouched');
      // The names a writer whose temporary names follow its pid would use first.
      for (const target of [blobPath, metaPath]) {
        for (let seq = 1; seq <= 2; seq++) symlinkSync(outside, `${target}.tmp-${process.pid}-${seq}`);
      }
      const put = await blobs.put('tenant-a', text, { contentType: 'text/markdown' });
      assert.equal(readFileSync(outside, 'utf8'), 'untouched');
      const loaded = await blobs.get('tenant-a', put.sha256);
      assert.equal(loaded && new TextDecoder().decode(loaded.data), text);
      assert.equal(loaded?.contentType, 'text/markdown');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('lets other work run while it writes and reads a blob', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'neusym-blobs-fs-async-'));
    let ticks = 0;
    const timer = setInterval(() => ticks++, 1);
    try {
      const blobs = createFsBlobsDriver({ rootDir: dir });
      const put = await blobs.put('tenant-a', new Uint8Array(32 * 1024 * 1024).fill(7));
      const duringPut = ticks;
      assert.equal((await blobs.get('tenant-a', put.sha256))?.sizeBytes, 32 * 1024 * 1024);
      assert.ok(duringPut > 0, 'the put let a timer run');
      assert.ok(ticks > duringPut, 'the get let a timer run');
    } finally {
      clearInterval(timer);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
