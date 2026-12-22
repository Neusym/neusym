import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { createFileNotifierDriver } from '@neusym/driver-notifier-file';
import { createOperatorServer, openServerWorkspace } from '../src/index.js';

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

async function reqJson(baseUrl: string, method: 'GET' | 'POST', path: string, token: string) {
  const res = await fetch(`${baseUrl}${path}`, { method, headers: { authorization: `Bearer ${token}` } });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

const TOKENS = {
  'tok-op': { tenantId: 't1', actorId: 'op-1', roles: ['operator' as const] },
  'tok-approver': { tenantId: 't1', actorId: 'alice', roles: ['approver' as const] },
  'tok-client': { tenantId: 't1', actorId: 'user-1', roles: ['client' as const] },
  'tok-op-t2': { tenantId: 't2', actorId: 'op-2', roles: ['operator' as const] },
};

/** A workspace folder with `workspace.json` as given; the caller removes it. */
function workspaceWith(config: Record<string, unknown>): string {
  const dir = mkdtempSync(join(tmpdir(), 'neusym-notices-'));
  writeFileSync(join(dir, 'workspace.json'), JSON.stringify(config, null, 2));
  return dir;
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

  it("lists and acknowledges a kept notice for the tenant's operator, notices another process wrote included", async () => {
    const dir = workspaceWith({
      level: 'commit',
      profile: 'test',
      kits: KITS,
      grants: { systemStore: ['tenancy'] },
      bindingOverrides: { notifier: { driver: '@neusym/driver-notifier-file', config: { dir: 'notices' } } },
    });
    const lines: string[] = [];
    const ws = await openServerWorkspace(dir, { fallbackRoot: repoRoot, onNoticeLine: (line) => lines.push(line) });
    const handle = createOperatorServer({ kernel: ws.kernel, tokens: TOKENS });
    const { url } = await handle.listen();
    try {
      const notifier = ws.kernel.requirePort<NoticeDriver>('notifier@1');
      const alert = await notifier.notify({ tenantId: 't1', kind: 'alert', ref: 'evt-1', title: 'Budget spent', summary: 'scope-1', urgency: 'urgent' });
      await notifier.notify({ tenantId: 't2', kind: 'alert', ref: 'evt-2', title: 'Other tenant', summary: 's' });
      // `neusym work` in another process, on the same folder (relative paths resolve against the workspace).
      const other = createFileNotifierDriver({ dir: join(dir, 'notices') });
      const asked = await other.notify({ id: 'apr-1:requested', tenantId: 't1', kind: 'approval_requested', ref: 'apr-1', title: 'Approve', summary: 'a release' });
      assert.equal(lines.length, 2, 'the notices this process took also reach its log');

      const listed = await reqJson(url, 'GET', '/notices', 'tok-op');
      assert.equal(listed.status, 200);
      assert.deepEqual((listed.body.notices as { id: string }[]).map((n) => n.id).sort(), [alert.id, asked.id].sort());
      assert.deepEqual(
        ((await reqJson(url, 'GET', '/notices?kind=alert', 'tok-op')).body.notices as { id: string }[]).map((n) => n.id),
        [alert.id]
      );
      assert.equal((await reqJson(url, 'GET', '/notices', 'tok-approver')).status, 403);
      assert.equal((await reqJson(url, 'GET', '/notices', 'tok-client')).status, 403);
      for (const query of ['status=open', 'kind=page']) {
        const bad = await reqJson(url, 'GET', `/notices?${query}`, 'tok-op');
        assert.deepEqual([bad.status, bad.body.error], [400, 'INVALID_NOTICE_FILTER']);
      }

      // Another tenant's operator neither sees nor acknowledges it.
      assert.deepEqual(
        ((await reqJson(url, 'GET', '/notices', 'tok-op-t2')).body.notices as { title: string }[]).map((n) => n.title),
        ['Other tenant']
      );
      const foreign = await reqJson(url, 'POST', `/notices/${encodeURIComponent(asked.id)}/ack`, 'tok-op-t2');
      assert.deepEqual([foreign.status, foreign.body.error], [404, 'NOTICE_NOT_FOUND']);
      assert.equal((await reqJson(url, 'POST', `/notices/${encodeURIComponent(asked.id)}/ack`, 'tok-approver')).status, 403);

      const acked = await reqJson(url, 'POST', `/notices/${encodeURIComponent(asked.id)}/ack`, 'tok-op');
      assert.equal(acked.status, 200);
      assert.equal((acked.body.notice as { acknowledged: boolean }).acknowledged, true);
      const again = await reqJson(url, 'POST', `/notices/${encodeURIComponent(asked.id)}/ack`, 'tok-op');
      assert.deepEqual([again.status, again.body.error], [409, 'NOTICE_ALREADY_ACKNOWLEDGED']);
      const missing = await reqJson(url, 'POST', '/notices/nope/ack', 'tok-op');
      assert.deepEqual([missing.status, missing.body.error], [404, 'NOTICE_NOT_FOUND']);
      assert.deepEqual(
        ((await reqJson(url, 'GET', '/notices?status=pending', 'tok-op')).body.notices as { id: string }[]).map((n) => n.id),
        [alert.id]
      );
      // The other process sees the acknowledgement made through the server.
      assert.equal((await other.listNotices({ tenantId: 't1', acknowledged: true }))[0]?.id, asked.id);
    } finally {
      await handle.close();
      await ws.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('says plainly when the bound notifier keeps notices only in memory (501), and when none is loaded (503)', async () => {
    const inMemory = workspaceWith({ level: 'commit', profile: 'test', kits: KITS, grants: { systemStore: ['tenancy'] } });
    // No kit of this set sends notices, so no notifier is loaded.
    const without = workspaceWith({
      level: 'draft',
      profile: 'test',
      kits: KITS.filter((kit) => !/kit-(approvals|audit-ledger|operation-journal|action-gate)@/.test(kit)),
      grants: { systemStore: ['tenancy'] },
    });
    const wsMemory = await openServerWorkspace(inMemory, { fallbackRoot: repoRoot });
    const wsWithout = await openServerWorkspace(without, { fallbackRoot: repoRoot });
    const memory = createOperatorServer({ kernel: wsMemory.kernel, tokens: TOKENS });
    const none = createOperatorServer({ kernel: wsWithout.kernel, tokens: TOKENS });
    try {
      const memoryUrl = (await memory.listen()).url;
      await wsMemory.kernel.requirePort<NoticeDriver>('notifier@1').notify({ tenantId: 't1', kind: 'alert', ref: 'r', title: 't', summary: 's' });
      for (const [method, path] of [['GET', '/notices'], ['POST', '/notices/ntc_1/ack']] as const) {
        const refused = await reqJson(memoryUrl, method, path, 'tok-op');
        assert.deepEqual([refused.status, refused.body.error], [501, 'NOTICES_NOT_KEPT']);
        assert.match(String(refused.body.message), /notifier-cli, keeps notices only in the memory of the process/);
      }
      const unloaded = await reqJson((await none.listen()).url, 'GET', '/notices', 'tok-op');
      assert.deepEqual([unloaded.status, unloaded.body.error], [503, 'PORT_UNAVAILABLE']);
    } finally {
      await memory.close();
      await none.close();
      await wsMemory.close();
      await wsWithout.close();
      rmSync(inMemory, { recursive: true, force: true });
      rmSync(without, { recursive: true, force: true });
    }
  });
});
