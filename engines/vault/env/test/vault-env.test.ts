import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildVaultContractCases } from '@neusym/contract-vault';
import { createEnvVault } from '../src/index.js';

describe('@neusym/engine-vault-env (contract suite)', () => {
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

  it('review #11: only own string values are secrets, never inherited or non-string properties', async () => {
    const source = Object.assign(Object.create({ INHERITED_KEY: 'from-prototype' }) as Record<string, string>, {
      OWN_KEY: 'own-value',
    });
    (source as Record<string, unknown>).NOT_A_STRING = 42;
    const vault = createEnvVault({ env: source });
    assert.equal((await vault.lease('OWN_KEY', 60)).value, 'own-value');
    for (const key of ['INHERITED_KEY', 'constructor', 'toString', '__proto__', 'NOT_A_STRING']) {
      await assert.rejects(vault.lease(key, 60), { code: 'VAULT_KEY_NOT_FOUND' }, key);
    }
  });
});
