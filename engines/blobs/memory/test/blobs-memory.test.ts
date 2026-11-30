import { describe, it } from 'node:test';
import { buildBlobsContractCases } from '@neusym/contract-blobs';
import { createMemoryBlobsEngine } from '../src/index.js';

describe('@neusym/engine-blobs-memory (blobs@1 contract)', () => {
  for (const tc of buildBlobsContractCases(() => {
    const blobs = createMemoryBlobsEngine();
    return { blobs, cleanup: () => blobs.close?.() };
  })) {
    it(tc.name, async () => {
      await tc.run();
    });
  }
});
