import { describe, it } from 'node:test';
import { buildBlobsContractCases } from '@neusym/contract-blobs';
import { createMemoryBlobsDriver } from '../src/index.js';

describe('@neusym/driver-blobs-memory (blobs@1 contract)', () => {
  for (const tc of buildBlobsContractCases(() => {
    const blobs = createMemoryBlobsDriver();
    return { blobs, cleanup: () => blobs.close?.() };
  })) {
    it(tc.name, async () => {
      await tc.run();
    });
  }
});
