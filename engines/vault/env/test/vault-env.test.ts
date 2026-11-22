import { describe, it } from 'node:test';
import { buildVaultContractCases } from '@nsym/contract-vault';
import { createEnvVault } from '../src/index.js';

describe('@nsym/engine-vault-env (contract suite)', () => {
  const cases = buildVaultContractCases(() => ({
    vault: createEnvVault({
      env: { CONNECTOR_API_KEY: 'sk-super-secret-value-999' },
    }),
    knownKey: 'CONNECTOR_API_KEY',
    expectedValue: 'sk-super-secret-value-999',
    missingKey: 'DOES_NOT_EXIST',
  }));

  for (const c of cases) {
    it(c.name, () => c.run());
  }
});
