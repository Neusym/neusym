import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { openWorkspace } from '../src/index.js';

const repoRoot = resolve(import.meta.dirname, '../../../..');

/** A kit set with kits that send notices (approvals, audit-ledger), so the notifier is loaded. */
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

describe('@neusym/cli notices', () => {
  it('writes each notice of the CLI notifier to the host sink, and a writeLine the caller gives wins', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'neusym-cli-notices-'));
    writeFileSync(
      join(dir, 'workspace.json'),
      JSON.stringify({ level: 'commit', profile: 'test', kits: KITS, grants: { systemStore: ['tenancy'] } })
    );
    const notice = {
      tenantId: 'default',
      kind: 'approval_requested',
      ref: 'apr_1',
      title: 'Approval asked for',
      summary: 'A release waits for you.',
    };
    try {
      const lines: string[] = [];
      const session = await openWorkspace(dir, { fallbackRoot: repoRoot, env: {}, onNoticeLine: (line) => lines.push(line) });
      try {
        // What a kit's notice ends up calling, in a `neusym work` process: without the sink it stayed in
        // this process's inbox, which nothing reads.
        await session.kernel.requirePort<NoticeDriver>('notifier@1').notify(notice);
        assert.deepEqual(lines, ['[approval_requested] (default) apr_1: Approval asked for — A release waits for you.']);
      } finally {
        await session.close();
      }

      const sink: string[] = [];
      const own: string[] = [];
      const embedded = await openWorkspace(dir, {
        fallbackRoot: repoRoot,
        env: {},
        onNoticeLine: (line) => sink.push(line),
        runtimeOverrides: { notifier: { writeLine: (line: string) => own.push(line) } },
      });
      try {
        await embedded.kernel.requirePort<NoticeDriver>('notifier@1').notify(notice);
        assert.deepEqual([sink.length, own.length], [0, 1]);
      } finally {
        await embedded.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
