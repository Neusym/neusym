import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { openWorkspace, runCli } from '../src/index.js';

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

  it('lists and acknowledges notices a notifier kept after the process that took them closed, for the tenant named only', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'neusym-cli-notices-'));
    writeFileSync(
      join(dir, 'workspace.json'),
      JSON.stringify({
        level: 'commit',
        profile: 'test',
        kits: KITS,
        grants: { systemStore: ['tenancy'] },
        bindingOverrides: { notifier: { driver: '@neusym/driver-notifier-file', config: { dir: 'notices' } } },
      })
    );
    const cli = (argv: string[]) => runCli(argv, repoRoot, { env: {} });
    try {
      // What `neusym work` took while no one watched: a notice per tenant, then the process ended.
      const session = await openWorkspace(dir, { fallbackRoot: repoRoot, env: {} });
      let alertId: string;
      try {
        const notifier = session.kernel.requirePort<NoticeDriver>('notifier@1');
        alertId = (await notifier.notify({ tenantId: 'default', kind: 'alert', ref: 'evt-1', title: 'Budget spent', summary: 'scope-1', urgency: 'urgent' })).id;
        await notifier.notify({ id: 'apr-1:requested', tenantId: 'default', kind: 'approval_requested', ref: 'apr-1', title: 'Approve', summary: 'a release' });
        await notifier.notify({ tenantId: 'other', kind: 'escalation', ref: 'esc-1', title: 'Other tenant', summary: 's' });
      } finally {
        await session.close();
      }

      const listed = await cli(['notices', 'list', dir]);
      assert.equal(listed.exitCode, 0);
      const lines = listed.stdout.split('\n');
      assert.equal(lines[0], 'notices (default) · 2 notice(s): 2 pending · 0 acknowledged');
      assert.ok(lines.some((line) => line.includes(alertId) && line.includes('[alert/urgent] evt-1: Budget spent — scope-1')));
      assert.equal(lines.at(-1), 'acknowledge: neusym notices ack <dir> <noticeId>');
      assert.ok(!listed.stdout.includes('Other tenant'));

      const acked = await cli(['notices', 'ack', dir, 'apr-1:requested']);
      assert.match(acked.stdout, /^notice apr-1:requested acknowledged at \d{4}-/);
      await assert.rejects(cli(['notices', 'ack', dir, 'apr-1:requested']), /already acknowledged/);
      await assert.rejects(cli(['notices', 'ack', dir, 'nope']), /Notice "nope" was not found/);
      // A tenant acknowledges only its own notices.
      await assert.rejects(cli(['notices', 'ack', dir, 'apr-1:requested', '--tenant', 'other']), /was not found/);

      const pending = JSON.parse((await cli(['notices', 'list', dir, '--status', 'pending', '--json'])).stdout) as { id: string }[];
      assert.deepEqual(pending.map((n) => n.id), [alertId]);
      const approvals = JSON.parse((await cli(['notices', 'list', dir, '--kind', 'approval_requested', '--json'])).stdout) as { acknowledged: boolean }[];
      assert.deepEqual(approvals.map((n) => n.acknowledged), [true]);
      assert.match((await cli(['notices', 'list', dir, '--tenant', 'other'])).stdout, /Other tenant/);
      await assert.rejects(cli(['notices', 'list', dir, '--status', 'open']), /--status must be pending or acknowledged/);
      await assert.rejects(cli(['notices', 'list', dir, '--kind', 'page']), /Unknown notice kind "page"/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('says plainly that a notifier keeping notices in one process cannot list them', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'neusym-cli-notices-'));
    writeFileSync(join(dir, 'workspace.json'), JSON.stringify({ level: 'commit', profile: 'test', kits: KITS, grants: { systemStore: ['tenancy'] } }));
    try {
      await assert.rejects(
        runCli(['notices', 'list', dir], repoRoot, { env: {} }),
        /The bound notifier, notifier-cli, keeps notices only in the memory of the process that took them, so they cannot be listed or acknowledged here\. Bind a notifier whose inbox outlives the process \(capability "durable"\)/
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps the notices of a local environment in .neusym/notices, owner-only, with no binding of its own', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'neusym-cli-notices-'));
    writeFileSync(join(dir, 'workspace.json'), JSON.stringify({ level: 'commit', profile: 'local', kits: KITS, grants: { systemStore: ['tenancy'] } }));
    try {
      const lines: string[] = [];
      const session = await openWorkspace(dir, { fallbackRoot: repoRoot, env: {}, onNoticeLine: (line) => lines.push(line) });
      try {
        await session.kernel
          .requirePort<NoticeDriver>('notifier@1')
          .notify({ id: 'apr-1:requested', tenantId: 'default', kind: 'approval_requested', ref: 'apr-1', title: 'Approve', summary: 'a release' });
      } finally {
        await session.close();
      }
      // The line still reaches the host's log, and the notice is there for the next process.
      assert.deepEqual(lines, ['[approval_requested] (default) apr-1: Approve — a release']);
      assert.match((await runCli(['notices', 'list', dir], repoRoot, { env: {} })).stdout, /apr-1:requested {2}pending/);
      const notices = join(dir, '.neusym', 'notices');
      assert.equal(readdirSync(join(notices, 'tenants')).length, 1);
      if (process.platform !== 'win32') assert.equal(statSync(notices).mode & 0o777, 0o700);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
