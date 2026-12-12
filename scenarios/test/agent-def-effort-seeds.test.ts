import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { CLI_HARNESS_EFFORTS } from '@neusym/contract-cli-harness';
import { AGENT_DEF_EFFORTS } from '@neusym/contract-executor';
import { MODEL_REASONING_EFFORTS } from '@neusym/contract-model';
import { AGENT_DEF_SEED_EFFORTS, validateAgentDefSeed } from '@neusym/loader';

describe('Agent definition effort seeds', () => {
  it('names the same levels in the seeds, executor@1, cli-harness@1 and model@1', () => {
    // The loader depends on no contract and repeats the list: it must not drift from the contracts'.
    assert.deepEqual([...AGENT_DEF_SEED_EFFORTS], [...MODEL_REASONING_EFFORTS]);
    assert.deepEqual([...AGENT_DEF_EFFORTS], [...MODEL_REASONING_EFFORTS]);
    assert.deepEqual([...CLI_HARNESS_EFFORTS], [...MODEL_REASONING_EFFORTS]);
  });

  it('keeps a seed effort from the list, and refuses any other value instead of dropping it', () => {
    assert.equal(validateAgentDefSeed({ name: 'reviewer', instructions: 'Review.', effort: 'xhigh' }, 'pack').effort, 'xhigh');
    assert.equal('effort' in validateAgentDefSeed({ name: 'reviewer', instructions: 'Review.' }, 'pack'), false);
    for (const effort of ['extreme', 'HIGH', 3, '']) {
      assert.throws(
        () => validateAgentDefSeed({ name: 'reviewer', instructions: 'Review.', effort }, 'pack'),
        /agentDef "reviewer" effort must be one of low, medium, high, xhigh, max/
      );
    }
  });
});
