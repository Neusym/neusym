import assert from 'node:assert/strict';
import { StoreError, type EngineInstance, type KitEnginePort, type PortContract, type TenantBinding } from '@neusym/sdk';
import contractJson from '../contract.json' with { type: 'json' };

export const BLOBS_PORT = 'blobs@1' as const;

export const BLOBS_CONTRACT: PortContract = {
  port: BLOBS_PORT,
  kind: 'engine',
  capabilities: contractJson.capabilities,
  members: contractJson.members,
  readMembers: contractJson.readMembers,
  tenantBinding: contractJson.tenantBinding as Readonly<Record<string, TenantBinding>>,
  description: contractJson.description,
};

const SHA256_PATTERN = /^[0-9a-f]{64}$/;

/** Strict lowercase 64-hex SHA-256 check used by blob drivers to prevent path traversal or bad keys. */
export function isValidSha256(hash: string): boolean {
  return typeof hash === 'string' && SHA256_PATTERN.test(hash);
}

export type BlobObjectLockMode = 'GOVERNANCE' | 'COMPLIANCE';

export interface BlobPutOptions {
  contentType?: string;
  /** Optional WORM / S3 Object Lock retention mode requested by compliance writers (such as audit witnesses). */
  objectLockMode?: BlobObjectLockMode;
  /** Optional ISO-8601 timestamp until which the stored blob must be retained immutably. */
  retentionUntilIso?: string;
}

export interface BlobPutResult {
  readonly sha256: string;
  readonly sizeBytes: number;
  readonly contentType: string;
  /** True when the blob was newly written; false when identical content was already stored. */
  readonly created: boolean;
}

export interface BlobObject {
  readonly sha256: string;
  readonly data: Uint8Array;
  readonly sizeBytes: number;
  readonly contentType: string;
}

/**
 * Blob storage is tenant-scoped (review #2): each tenant has its own content-addressed space. The
 * same content put by two tenants is stored once per tenant, so dedupe (`created`), `has` and
 * `get` never reveal, and `delete` never removes, another tenant's blob, even given its digest.
 */
export interface BlobsEngine extends EngineInstance {
  put(tenantId: string, data: Uint8Array | string, options?: BlobPutOptions): Promise<BlobPutResult>;
  get(tenantId: string, sha256: string): Promise<BlobObject | undefined>;
  has(tenantId: string, sha256: string): Promise<boolean>;
  delete(tenantId: string, sha256: string): Promise<boolean>;
}

/**
 * `blobs@1` as kits get it (review #2): every member takes the caller's context first, and the
 * kernel refuses a call whose tenant id is not the context's with `CONTEXT_TENANT_MISMATCH`. The
 * host keeps the raw `BlobsEngine`.
 */
export type BlobsKitPort = KitEnginePort<Omit<BlobsEngine, keyof EngineInstance>>;

/** Engines refuse a call that names no tenant, so a blob is never stored or read unscoped. */
export function assertBlobTenantId(tenantId: unknown, member: string): asserts tenantId is string {
  if (typeof tenantId !== 'string' || tenantId.trim().length === 0) {
    throw new StoreError('TENANT_REQUIRED', `blobs@1 ${member}() requires a non-empty tenantId.`, { member });
  }
}

export interface BlobsContractFixture {
  blobs: BlobsEngine;
  cleanup?: () => Promise<void> | void;
}

export interface BlobsContractCase {
  name: string;
  run(): Promise<void>;
}

const TENANT_A = 'tenant-a';
const TENANT_B = 'tenant-b';

