import { createHash } from 'node:crypto';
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

export const MEMORY_BLOBS_MANIFEST: DriverManifest = driverJson as DriverManifest;

interface StoredBlob {
  readonly data: Uint8Array;
  readonly contentType: string;
}

const DEFAULT_TEXT_CONTENT_TYPE = 'text/plain; charset=utf-8';
const DEFAULT_BINARY_CONTENT_TYPE = 'application/octet-stream';

export function createMemoryBlobsDriver(): BlobsDriver {
  // One content-addressed space per tenant (review #2): dedupe, has, get and delete never look
  // outside the tenant the call names.
  const tenants = new Map<string, Map<string, StoredBlob>>();
  const blobsOf = (tenantId: string): Map<string, StoredBlob> | undefined => tenants.get(tenantId);

  return {
    async put(tenantId: string, data: Uint8Array | string, options?: BlobPutOptions): Promise<BlobPutResult> {
      assertBlobTenantId(tenantId, 'put');
      const bytes = typeof data === 'string' ? Buffer.from(data, 'utf8') : Uint8Array.from(data);
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      let blobs = blobsOf(tenantId);
      if (!blobs) {
        blobs = new Map();
        tenants.set(tenantId, blobs);
      }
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

    async get(tenantId: string, sha256: string): Promise<BlobObject | undefined> {
      assertBlobTenantId(tenantId, 'get');
      if (!isValidSha256(sha256)) return undefined;
      const entry = blobsOf(tenantId)?.get(sha256);
      if (!entry) return undefined;
      return {
        sha256,
        data: Uint8Array.from(entry.data),
        sizeBytes: entry.data.byteLength,
        contentType: entry.contentType,
      };
    },

    async has(tenantId: string, sha256: string): Promise<boolean> {
      assertBlobTenantId(tenantId, 'has');
      if (!isValidSha256(sha256)) return false;
      return blobsOf(tenantId)?.has(sha256) ?? false;
    },

    async delete(tenantId: string, sha256: string): Promise<boolean> {
      assertBlobTenantId(tenantId, 'delete');
      if (!isValidSha256(sha256)) return false;
      return blobsOf(tenantId)?.delete(sha256) ?? false;
    },

    async close(): Promise<void> {
      tenants.clear();
    },
  };
}

export const memoryBlobsDriver: DriverDefinition<BlobsDriver> = {
  manifest: MEMORY_BLOBS_MANIFEST,
  contract: BLOBS_CONTRACT,
  create() {
    return createMemoryBlobsDriver();
  },
};

export default memoryBlobsDriver;
