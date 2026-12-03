import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { scaffoldKitPackage } from '../src/index.js';

describe('neusym kit init (scaffold)', () => {
  it('takes only ids that name valid exports in the generated code', () => {
    const root = mkdtempSync(join(tmpdir(), 'neusym-kit-ids-'));
    try {
      for (const id of ['2fa', '9-lives', '-metrics', 'metrics-', 'custom--metrics', 'Metrics', 'a'.repeat(64)]) {
        assert.throws(() => scaffoldKitPackage(`runtime/${id}`, root), /Invalid kit id/, id);
      }
      for (const id of ['metrics', 'custom-metrics', 'v2-metrics', 'a1-b2']) {
        assert.equal(scaffoldKitPackage(`runtime/${id}`, root).id, id);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
