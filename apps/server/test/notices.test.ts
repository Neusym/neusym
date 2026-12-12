import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { openServerWorkspace } from '../src/index.js';

const repoRoot = resolve(import.meta.dirname, '../../../..');

/** The kit set a server workspace composes with (as in the probes test). */
const KITS = [
  '@neusym/kit-intake@0.1.0',
  '@neusym/kit-tasks@0.1.0',
  '@neusym/kit-harness@0.1.0',
  '@neusym/kit-tool-gateway@0.1.0',
  '@neusym/kit-secrets@0.1.0',
  '@neusym/kit-budget@0.1.0',
  '@neusym/kit-tenancy@0.1.0',
  '@neusym/kit-injection-guard@0.1.0',
  '@neusym/kit-observability@0.1.0',
  '@neusym/kit-diagnostics@0.1.0',
  '@neusym/kit-goals@0.1.0',
  '@neusym/kit-artifacts@0.1.0',
  '@neusym/kit-validators@0.1.0',
  '@neusym/kit-completion-gate@0.1.0',
  '@neusym/kit-action-gate@0.1.0',
  '@neusym/kit-operation-journal@0.1.0',
  '@neusym/kit-audit-ledger@0.1.0',
  '@neusym/kit-approvals@0.1.0',
];

/** The host's `notifier@1` driver (`NotifierDriver`), as far as this test needs it. */
interface NoticeDriver {
  notify(input: Record<string, unknown>): Promise<{ id: string }>;
}

describe('@neusym/server notices', () => {
  it('writes each notice of the CLI notifier to the host sink, so it does not stay in the process inbox', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'neusym-notices-'));
    writeFileSync(
      join(dir, 'workspace.json'),
      JSON.stringify({ level: 'commit', profile: 'test', kits: KITS, grants: { systemStore: ['tenancy'] } }, null, 2)
    );
    const lines: string[] = [];
    const ws = await openServerWorkspace(dir, { fallbackRoot: repoRoot, onNoticeLine: (line) => lines.push(line) });
    try {
      // What a kit's notice (an alert rule, an approval asked for, a disagreed review) ends up calling.
      const notifier = ws.kernel.requirePort<NoticeDriver>('notifier@1');
      await notifier.notify({
        tenantId: 'default',
        kind: 'alert',
        ref: 'review-disagreed:rev_1',
        title: 'Independent review disagreed',
        summary: 'Two reviewers did not agree.',
        urgency: 'high',
      });
      assert.equal(lines.length, 1);
      assert.match(lines[0]!, /\[alert\/high\] \(default\) review-disagreed:rev_1: Independent review disagreed/);
    } finally {
      await ws.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
