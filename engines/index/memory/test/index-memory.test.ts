import { describe, it } from 'node:test';
import { buildIndexContractCases } from '@neusym/contract-index';
import { createMemoryIndexEngine } from '../src/index.js';

describe('@neusym/engine-index-memory (index@1 contract)', () => {
  for (const tc of buildIndexContractCases(() => {
    const index = createMemoryIndexEngine();
    return { index, cleanup: () => index.close?.() };
  })) {
    it(tc.name, async () => {
      await tc.run();
    });
  }
});
