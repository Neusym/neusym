import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { CODE_RELEASE_GATE_REQUIRED, RELEASE_TARGET_KINDS, RELEASES_PORT } from '@neusym/contract-releases';
import { assertReleaseGateAllowsDirectActivation, ReleaseGateRequiredError, type ReleaseGateKernel } from '../src/index.js';

const kernelWith = (ports: Record<string, unknown>): ReleaseGateKernel =>
  ({ getPort: <T>(port: string) => ports[port] as T | undefined }) as ReleaseGateKernel;

describe('@neusym/operator assertReleaseGateAllowsDirectActivation', () => {
  it('lets every kind go live directly while no releases provider is loaded', () => {
    for (const kind of RELEASE_TARGET_KINDS) {
      assert.doesNotThrow(() => assertReleaseGateAllowsDirectActivation(kernelWith({}), { kind }));
    }
  });

  it('refuses every kind with RELEASE_GATE_REQUIRED while releases@1 is loaded, naming how to promote', () => {
    const gated = kernelWith({ [RELEASES_PORT]: {} });
    for (const kind of RELEASE_TARGET_KINDS) {
      assert.throws(
        () => assertReleaseGateAllowsDirectActivation(gated, { kind }),
        (err) => err instanceof ReleaseGateRequiredError && err.code === CODE_RELEASE_GATE_REQUIRED && err.kind === kind
      );
    }
    assert.throws(
      () => assertReleaseGateAllowsDirectActivation(gated, { kind: 'constraint_set', promoteHint: '`neusym releases promote`' }),
      {
        code: 'RELEASE_GATE_REQUIRED',
        message:
          'Direct activation of a constraint set is blocked while releases@1 is loaded; create a release candidate and promote it (`neusym releases promote`).',
      }
    );
  });
});
