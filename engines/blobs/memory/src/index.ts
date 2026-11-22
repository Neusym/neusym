import { createHash } from 'node:crypto';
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

export const MEMORY_BLOBS_MANIFEST: EngineManifest = engineJson as EngineManifest;

interface StoredBlob {
  readonly data: Uint8Array;
  readonly contentType: string;
}

const DEFAULT_TEXT_CONTENT_TYPE = 'text/plain; charset=utf-8';
const DEFAULT_BINARY_CONTENT_TYPE = 'application/octet-stream';

export function createMemoryBlobsEngine(): BlobsEngine {
  const blobs = new Map<string, StoredBlob>();

  return {
    async put(data: Uint8Array | string, options?: BlobPutOptions): Promise<BlobPutResult> {
      const bytes = typeof data === 'string' ? Buffer.from(data, 'utf8') : Uint8Array.from(data);
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      const existing = blobs.get(sha256);
      if (existing) {
        return {
          sha256,
          sizeBytes: existing.data.byteLength,
          contentType: options?.contentType ?? existing.contentType,
          created: false,
        };
      }
      const contentType =
        options?.contentType ?? (typeof data === 'string' ? DEFAULT_TEXT_CONTENT_TYPE : DEFAULT_BINARY_CONTENT_TYPE);
      blobs.set(sha256, { data: Uint8Array.from(bytes), contentType });
      return {
        sha256,
        sizeBytes: bytes.byteLength,
        contentType,
        created: true,
      };
    },

    async get(sha256: string): Promise<BlobObject | undefined> {
      if (!isValidSha256(sha256)) return undefined;
      const entry = blobs.get(sha256);
      if (!entry) return undefined;
      return {
        sha256,
        data: Uint8Array.from(entry.data),
        sizeBytes: entry.data.byteLength,
        contentType: entry.contentType,
      };
    },

    async has(sha256: string): Promise<boolean> {
      if (!isValidSha256(sha256)) return false;
      return blobs.has(sha256);
    },

    async delete(sha256: string): Promise<boolean> {
      if (!isValidSha256(sha256)) return false;
      return blobs.delete(sha256);
    },

    async close(): Promise<void> {
      blobs.clear();
    },
  };
}

export const memoryBlobsEngine: EngineDefinition<BlobsEngine> = {
  manifest: MEMORY_BLOBS_MANIFEST,
  contract: BLOBS_CONTRACT,
  create() {
    return createMemoryBlobsEngine();
  },
};

export default memoryBlobsEngine;
