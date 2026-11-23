import assert from 'node:assert/strict';
import type { EngineInstance, PortContract } from '@nsym/sdk';
import contractJson from '../contract.json' with { type: 'json' };

export const BLOBS_PORT = 'blobs@1' as const;

export const BLOBS_CONTRACT: PortContract = {
  port: BLOBS_PORT,
  kind: 'engine',
  capabilities: contractJson.capabilities,
  members: contractJson.members,
  readMembers: contractJson.readMembers,
  description: contractJson.description,
};

const SHA256_PATTERN = /^[0-9a-f]{64}$/;

/** Strict lowercase 64-hex SHA-256 check used by blob drivers to prevent path traversal or bad keys. */
export function isValidSha256(hash: string): boolean {
  return typeof hash === 'string' && SHA256_PATTERN.test(hash);
}

export interface BlobPutOptions {
  contentType?: string;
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

export interface BlobsEngine extends EngineInstance {
  put(data: Uint8Array | string, options?: BlobPutOptions): Promise<BlobPutResult>;
  get(sha256: string): Promise<BlobObject | undefined>;
  has(sha256: string): Promise<boolean>;
  delete(sha256: string): Promise<boolean>;
}

export interface BlobsContractFixture {
  blobs: BlobsEngine;
  cleanup?: () => Promise<void> | void;
}

export interface BlobsContractCase {
  name: string;
  run(): Promise<void>;
}

export function buildBlobsContractCases(
  createFixture: () => Promise<BlobsContractFixture> | BlobsContractFixture
): readonly BlobsContractCase[] {
  return [
    {
      name: 'puts UTF-8 text and binary bytes by SHA-256 and reads them back verbatim',
      run: async () => {
        const fixture = await createFixture();
        try {
          const textRes = await fixture.blobs.put('hello neusym draft!', { contentType: 'text/plain; charset=utf-8' });
          assert.equal(textRes.created, true);
          assert.equal(isValidSha256(textRes.sha256), true);
          assert.equal(textRes.sizeBytes, Buffer.byteLength('hello neusym draft!', 'utf8'));
          assert.equal(textRes.contentType, 'text/plain; charset=utf-8');

          const loadedText = await fixture.blobs.get(textRes.sha256);
          assert.ok(loadedText);
          assert.equal(loadedText.sha256, textRes.sha256);
          assert.equal(loadedText.contentType, 'text/plain; charset=utf-8');
          assert.equal(new TextDecoder().decode(loadedText.data), 'hello neusym draft!');

          const raw = new Uint8Array([0, 1, 2, 254, 255]);
          const binRes = await fixture.blobs.put(raw, { contentType: 'application/octet-stream' });
          assert.equal(binRes.created, true);
          assert.equal(binRes.sizeBytes, 5);
          const loadedBin = await fixture.blobs.get(binRes.sha256);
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
          const first = await fixture.blobs.put('same-content', { contentType: 'text/markdown' });
          const second = await fixture.blobs.put('same-content', { contentType: 'text/plain' });
          assert.equal(first.created, true);
          assert.equal(second.created, false);
          assert.equal(second.sha256, first.sha256);
          assert.equal(second.sizeBytes, first.sizeBytes);

          // Defensive copy: mutating returned bytes must not alter stored blob
          const read1 = await fixture.blobs.get(first.sha256);
          assert.ok(read1);
          read1.data[0] = 0xff;
          const read2 = await fixture.blobs.get(first.sha256);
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
          const put = await fixture.blobs.put('ephemeral-payload');
          assert.equal(await fixture.blobs.has(put.sha256), true);

          assert.equal(await fixture.blobs.has('../etc/passwd'), false);
          assert.equal(await fixture.blobs.get('../etc/passwd'), undefined);
          assert.equal(await fixture.blobs.delete('../etc/passwd'), false);
          assert.equal(await fixture.blobs.has('not-a-sha256'), false);

          assert.equal(await fixture.blobs.delete(put.sha256), true);
          assert.equal(await fixture.blobs.delete(put.sha256), false);
          assert.equal(await fixture.blobs.has(put.sha256), false);
          assert.equal(await fixture.blobs.get(put.sha256), undefined);
        } finally {
          await fixture.cleanup?.();
        }
      },
    },
  ];
}
