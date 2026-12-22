import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { ADMISSION_PORT, type AdmissionPort } from '@neusym/contract-admission';
import { openWorkspace, runCli } from '../src/index.js';

const repoRoot = resolve(import.meta.dirname, '../../../..');

const KITS = [
  '@neusym/kit-tenancy@0.1.0',
  '@neusym/kit-secrets@0.1.0',
  '@neusym/kit-injection-guard@0.1.0',
  '@neusym/kit-tasks@0.1.0',
  '@neusym/kit-goals@0.1.0',
  '@neusym/kit-budget@0.1.0',
  '@neusym/kit-scheduler@0.1.0',
  '@neusym/kit-tool-gateway@0.1.0',
  '@neusym/kit-artifacts@0.1.0',
  '@neusym/kit-validators@0.1.0',
  '@neusym/kit-completion-gate@0.1.0',
  '@neusym/kit-planner@0.1.0',
  '@neusym/kit-admission@0.1.0',
];

describe('@neusym/cli admission', () => {
  it('lists the queue, and releases and cancels work for the actor named', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'neusym-cli-admission-'));
    writeFileSync(
      join(dir, 'workspace.json'),
      JSON.stringify({
        level: 'draft',
        profile: 'local',
        kits: KITS,
        grants: { systemStore: ['tenancy'], contextIssuer: ['scheduler', 'admission'] },
        kitConfigs: {
          tasks: { allowedCreateRoles: ['*'] },
          admission: { maxActive: 1, groups: { app: {} }, sources: { person: {}, outside: { hold: true } } },
        },
      })
    );
    const cli = (argv: string[]) => runCli(argv, repoRoot, { env: {} });
    try {
      const session = await openWorkspace(dir, { fallbackRoot: repoRoot, env: {} });
      let heldId: string;
      try {
        const admission = session.kernel.requirePort<AdmissionPort>(ADMISSION_PORT);
        const ctx = session.newContext({ actorId: 'pipeline' });
        const held = await admission.submit(ctx, { key: 'from-outside', group: 'app', source: 'outside', title: 'Untrusted words', start: { kind: 'task', task: { prompt: 'look' } } });
        heldId = held.id;
        assert.deepEqual([held.status, held.held], ['waiting', true]);
      } finally {
        await session.close();
      }

      const listed = (await cli(['admission', 'list', dir])).stdout;
      assert.match(listed, /1 record\(s\): 0 started · 1 waiting/);
      assert.match(listed, new RegExp(`${heldId}  waiting \\(held\\)  app/from-outside  source=outside`));
      assert.doesNotMatch(listed, /Untrusted words/, 'a record\'s own text is shown with --json only');
      assert.match(listed, /release: neusym admission release/);

      await assert.rejects(cli(['admission', 'release', dir, heldId]), /--as/);
      const released = JSON.parse((await cli(['admission', 'release', dir, heldId, '--as', 'ops-1', '--json'])).stdout) as { status: string; releasedBy: string };
      assert.deepEqual([released.status, released.releasedBy], ['started', 'ops-1']);
      await assert.rejects(cli(['admission', 'release', dir, heldId, '--as', 'ops-1']), /not waiting for a release/);

      const cancelled = (await cli(['admission', 'cancel', dir, heldId, '--as', 'ops-1'])).stdout;
      assert.match(cancelled, /cancelled\/cancelled/);
      const json = JSON.parse((await cli(['admission', 'list', dir, '--status', 'cancelled', '--json'])).stdout) as { title?: string; cancelledBy?: string }[];
      assert.deepEqual([json[0]?.title, json[0]?.cancelledBy], ['Untrusted words', 'ops-1']);
      await assert.rejects(cli(['admission', 'list', dir, '--status', 'open']), /--status must be one of/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
