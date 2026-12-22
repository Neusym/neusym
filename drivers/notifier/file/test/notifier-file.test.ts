import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { describe, it } from 'node:test';
import { buildDurableNotifierContractCases, buildNotifierContractCases, NOTICES_DURABLE_CAPABILITY } from '@neusym/contract-notifier';
import type { Clock, DriverCreateEnv } from '@neusym/sdk';
import fileNotifierDriver, { createFileNotifierDriver, fileNotifierNoticeFile, fileNotifierTenantDir } from '../src/index.js';

const posix = process.platform !== 'win32';
const DAY_MS = 24 * 60 * 60 * 1_000;

function scratch(): string {
  return mkdtempSync(join(tmpdir(), 'neusym-notifier-file-'));
}

function settableClock(startIso: string): Clock & { advance(ms: number): void } {
  let now = Date.parse(startIso);
  return {
    nowMs: () => now,
    nowIso: () => new Date(now).toISOString(),
    advance(ms: number) {
      now += ms;
    },
  };
}

const modeOf = (path: string): number => statSync(path).mode & 0o777;

describe('@neusym/driver-notifier-file (notifier@1 contract)', () => {
  for (const tc of buildNotifierContractCases(() => {
    const root = scratch();
    const notifier = createFileNotifierDriver({ dir: join(root, 'notices') });
    return { notifier, cleanup: () => rmSync(root, { recursive: true, force: true }) };
  })) {
    it(tc.name, async () => {
      await tc.run();
    });
  }

  for (const tc of buildDurableNotifierContractCases(() => {
    const root = scratch();
    return {
      open: () => createFileNotifierDriver({ dir: join(root, 'notices') }),
      cleanup: () => rmSync(root, { recursive: true, force: true }),
    };
  })) {
    it(tc.name, async () => {
      await tc.run();
    });
  }
});

