import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildNotifierContractCases } from '@neusym/contract-notifier';
import { createCliNotifierEngine } from '../src/index.js';

describe('@neusym/engine-notifier-cli (notifier@1 contract)', () => {
  for (const tc of buildNotifierContractCases(() => {
    const notifier = createCliNotifierEngine();
    return { notifier, cleanup: () => notifier.close?.() };
  })) {
    it(tc.name, async () => {
      await tc.run();
    });
  }

  it('forwards formatted inbox notices to writeLine when provided', async () => {
    const lines: string[] = [];
    const notifier = createCliNotifierEngine({ writeLine: (l) => lines.push(l) });
    await notifier.notify({
      tenantId: 'tenant-a',
      kind: 'approval_requested',
      ref: 'apr-42',
      title: 'Send payment',
      summary: 'Amount 500 USD',
    });
    assert.equal(lines.length, 1);
    assert.ok(lines[0]?.includes('apr-42'));
    assert.ok(lines[0]?.includes('Send payment'));
  });
});