export function buildBlobsContractCases(
  createFixture: () => Promise<BlobsContractFixture> | BlobsContractFixture
): readonly BlobsContractCase[] {
  return [
    {
      name: 'puts UTF-8 text and binary bytes by SHA-256 and reads them back verbatim',
      run: async () => {
        const fixture = await createFixture();
        try {
          const textRes = await fixture.blobs.put(TENANT_A, 'hello neusym draft!', { contentType: 'text/plain; charset=utf-8' });
          assert.equal(textRes.created, true);
          assert.equal(isValidSha256(textRes.sha256), true);
          assert.equal(textRes.sizeBytes, Buffer.byteLength('hello neusym draft!', 'utf8'));
          assert.equal(textRes.contentType, 'text/plain; charset=utf-8');

          const loadedText = await fixture.blobs.get(TENANT_A, textRes.sha256);
          assert.ok(loadedText);
          assert.equal(loadedText.sha256, textRes.sha256);
          assert.equal(loadedText.contentType, 'text/plain; charset=utf-8');
          assert.equal(new TextDecoder().decode(loadedText.data), 'hello neusym draft!');

          const raw = new Uint8Array([0, 1, 2, 254, 255]);
          const binRes = await fixture.blobs.put(TENANT_A, raw, { contentType: 'application/octet-stream' });
          assert.equal(binRes.created, true);
          assert.equal(binRes.sizeBytes, 5);
          const loadedBin = await fixture.blobs.get(TENANT_A, binRes.sha256);
          assert.ok(loadedBin);
          assert.deepEqual([...loadedBin.data], [0, 1, 2, 254, 255]);
        } finally {
          await fixture.cleanup?.();
        }
      },
    },
    {
      name: 'deduplicates identical content on repeat put without mutating stored bytes',
      run: async () => {
        const fixture = await createFixture();
        try {
          const first = await fixture.blobs.put(TENANT_A, 'same-content', { contentType: 'text/markdown' });
          const second = await fixture.blobs.put(TENANT_A, 'same-content', { contentType: 'text/plain' });
          assert.equal(first.created, true);
          assert.equal(second.created, false);
          assert.equal(second.sha256, first.sha256);
          assert.equal(second.sizeBytes, first.sizeBytes);

          // Defensive copy: mutating returned bytes must not alter stored blob
          const read1 = await fixture.blobs.get(TENANT_A, first.sha256);
          assert.ok(read1);
          read1.data[0] = 0xff;
          const read2 = await fixture.blobs.get(TENANT_A, first.sha256);
          assert.ok(read2);
          assert.equal(new TextDecoder().decode(read2.data), 'same-content');
        } finally {
          await fixture.cleanup?.();
        }
      },
    },
    {
      name: 'reports existence with has, supports delete, and handles invalid/traversal hashes safely',
      run: async () => {
        const fixture = await createFixture();
        try {
          const put = await fixture.blobs.put(TENANT_A, 'ephemeral-payload');
          assert.equal(await fixture.blobs.has(TENANT_A, put.sha256), true);

          assert.equal(await fixture.blobs.has(TENANT_A, '../etc/passwd'), false);
          assert.equal(await fixture.blobs.get(TENANT_A, '../etc/passwd'), undefined);
          assert.equal(await fixture.blobs.delete(TENANT_A, '../etc/passwd'), false);
          assert.equal(await fixture.blobs.has(TENANT_A, 'not-a-sha256'), false);

          assert.equal(await fixture.blobs.delete(TENANT_A, put.sha256), true);
          assert.equal(await fixture.blobs.delete(TENANT_A, put.sha256), false);
          assert.equal(await fixture.blobs.has(TENANT_A, put.sha256), false);
          assert.equal(await fixture.blobs.get(TENANT_A, put.sha256), undefined);
        } finally {
          await fixture.cleanup?.();
        }
      },
    },
    {
      name: "review #2: tenant B cannot get, has, or delete tenant A's blob, even by its digest",
      run: async () => {
        const fixture = await createFixture();
        try {
          const blobA = await fixture.blobs.put(TENANT_A, 'tenant A confidential report', { contentType: 'text/markdown' });
          assert.equal(blobA.created, true);

          // Knowing the digest is not enough: tenant B sees no such blob and cannot delete it.
          assert.equal(await fixture.blobs.has(TENANT_B, blobA.sha256), false);
          assert.equal(await fixture.blobs.get(TENANT_B, blobA.sha256), undefined);
          assert.equal(await fixture.blobs.delete(TENANT_B, blobA.sha256), false);
          assert.equal(await fixture.blobs.has(TENANT_A, blobA.sha256), true);
          const stillA = await fixture.blobs.get(TENANT_A, blobA.sha256);
          assert.equal(stillA && new TextDecoder().decode(stillA.data), 'tenant A confidential report');

          // Dedupe stays within a tenant: tenant B putting the same content learns nothing about
          // tenant A (it is created, with B's own content type), and gets its own copy.
          const blobB = await fixture.blobs.put(TENANT_B, 'tenant A confidential report', { contentType: 'text/plain' });
          assert.equal(blobB.created, true);
          assert.equal(blobB.sha256, blobA.sha256);
          assert.equal(blobB.contentType, 'text/plain');
          assert.equal((await fixture.blobs.get(TENANT_A, blobA.sha256))?.contentType, 'text/markdown');
          assert.equal((await fixture.blobs.get(TENANT_B, blobB.sha256))?.contentType, 'text/plain');

          // Deleting one tenant's copy leaves the other's.
          assert.equal(await fixture.blobs.delete(TENANT_A, blobA.sha256), true);
          assert.equal(await fixture.blobs.has(TENANT_A, blobA.sha256), false);
          assert.equal(await fixture.blobs.has(TENANT_B, blobB.sha256), true);
          const stillB = await fixture.blobs.get(TENANT_B, blobB.sha256);
          assert.equal(stillB && new TextDecoder().decode(stillB.data), 'tenant A confidential report');

          // A call that names no tenant is refused rather than reaching an unscoped store.
          const tenantRequired = (err: unknown) => (err as { code?: unknown }).code === 'TENANT_REQUIRED';
          await assert.rejects(async () => fixture.blobs.put('', 'x'), tenantRequired);
          await assert.rejects(async () => fixture.blobs.get('', blobB.sha256), tenantRequired);
          await assert.rejects(async () => fixture.blobs.has(undefined as unknown as string, blobB.sha256), tenantRequired);
          await assert.rejects(async () => fixture.blobs.delete(' ', blobB.sha256), tenantRequired);
        } finally {
          await fixture.cleanup?.();
        }
      },
    },
  ];
}
