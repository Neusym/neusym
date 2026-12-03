import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, promises as fsp, readdirSync, renameSync, rmdirSync, unlinkSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import {
  assertBlobTenantId,
  BLOBS_CONTRACT,
  isValidSha256,
  type BlobObject,
  type BlobPutOptions,
  type BlobPutResult,
  type BlobsDriver,
} from '@neusym/contract-blobs';
import type { DriverDefinition, DriverManifest } from '@neusym/sdk';
import driverJson from '../driver.json' with { type: 'json' };

export const FS_BLOBS_MANIFEST: DriverManifest = driverJson as DriverManifest;

export interface FsBlobsOptions {
  rootDir: string;
  /**
   * The tenant that owns blobs stored before blobs became tenant-scoped (review #2), in the old
   * layout `<rootDir>/<xx>/<sha256>.blob`. When set, they move into this tenant's directory on
   * start. When unset and such blobs exist, the driver refuses to start (`BLOBS_LEGACY_UNSCOPED`):
   * their owner is unknown, so it neither serves them to every tenant nor silently hides them.
   */
  legacyTenantId?: string;
}

/**
 * A tenant's directory under `rootDir` (review #2): `tenants/<sha256 of the tenant id>`. Hashing
 * keeps any tenant id a single, fixed-length, lowercase path segment, so no id can traverse
 * (`..`, `/`), overflow a file name, or collide with another on a case-insensitive filesystem.
 */
export function fsBlobsTenantDir(tenantId: string): string {
  return join('tenants', createHash('sha256').update(tenantId, 'utf8').digest('hex'));
}

const SHARD_PATTERN = /^[0-9a-f]{2}$/;
const ENTRY_PATTERN = /^([0-9a-f]{64})\.(blob|meta\.json)$/;

function isMissing(err: unknown): boolean {
  return (err as { code?: unknown } | null)?.code === 'ENOENT';
}

/** The size of the file at `path`, or undefined when there is none. */
async function sizeOf(path: string): Promise<number | undefined> {
  try {
    return (await fsp.stat(path)).size;
  } catch (err) {
    if (isMissing(err)) return undefined;
    throw err;
  }
}

/**
 * Flushes a directory's entries (a rename into it) to disk. Some platforms cannot open or flush a
 * directory; the rename is atomic there all the same, only not yet durable.
 */
