import { describe, it } from 'node:test';
import { buildSearchIndexContractCases } from '@neusym/contract-search-index';
import { createMemorySearchIndexDriver } from '../src/index.js';

describe('@neusym/driver-search-index-memory (search-index@1 contract)', () => {
  for (const tc of buildSearchIndexContractCases(() => {
    const index = createMemorySearchIndexDriver();
    return { index, cleanup: () => index.close?.() };
  })) {
    it(tc.name, async () => {
      await tc.run();
    });
  }
});
