import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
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

const DEFAULT_TEXT_CONTENT_TYPE = 'text/plain; charset=utf-8';
const DEFAULT_BINARY_CONTENT_TYPE = 'application/octet-stream';

export function createFsBlobsDriver(options: FsBlobsOptions): BlobsDriver {
  const rootDir = resolve(options.rootDir);
  mkdirSync(rootDir, { recursive: true });
  let tmpSeq = 0;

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

  const writeAtomic = (targetPath: string, data: Uint8Array | string): void => {
    const tmpPath = `${targetPath}.tmp-${process.pid}-${++tmpSeq}`;
    try {
      writeFileSync(tmpPath, data);
      renameSync(tmpPath, targetPath);
    } catch (err) {
      try {
        if (existsSync(tmpPath)) unlinkSync(tmpPath);
      } catch {
        // Best-effort cleanup of temp file.
      }
      throw err;
    }
  };

  const readMeta = (metaPath: string, sha256: string, sizeBytes: number): BlobMetadata => {
    if (existsSync(metaPath)) {
      const parsed = JSON.parse(readFileSync(metaPath, 'utf8')) as Partial<BlobMetadata>;
      if (typeof parsed.contentType === 'string') {
        return {
          sha256,
          sizeBytes: typeof parsed.sizeBytes === 'number' ? parsed.sizeBytes : sizeBytes,
          contentType: parsed.contentType,
        };
      }
    }
    return { sha256, sizeBytes, contentType: DEFAULT_BINARY_CONTENT_TYPE };
  };

  return {
    async put(tenantId: string, data: Uint8Array | string, putOptions?: BlobPutOptions): Promise<BlobPutResult> {
      assertBlobTenantId(tenantId, 'put');
      const bytes = typeof data === 'string' ? Buffer.from(data, 'utf8') : Uint8Array.from(data);
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      const { shardDir, blobPath, metaPath } = pathsFor(tenantId, sha256);

      if (existsSync(blobPath)) {
        const meta = readMeta(metaPath, sha256, bytes.byteLength);
        return {
          sha256,
          sizeBytes: meta.sizeBytes,
          contentType: putOptions?.contentType ?? meta.contentType,
          created: false,
        };
      }

      mkdirSync(shardDir, { recursive: true });
      const contentType =
        putOptions?.contentType ?? (typeof data === 'string' ? DEFAULT_TEXT_CONTENT_TYPE : DEFAULT_BINARY_CONTENT_TYPE);
      const meta: BlobMetadata = { sha256, sizeBytes: bytes.byteLength, contentType };

      writeAtomic(blobPath, bytes);
      writeAtomic(metaPath, JSON.stringify(meta));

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
      if (!existsSync(blobPath)) return undefined;

      const buf = readFileSync(blobPath);
      const actual = createHash('sha256').update(buf).digest('hex');
      if (actual !== sha256) {
        throw new Error(`Blob integrity check failed for "${sha256}": computed "${actual}".`);
      }

      const meta = readMeta(metaPath, sha256, buf.byteLength);
      return {
        sha256,
        data: Uint8Array.from(buf),
        sizeBytes: buf.byteLength,
        contentType: meta.contentType,
      };
    },

    async has(tenantId: string, sha256: string): Promise<boolean> {
      assertBlobTenantId(tenantId, 'has');
      if (!isValidSha256(sha256)) return false;
      return existsSync(pathsFor(tenantId, sha256).blobPath);
    },

    async delete(tenantId: string, sha256: string): Promise<boolean> {
      assertBlobTenantId(tenantId, 'delete');
      if (!isValidSha256(sha256)) return false;
      const { blobPath, metaPath } = pathsFor(tenantId, sha256);
      if (!existsSync(blobPath)) return false;
      unlinkSync(blobPath);
      if (existsSync(metaPath)) unlinkSync(metaPath);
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
