import assert from 'node:assert/strict';
import type { EngineInstance, PortContract } from '@nsym/sdk';
import contractJson from '../contract.json' with { type: 'json' };

export const NOTIFIER_PORT = 'notifier@1' as const;

export const NOTIFIER_CONTRACT: PortContract = {
  port: NOTIFIER_PORT,
  kind: 'engine',
  capabilities: contractJson.capabilities,
  members: contractJson.members,
  readMembers: contractJson.readMembers,
  description: contractJson.description,
};

export type NoticeKind =
  | 'approval_requested'
  | 'approval_stale'
  | 'escalation'
  | 'reconciliation_needed';

export interface NoticeInput {
  id?: string;
  tenantId: string;
  kind: NoticeKind;
  ref: string;
  title: string;
  summary: string;
  taskId?: string;
  goalId?: string;
  metadata?: Readonly<Record<string, unknown>>;
}

export interface NoticeRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly kind: NoticeKind;
  readonly ref: string;
  readonly title: string;
  readonly summary: string;
  readonly taskId?: string;
  readonly goalId?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly acknowledged: boolean;
  readonly createdAt: string;
  readonly acknowledgedAt?: string;
}

export interface ListNoticesFilter {
  tenantId?: string;
  acknowledged?: boolean;
  kind?: NoticeKind;
}

export interface NotifierEngine extends EngineInstance {
  notify(input: NoticeInput): Promise<NoticeRecord>;
  listNotices(filter?: ListNoticesFilter): Promise<readonly NoticeRecord[]>;
  acknowledge(noticeId: string): Promise<boolean>;
}

export interface NotifierContractFixture {
  notifier: NotifierEngine;
  cleanup?: () => Promise<void> | void;
}

export interface NotifierContractCase {
  name: string;
  run(): Promise<void>;
}

export function buildNotifierContractCases(
  createFixture: () => Promise<NotifierContractFixture> | NotifierContractFixture
): readonly NotifierContractCase[] {
  return [
    {
      name: 'delivers notices, filters by tenant/kind/acknowledged, and acknowledges once',
      run: async () => {
        const fixture = await createFixture();
        try {
          const n1 = await fixture.notifier.notify({
            tenantId: 'tenant-a',
            kind: 'approval_requested',
            ref: 'apr-1',
            title: 'Approve payment',
            summary: 'Send $100 to vendor-1',
            taskId: 'task-1',
          });
          assert.equal(n1.acknowledged, false);
          assert.equal(n1.tenantId, 'tenant-a');
          assert.equal(n1.ref, 'apr-1');

          const n2 = await fixture.notifier.notify({
            tenantId: 'tenant-b',
            kind: 'escalation',
            ref: 'esc-1',
            title: 'Other tenant notice',
            summary: 'Check status',
          });

          const tenantA = await fixture.notifier.listNotices({ tenantId: 'tenant-a' });
          assert.deepEqual(
            tenantA.map((n) => n.id),
            [n1.id]
          );

          assert.equal(await fixture.notifier.acknowledge(n1.id), true);
          assert.equal(await fixture.notifier.acknowledge(n1.id), false);
          assert.equal(await fixture.notifier.acknowledge('non-existent'), false);

          const unackedA = await fixture.notifier.listNotices({ tenantId: 'tenant-a', acknowledged: false });
          assert.equal(unackedA.length, 0);
          const ackedA = await fixture.notifier.listNotices({ tenantId: 'tenant-a', acknowledged: true });
          assert.equal(ackedA.length, 1);
          assert.ok(ackedA[0]?.acknowledgedAt);

          // Tenant B untouched
          const unackedB = await fixture.notifier.listNotices({ tenantId: 'tenant-b', acknowledged: false });
          assert.deepEqual(
            unackedB.map((n) => n.id),
            [n2.id]
          );
        } finally {
          await fixture.cleanup?.();
        }
      },
    },
  ];
}
