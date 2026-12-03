import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { INTAKE_PORT, type IntakePort } from '@neusym/contract-intake';
import { createOperatorServer, openServerWorkspace, signWebhookPayload } from '../src/index.js';

const repoRoot = resolve(import.meta.dirname, '../../../..');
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

describe('@neusym/server webhook deliveries across replicas', () => {
  it('a delivery admitted by one server is refused by another on the same store, and after a restart', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'neusym-replicas-'));
    writeFileSync(
      join(dir, 'workspace.json'),
      JSON.stringify({ level: 'commit', profile: 'test', kits: KITS, grants: { systemStore: ['tenancy'] } }, null, 2)
    );
    const ws = await openServerWorkspace(dir, { fallbackRoot: repoRoot });
    await ws.kernel.requirePort<IntakePort>(INTAKE_PORT).registerTrustedProducer(ws.kernel.createContext({ tenantId: 't1' }), 'crm', 'prod-crm');
    const webhooks = { crm: { secret: 'whsec-crm', tenantId: 't1', producerToken: 'prod-crm' } };
    // Each server's in-memory replay record knows only what it admitted itself; the intake record
    // of (source, event id), kept in the store, refuses the repeat everywhere.
    const servers = [
      createOperatorServer({ kernel: ws.kernel, webhooks, rateLimit: false }),
      createOperatorServer({ kernel: ws.kernel, webhooks, rateLimit: false }),
    ];
    try {
      const [a, b] = await Promise.all(servers.map((s) => s.listen(0, '127.0.0.1')));
      const deliver = async (url: string, eventId: string) => {
        const ts = Date.now();
        const body = JSON.stringify({ lead: 1 });
        const res = await fetch(`${url}/webhooks/crm`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-neusym-timestamp': String(ts),
            'x-neusym-event-id': eventId,
            'x-neusym-signature': signWebhookPayload('whsec-crm', ts, body, { source: 'crm', eventId }),
          },
          body,
        });
        return { status: res.status, error: ((await res.json()) as { error?: string }).error };
      };
      assert.equal((await deliver(a!.url, 'evt-1')).status, 202);
      assert.deepEqual(await deliver(b!.url, 'evt-1'), { status: 409, error: 'WEBHOOK_REPLAY' }, 'the other replica refuses it');

      await servers[0]!.close();
      servers[0] = createOperatorServer({ kernel: ws.kernel, webhooks, rateLimit: false });
      const restarted = await servers[0].listen(0, '127.0.0.1');
      assert.deepEqual(await deliver(restarted.url, 'evt-1'), { status: 409, error: 'WEBHOOK_REPLAY' }, 'a restart forgets nothing');
      assert.equal((await deliver(restarted.url, 'evt-2')).status, 202);
    } finally {
      await Promise.all(servers.map((s) => s.close()));
      await ws.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