describe('@neusym/driver-notifier-file', () => {
  it('says its inbox outlives the process, and loads from a binding with the host log as writeLine', async () => {
    assert.ok(fileNotifierDriver.manifest.capabilities.includes(NOTICES_DURABLE_CAPABILITY));
    const root = scratch();
    try {
      const lines: string[] = [];
      const env = {
        clock: settableClock('2026-12-01T00:00:00.000Z'),
        ids: { next: () => 'same-id-in-every-process' },
        requireDriver: () => {
          throw new Error('none');
        },
        getDriver: () => undefined,
        secrets: {},
        runtime: { writeLine: (line: string) => lines.push(line) },
      } satisfies DriverCreateEnv;
      const notifier = await fileNotifierDriver.create(env, { dir: join(root, 'notices'), maxAgeDays: 7 });
      const first = await notifier.notify({ tenantId: 't1', kind: 'alert', ref: 'evt-1', title: 'Budget spent', summary: 'scope-1', urgency: 'urgent' });
      const second = await notifier.notify({ tenantId: 't1', kind: 'alert', ref: 'evt-2', title: 'Budget spent', summary: 'scope-2' });
      // A notice without an id gets one unique across processes, not the host's per-process sequence.
      assert.notEqual(first.id, second.id);
      assert.match(first.id, /^ntc_[0-9a-f-]{36}$/);
      assert.equal(first.createdAt, '2026-12-01T00:00:00.000Z');
      // A retry under a kept id writes no second line.
      await notifier.notify({ id: first.id, tenantId: 't1', kind: 'alert', ref: 'evt-1', title: 'Budget spent', summary: 'scope-1' });
      assert.deepEqual(lines, ['[alert/urgent] (t1) evt-1: Budget spent — scope-1', '[alert] (t1) evt-2: Budget spent — scope-2']);
      await notifier.checkReady?.();
      await notifier.close?.();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('keeps the folder, each tenant folder and each file readable by their owner only, a folder per tenant', { skip: !posix }, async () => {
    const root = scratch();
    try {
      const dir = join(root, 'notices');
      const notifier = createFileNotifierDriver({ dir });
      const kept = await notifier.notify({ tenantId: '../../escape', kind: 'escalation', ref: 'e-1', title: 't', summary: 's' });
      assert.equal(await notifier.acknowledge('../../escape', kept.id), true);
      await notifier.notify({ tenantId: 'tenant-b', kind: 'escalation', ref: 'e-2', title: 't', summary: 's' });

      const tenantDir = join(dir, fileNotifierTenantDir('../../escape'));
      assert.deepEqual([modeOf(dir), modeOf(join(dir, 'tenants')), modeOf(tenantDir)], [0o700, 0o700, 0o700]);
      const noticeFile = join(tenantDir, fileNotifierNoticeFile(kept.id));
      assert.deepEqual([modeOf(noticeFile), modeOf(noticeFile.replace(/\.json$/, '.ack.json'))], [0o600, 0o600]);
      // Every tenant id, one that tries to climb out included, is one hashed folder inside the inbox.
      assert.deepEqual(readdirSync(root), ['notices']);
      assert.deepEqual(readdirSync(join(dir, 'tenants')).sort(), [fileNotifierTenantDir('../../escape'), fileNotifierTenantDir('tenant-b')].map((d) => d.slice('tenants/'.length)).sort());
      assert.ok(readdirSync(join(dir, 'tenants')).every((name) => /^[0-9a-f]{64}$/.test(name)));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('refuses a folder other users can open, one that is not a folder, and a tenant folder opened up later', { skip: !posix }, async () => {
    const root = scratch();
    try {
      const open = join(root, 'open');
      mkdirSync(open, { mode: 0o755 });
      chmodSync(open, 0o755);
      assert.throws(() => createFileNotifierDriver({ dir: open }), (err: unknown) => (err as { code?: unknown }).code === 'NOTIFIER_DIR_INSECURE');
      // It never changes the mode of a folder it did not make.
      assert.equal(modeOf(open), 0o755);

      const file = join(root, 'file');
      writeFileSync(file, '');
      assert.throws(() => createFileNotifierDriver({ dir: file }), (err: unknown) => (err as { code?: unknown }).code === 'NOTIFIER_DIR_INVALID');

      const dir = join(root, 'notices');
      await createFileNotifierDriver({ dir }).notify({ tenantId: 't1', kind: 'escalation', ref: 'e', title: 't', summary: 's' });
      chmodSync(join(dir, fileNotifierTenantDir('t1')), 0o755);
      await assert.rejects(
        createFileNotifierDriver({ dir }).listNotices({ tenantId: 't1' }),
        (err: unknown) => (err as { code?: unknown }).code === 'NOTIFIER_DIR_INSECURE'
      );
      assert.throws(() => createFileNotifierDriver({ dir: '  ' }), (err: unknown) => (err as { code?: unknown }).code === 'NOTIFIER_CONFIG_INVALID');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("never reads a file as another tenant's notice, or under another notice's name", async () => {
    const root = scratch();
    try {
      const dir = join(root, 'notices');
      const notifier = createFileNotifierDriver({ dir });
      const a = await notifier.notify({ id: 'n-1', tenantId: 'tenant-a', kind: 'escalation', ref: 'a', title: 'A', summary: 'a' });
      await notifier.notify({ tenantId: 'tenant-b', kind: 'escalation', ref: 'b', title: 'B', summary: 'b' });
      const fileA = join(dir, fileNotifierTenantDir('tenant-a'), fileNotifierNoticeFile(a.id));
      copyFileSync(fileA, join(dir, fileNotifierTenantDir('tenant-b'), fileNotifierNoticeFile(a.id)));
      copyFileSync(fileA, join(dir, fileNotifierTenantDir('tenant-a'), fileNotifierNoticeFile('n-2')));
      assert.deepEqual((await notifier.listNotices({ tenantId: 'tenant-b' })).map((n) => n.title), ['B']);
      assert.equal(await notifier.acknowledge('tenant-b', a.id), false);
      assert.deepEqual((await notifier.listNotices({ tenantId: 'tenant-a' })).map((n) => n.id), ['n-1']);
      // The name is taken by a file that is not that notice: notifying under it says so instead of pretending.
      await assert.rejects(
        notifier.notify({ id: 'n-2', tenantId: 'tenant-a', kind: 'escalation', ref: 'x', title: 'X', summary: 'x' }),
        (err: unknown) => (err as { code?: unknown }).code === 'NOTIFIER_NOTICE_UNREADABLE'
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('never lists a notice a writer left half-written, and later removes what it left', async () => {
    const root = scratch();
    try {
      const dir = join(root, 'notices');
      const notifier = createFileNotifierDriver({ dir });
      await notifier.notify({ tenantId: 't1', kind: 'escalation', ref: 'e-1', title: 'Kept', summary: 's' });
      const tenantDir = join(dir, fileNotifierTenantDir('t1'));
      // What a writer leaves when it stops between writing and linking: a temporary file, cut short.
      const stopped = join(tenantDir, '.0123456789abcdef.tmp');
      writeFileSync(stopped, '{"id":"e-2","tenantId":"t1","kind":"esc');
      const old = new Date(Date.now() - 2 * 60 * 60 * 1_000);
      utimesSync(stopped, old, old);
      const writing = join(tenantDir, '.fedcba9876543210.tmp');
      writeFileSync(writing, '{"id":"e-3"');
      assert.deepEqual((await notifier.listNotices({ tenantId: 't1' })).map((n) => n.title), ['Kept']);

      // The next notice's sweep removes the old one; a fresh one may be a write in progress and stays.
      await createFileNotifierDriver({ dir }).notify({ tenantId: 't1', kind: 'escalation', ref: 'e-4', title: 'Next', summary: 's' });
      assert.deepEqual([existsSync(stopped), existsSync(writing)], [false, true]);
      assert.equal(readdirSync(tenantDir).filter((name) => name.endsWith('.json')).length, 2);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('drops notices past their age, and past the count the oldest acknowledged first', async () => {
    const root = scratch();
    try {
      const dir = join(root, 'notices');
      const clock = settableClock('2026-11-01T00:00:00.000Z');
      const notifier = createFileNotifierDriver({ dir, clock, maxAgeDays: 30, maxNoticesPerTenant: 3 });
      const notice = (id: string) => notifier.notify({ id, tenantId: 't1', kind: 'escalation', ref: id, title: id, summary: 's' });
      await notice('a');
      clock.advance(1_000);
      await notice('b');
      clock.advance(1_000);
      await notice('c');
      assert.equal(await notifier.acknowledge('t1', 'b'), true);
      clock.advance(1_000);
      await notice('d');
      const listed = async () => (await notifier.listNotices({ tenantId: 't1' })).map((n) => n.id);
      // Over the count: the acknowledged `b` goes before the older, still pending `a`.
      assert.deepEqual(await listed(), ['a', 'c', 'd']);
      const tenantDir = join(dir, fileNotifierTenantDir('t1'));
      assert.deepEqual(readdirSync(tenantDir).filter((name) => name.includes(fileNotifierNoticeFile('b').slice(0, 64))), []);
      clock.advance(1_000);
      await notice('e');
      assert.deepEqual(await listed(), ['c', 'd', 'e']);

      // Past the age, acknowledged or not: a listing no longer shows them, and their files go.
      clock.advance(20 * DAY_MS);
      await notice('f');
      clock.advance(11 * DAY_MS);
      assert.deepEqual(await listed(), ['f']);
      assert.equal(readdirSync(tenantDir).filter((name) => name.endsWith('.json')).length, 1);
      assert.equal(await notifier.acknowledge('t1', 'c'), false);
      // A notice past its age is dropped on the next notice's sweep too, with no listing.
      clock.advance(31 * DAY_MS);
      await notice('g');
      assert.deepEqual(readdirSync(tenantDir).filter((name) => name.endsWith('.json')), [fileNotifierNoticeFile('g')]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('keeps each notice once and acknowledges it once when several processes share the folder', async () => {
    const root = scratch();
    try {
      const dir = join(root, 'notices');
      const moduleUrl = pathToFileURL(resolve(import.meta.dirname, '../src/index.js')).href;
      // Each process notifies under the same ids, then acknowledges them, all at once.
      const script = `
        const { createFileNotifierDriver } = await import(${JSON.stringify(moduleUrl)});
        const notifier = createFileNotifierDriver({ dir: process.argv[1] });
        const ids = Array.from({ length: 20 }, (_, i) => 'n-' + i);
        const kept = await Promise.all(ids.map((id) => notifier.notify({ id, tenantId: 't1', kind: 'escalation', ref: id, title: process.pid + ':' + id, summary: 's' })));
        const acked = await Promise.all(ids.map((id) => notifier.acknowledge('t1', id)));
        process.stdout.write(JSON.stringify({ titles: kept.map((n) => n.title), acked: acked.filter(Boolean).length }));
      `;
      const run = promisify(execFile);
      const results = await Promise.all(
        Array.from({ length: 4 }, () => run(process.execPath, ['--input-type=module', '-e', script, dir]))
      );
      const outputs = results.map((r) => JSON.parse(r.stdout) as { titles: string[]; acked: number });
      assert.equal(outputs.reduce((sum, o) => sum + o.acked, 0), 20);
      // Every process got back the one notice kept under each id, whichever process wrote it.
      for (let i = 0; i < 20; i++) {
        assert.equal(new Set(outputs.map((o) => o.titles[i])).size, 1);
      }
      const listed = await createFileNotifierDriver({ dir }).listNotices({ tenantId: 't1' });
      assert.equal(listed.length, 20);
      assert.ok(listed.every((n) => n.acknowledged));
      const names = readdirSync(join(dir, fileNotifierTenantDir('t1')));
      assert.equal(names.length, 40);
      assert.ok(names.every((name) => /^[0-9a-f]{64}(\.ack)?\.json$/.test(name)));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
