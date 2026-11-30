import { describe, it } from 'node:test';
import { buildIndexContractCases } from '@neusym/contract-index';
import { createMemoryIndexDriver } from '../src/index.js';

describe('@neusym/driver-index-memory (index@1 contract)', () => {
  for (const tc of buildIndexContractCases(() => {
    const index = createMemoryIndexDriver();
    return { index, cleanup: () => index.close?.() };
  })) {
    it(tc.name, async () => {
      await tc.run();
    });
  }
});