async function syncDir(dir: string): Promise<void> {
  const handle = await fsp.open(dir, 'r').catch(() => undefined);
  if (!handle) return;
  try {
    await handle.sync();
  } catch {
    // As above.
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/**
 * Writes `data` to `targetPath` so that the path holds either nothing (or what it held before) or
 * all of `data`, even after a crash or power loss: the bytes go to a temporary file beside it, are
 * flushed to disk, and only then is the file renamed into place and the directory flushed. The
 * temporary name is random and created exclusively, so two writers (two processes on one volume,
 * each pid 1 in its container) never write into one temporary file, and a file or link already at
 * that name is never written through.
 */
async function writeAtomic(targetPath: string, data: Uint8Array | string): Promise<void> {
  const tmpPath = `${targetPath}.tmp-${randomBytes(8).toString('hex')}`;
  try {
    const handle = await fsp.open(tmpPath, 'wx');
    try {
      await handle.writeFile(data);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await fsp.rename(tmpPath, targetPath);
  } catch (err) {
    await fsp.unlink(tmpPath).catch(() => undefined);
    throw err;
  }
  await syncDir(dirname(targetPath));
}

/** Blob and metadata files in the pre-review-#2 layout, metadata first within each shard. */
function legacyEntries(rootDir: string): { shardDir: string; name: string; sha256: string; isBlob: boolean }[] {
  const found: { shardDir: string; name: string; sha256: string; isBlob: boolean }[] = [];
  for (const shard of readdirSync(rootDir, { withFileTypes: true })) {
    if (!shard.isDirectory() || !SHARD_PATTERN.test(shard.name)) continue;
    const shardDir = join(rootDir, shard.name);
    const entries = readdirSync(shardDir)
      .map((name) => ({ name, match: ENTRY_PATTERN.exec(name) }))
      .filter((e) => e.match !== null && e.match[1]!.startsWith(shard.name))
      .map((e) => ({ shardDir, name: e.name, sha256: e.match![1]!, isBlob: e.match![2] === 'blob' }))
      // Metadata before its blob: once a blob is visible in its new place, its metadata is there.
      .sort((a, b) => Number(a.isBlob) - Number(b.isBlob) || a.name.localeCompare(b.name));
    found.push(...entries);
  }
  return found;
}

interface BlobMetadata {
  readonly sha256: string;
  readonly sizeBytes: number;
  readonly contentType: string;
}

/**
 * A blob's stored content type, or undefined when its metadata file is missing or cannot be read
 * (cut short by a crash of a version that did not flush it): the blob is then served as binary.
 */
async function storedContentType(metaPath: string): Promise<string | undefined> {
  let raw: string;
  try {
    raw = await fsp.readFile(metaPath, 'utf8');
  } catch (err) {
    if (isMissing(err)) return undefined;
    throw err;
  }
  try {
    const parsed = JSON.parse(raw) as Partial<BlobMetadata> | null;
    return typeof parsed?.contentType === 'string' ? parsed.contentType : undefined;
  } catch {
    return undefined;
  }
}

const DEFAULT_TEXT_CONTENT_TYPE = 'text/plain; charset=utf-8';
const DEFAULT_BINARY_CONTENT_TYPE = 'application/octet-stream';

export function createFsBlobsDriver(options: FsBlobsOptions): BlobsDriver {
  const rootDir = resolve(options.rootDir);
  mkdirSync(rootDir, { recursive: true });

  const pathsFor = (tenantId: string, sha256: string): { shardDir: string; blobPath: string; metaPath: string } => {
    const shardDir = join(rootDir, fsBlobsTenantDir(tenantId), sha256.slice(0, 2));
    return {
      shardDir,
      blobPath: join(shardDir, `${sha256}.blob`),
      metaPath: join(shardDir, `${sha256}.meta.json`),
    };
  };

  // review #2: blobs stored before tenant scoping have no owner on disk. Move them to the tenant the
  // operator names, or refuse to start: serving them to every tenant would leak them, and hiding
  // them would make earlier artifacts look lost.
  const legacy = legacyEntries(rootDir);
  if (legacy.length > 0) {
    if (options.legacyTenantId === undefined) {
      const blobCount = legacy.filter((e) => e.isBlob).length;
      if (blobCount > 0) {
        throw Object.assign(
          new Error(
            `blobs-fs: ${blobCount} blob(s) under "${rootDir}" were stored before blobs became tenant-scoped, ` +
              'and the tenant that owns them is unknown. Nothing was read, moved or deleted. Set the driver config ' +
              '"legacyTenantId" to the tenant that owns them (they move into its directory on start), or move the ' +
              `two-hex-digit shard directories out of "${rootDir}".`
          ),
          { code: 'BLOBS_LEGACY_UNSCOPED', details: { rootDir, blobCount } }
        );
      }
    } else {
      assertBlobTenantId(options.legacyTenantId, 'legacyTenantId');
      for (const entry of legacy) {
        const target = pathsFor(options.legacyTenantId, entry.sha256);
        const from = join(entry.shardDir, entry.name);
        mkdirSync(target.shardDir, { recursive: true });
        try {
          const to = entry.isBlob ? target.blobPath : target.metaPath;
          // Content-addressed: a copy already in place is the same content, so the old one goes.
          if (existsSync(to)) unlinkSync(from);
          else renameSync(from, to);
        } catch (err) {
          // Another process on the same directory moved it first.
          if (!isMissing(err)) throw err;
        }
      }
      for (const shardDir of new Set(legacy.map((e) => e.shardDir))) {
        try {
          rmdirSync(shardDir);
        } catch {
          // Left in place when something else (an interrupted write's temp file) is still in it.
        }
      }
    }
  }

  return {
    async put(tenantId: string, data: Uint8Array | string, putOptions?: BlobPutOptions): Promise<BlobPutResult> {
      assertBlobTenantId(tenantId, 'put');
      const bytes = typeof data === 'string' ? Buffer.from(data, 'utf8') : Uint8Array.from(data);
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      const { shardDir, blobPath, metaPath } = pathsFor(tenantId, sha256);
      const contentType =
        putOptions?.contentType ?? (typeof data === 'string' ? DEFAULT_TEXT_CONTENT_TYPE : DEFAULT_BINARY_CONTENT_TYPE);
      const meta: BlobMetadata = { sha256, sizeBytes: bytes.byteLength, contentType };

      // The name is the digest, so a stored blob of another size is a file a crash cut short (in a
      // version that did not flush before renaming): it is written again below, never kept.
      if ((await sizeOf(blobPath)) === bytes.byteLength) {
        const stored = await storedContentType(metaPath);
        // Metadata lost to such a crash is put back with what this put names.
        if (stored === undefined) await writeAtomic(metaPath, JSON.stringify(meta));
        return {
          sha256,
          sizeBytes: bytes.byteLength,
          contentType: putOptions?.contentType ?? stored ?? contentType,
          created: false,
        };
      }

      // Metadata first, then the blob: a blob is visible only once it is complete and its metadata
      // is on disk. A crash in between leaves metadata without a blob, which every reader takes as
      // absent and the next put of the same bytes replaces; a crash before either rename leaves
      // only a temporary file, which no reader looks at.
      await fsp.mkdir(shardDir, { recursive: true });
      await writeAtomic(metaPath, JSON.stringify(meta));
      await writeAtomic(blobPath, bytes);

      return {
        sha256,
        sizeBytes: bytes.byteLength,
        contentType,
        created: true,
      };
    },

    async get(tenantId: string, sha256: string): Promise<BlobObject | undefined> {
      assertBlobTenantId(tenantId, 'get');
      if (!isValidSha256(sha256)) return undefined;
      const { blobPath, metaPath } = pathsFor(tenantId, sha256);
      let buf: Buffer;
      try {
        buf = await fsp.readFile(blobPath);
      } catch (err) {
        if (isMissing(err)) return undefined;
        throw err;
      }
      const actual = createHash('sha256').update(buf).digest('hex');
      if (actual !== sha256) {
        throw new Error(`Blob integrity check failed for "${sha256}": computed "${actual}".`);
      }

      return {
        sha256,
        data: Uint8Array.from(buf),
        sizeBytes: buf.byteLength,
        contentType: (await storedContentType(metaPath)) ?? DEFAULT_BINARY_CONTENT_TYPE,
      };
    },

    async has(tenantId: string, sha256: string): Promise<boolean> {
      assertBlobTenantId(tenantId, 'has');
      if (!isValidSha256(sha256)) return false;
      return (await sizeOf(pathsFor(tenantId, sha256).blobPath)) !== undefined;
    },

    async delete(tenantId: string, sha256: string): Promise<boolean> {
      assertBlobTenantId(tenantId, 'delete');
      if (!isValidSha256(sha256)) return false;
      const { blobPath, metaPath } = pathsFor(tenantId, sha256);
      // The blob first: once it is gone every reader takes the blob as absent, whatever follows.
      try {
        await fsp.unlink(blobPath);
      } catch (err) {
        if (isMissing(err)) return false;
        throw err;
      }
      await fsp.unlink(metaPath).catch((err: unknown) => {
        if (!isMissing(err)) throw err;
      });
      return true;
    },

    async close(): Promise<void> {
      // No open file handles are retained between calls.
    },
  };
}

export const fsBlobsDriver: DriverDefinition<BlobsDriver> = {
  manifest: FS_BLOBS_MANIFEST,
  contract: BLOBS_CONTRACT,
  create(_env, config) {
    return createFsBlobsDriver({
      rootDir: config.rootDir as string,
      ...(typeof config.legacyTenantId === 'string' ? { legacyTenantId: config.legacyTenantId } : {}),
    });
  },
};

export default fsBlobsDriver;
