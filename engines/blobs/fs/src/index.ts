import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import {
  BLOBS_CONTRACT,
  isValidSha256,
  type BlobObject,
  type BlobPutOptions,
  type BlobPutResult,
  type BlobsEngine,
} from '@nsym/contract-blobs';
import type { EngineDefinition, EngineManifest } from '@nsym/sdk';
import engineJson from '../engine.json' with { type: 'json' };

export const FS_BLOBS_MANIFEST: EngineManifest = engineJson as EngineManifest;

export interface FsBlobsOptions {
  rootDir: string;
}

interface BlobMetadata {
  readonly sha256: string;
  readonly sizeBytes: number;
  readonly contentType: string;
}

const DEFAULT_TEXT_CONTENT_TYPE = 'text/plain; charset=utf-8';
const DEFAULT_BINARY_CONTENT_TYPE = 'application/octet-stream';

export function createFsBlobsEngine(options: FsBlobsOptions): BlobsEngine {
  const rootDir = resolve(options.rootDir);
  mkdirSync(rootDir, { recursive: true });
  let tmpSeq = 0;

  const pathsFor = (sha256: string): { shardDir: string; blobPath: string; metaPath: string } => {
    const shardDir = join(rootDir, sha256.slice(0, 2));
    return {
      shardDir,
      blobPath: join(shardDir, `${sha256}.blob`),
      metaPath: join(shardDir, `${sha256}.meta.json`),
    };
  };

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
    async put(data: Uint8Array | string, putOptions?: BlobPutOptions): Promise<BlobPutResult> {
      const bytes = typeof data === 'string' ? Buffer.from(data, 'utf8') : Uint8Array.from(data);
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      const { shardDir, blobPath, metaPath } = pathsFor(sha256);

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

    async get(sha256: string): Promise<BlobObject | undefined> {
      if (!isValidSha256(sha256)) return undefined;
      const { blobPath, metaPath } = pathsFor(sha256);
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

    async has(sha256: string): Promise<boolean> {
      if (!isValidSha256(sha256)) return false;
      return existsSync(pathsFor(sha256).blobPath);
    },

    async delete(sha256: string): Promise<boolean> {
      if (!isValidSha256(sha256)) return false;
      const { blobPath, metaPath } = pathsFor(sha256);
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

export const fsBlobsEngine: EngineDefinition<BlobsEngine> = {
  manifest: FS_BLOBS_MANIFEST,
  contract: BLOBS_CONTRACT,
  create(_env, config) {
    return createFsBlobsEngine({ rootDir: config.rootDir as string });
  },
};

export default fsBlobsEngine;
