import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { validateReversibilityPolicySeed } from '../src/domain-seeds.js';

describe('@neusym/loader reversibility policy seeds', () => {
  it('carries evidenceScope and evidenceTools, and refuses malformed ones', () => {
    const seed = validateReversibilityPolicySeed(
      {
        name: 'cross-task',
        rules: [{ id: 'apply', tier: 'cleanup', toolNames: ['x.apply'] }],
        requireTrustedEvidenceTiers: ['one_click', 'cleanup'],
        evidenceScope: 'archive',
        evidenceTools: [' check.verify '],
      },
      'pack'
    );
    assert.equal(seed.evidenceScope, 'archive');
    assert.deepEqual(seed.evidenceTools, ['check.verify']);

    const plain = validateReversibilityPolicySeed({ name: 'plain', rules: [] }, 'pack');
    assert.equal(plain.evidenceScope, undefined);
    assert.equal(plain.evidenceTools, undefined);

    assert.throws(
      () => validateReversibilityPolicySeed({ name: 'bad', rules: [], evidenceScope: 'goal' }, 'pack'),
      /evidenceScope must be task or archive/
    );
    assert.throws(
      () => validateReversibilityPolicySeed({ name: 'bad', rules: [], evidenceTools: ['ok', ''] }, 'pack'),
      /evidenceTools must be an array of non-empty strings/
    );
  });
});
