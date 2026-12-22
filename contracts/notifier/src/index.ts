import assert from 'node:assert/strict';
import { StoreError, type DriverInstance, type KitDriverPort, type PortContract, type TenantBinding } from '@neusym/sdk';
import contractJson from '../contract.json' with { type: 'json' };

export const NOTIFIER_PORT = 'notifier@1' as const;

export const NOTIFIER_CONTRACT: PortContract = {
  port: NOTIFIER_PORT,
  kind: 'driver',
  capabilities: contractJson.capabilities,
  members: contractJson.members,
  readMembers: contractJson.readMembers,
  tenantBinding: contractJson.tenantBinding as Readonly<Record<string, TenantBinding>>,
  description: contractJson.description,
};

export type NoticeKind =
  | 'approval_requested'
  | 'approval_stale'
  /** A request nobody decided in time; the task waiting on it was woken and told so. */
  | 'approval_expired'
  | 'escalation'
  | 'reconciliation_needed'
  | 'audit_witness'
  /** A stop or refusal an operator should know about (a spent budget, a failed plan step, a blocked write), forwarded by rule. */
  | 'alert'
  /** A question with closed options awaits an answer (`choices@1`); the notice carries ids only. */
  | 'choice_requested'
  /** A request a workspace's decision rule approved without a person (`approvals` `decisionRules`). */
  | 'approval_decided';

/** Every kind once: a kind added to `NoticeKind` and not here does not compile. */
const NOTICE_KIND_SET: Readonly<Record<NoticeKind, true>> = {
  approval_requested: true,
  approval_stale: true,
  approval_expired: true,
  escalation: true,
  reconciliation_needed: true,
  audit_witness: true,
  alert: true,
  choice_requested: true,
  approval_decided: true,
};
export const NOTICE_KINDS: readonly NoticeKind[] = Object.freeze(Object.keys(NOTICE_KIND_SET) as NoticeKind[]);

export function isNoticeKind(value: unknown): value is NoticeKind {
  return typeof value === 'string' && Object.hasOwn(NOTICE_KIND_SET, value);
}

/**
 * The capability a notifier advertises (in its `driver.json`) when its inbox outlives the process
 * that took the notice: a notice can still be listed and acknowledged after a restart, and from
 * another process on the same inbox. Hosts list and acknowledge notices for an operator
 * (`neusym notices`, `GET /notices`) only through a notifier that has it; an inbox in one process's
 * memory has not.
 */
export const NOTICES_DURABLE_CAPABILITY = 'durable';

/**
 * How soon a person should look: `urgent` pages someone, `normal` waits for the next look at the
 * queue, `low` is for the record. A notice without one is `normal`.
 */
export type NoticeUrgency = 'low' | 'normal' | 'urgent';
export const NOTICE_URGENCIES: readonly NoticeUrgency[] = Object.freeze(['low', 'normal', 'urgent'] as const);

export interface NoticeInput {
  id?: string;
  tenantId: string;
  kind: NoticeKind;
  ref: string;
  title: string;
  summary: string;
  taskId?: string;
  goalId?: string;
  urgency?: NoticeUrgency;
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
  readonly urgency?: NoticeUrgency;
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly acknowledged: boolean;
  readonly createdAt: string;
  readonly acknowledgedAt?: string;
}

export interface ListNoticesFilter {
  /** The one tenant whose notices are listed: a listing never spans tenants (review #2). */
  tenantId: string;
  acknowledged?: boolean;
  kind?: NoticeKind;
}

/**
 * Notices are tenant-scoped (review #2): every call names its tenant, a notice id is unique only
 * within its tenant, and no call reads or changes another tenant's notice.
 */
export interface NotifierDriver extends DriverInstance {
  /**
   * Stores and delivers a notice. An `id` the tenant already has names that notice: the call
   * returns it as stored and changes or delivers nothing, so a retry never reopens an acknowledged
   * notice or sends it twice.
   */
  notify(input: NoticeInput): Promise<NoticeRecord>;
  /** Lists one tenant's notices; rejects with `TENANT_REQUIRED` when the filter names no tenant. */
  listNotices(filter: ListNoticesFilter): Promise<readonly NoticeRecord[]>;
  /** Acknowledges `tenantId`'s notice `noticeId`; false when that tenant has no such unacknowledged notice. */
  acknowledge(tenantId: string, noticeId: string): Promise<boolean>;
}

/**
 * `notifier@1` as kits get it (review #2): every member takes the caller's context first, and the
 * kernel refuses a call naming another tenant (`notify`'s and `listNotices`' `tenantId`, or
 * `acknowledge`'s tenant id) with `CONTEXT_TENANT_MISMATCH`. The host keeps the raw `NotifierDriver`.
 */
export type NotifierKitPort = KitDriverPort<Omit<NotifierDriver, keyof DriverInstance>>;

/**
 * A notice as one log line, `[kind/urgency] (tenant) ref: title — summary`: what a notifier writes
 * through the host's `writeLine` (the server's log, the command line's stderr) for each new notice.
 */
export function formatNoticeLine(notice: NoticeRecord): string {
  return `[${notice.kind}${notice.urgency !== undefined ? `/${notice.urgency}` : ''}] (${notice.tenantId}) ${notice.ref}: ${notice.title} — ${notice.summary}`;
}

/** Drivers refuse a call that names no tenant, so a notice is never stored or read unscoped. */
export function assertNoticeTenantId(tenantId: unknown, member: string): asserts tenantId is string {
  if (typeof tenantId !== 'string' || tenantId.trim().length === 0) {
    throw new StoreError('TENANT_REQUIRED', `notifier@1 ${member}() requires a non-empty tenantId.`, { member });
  }
}

export interface NotifierContractFixture {
  notifier: NotifierDriver;
  cleanup?: () => Promise<void> | void;
}

export interface NotifierContractCase {
  name: string;
  run(): Promise<void>;
}

/**
 * A notifier that says its inbox outlives the process (`NOTICES_DURABLE_CAPABILITY`), on one inbox:
 * `open()` gives a new instance on the same inbox each call, as a restarted process (or a second
 * one) would, and `cleanup` removes the inbox.
 */
export interface DurableNotifierContractFixture {
  open(): Promise<NotifierDriver> | NotifierDriver;
  cleanup?: () => Promise<void> | void;
}

/** The cases a notifier that advertises `NOTICES_DURABLE_CAPABILITY` passes besides `buildNotifierContractCases`. */
export function buildDurableNotifierContractCases(
  createFixture: () => Promise<DurableNotifierContractFixture> | DurableNotifierContractFixture
): readonly NotifierContractCase[] {
  return [
    {
      name: 'durable: notices and acknowledgements outlive the instance that took them',
      run: async () => {
        const fixture = await createFixture();
        try {
          const first = await fixture.open();
          const kept = await first.notify({
            id: 'apr-1:requested',
            tenantId: 'tenant-a',
            kind: 'approval_requested',
            ref: 'apr-1',
            title: 'Approve payment',
            summary: 'Send $100 to vendor-1',
            urgency: 'urgent',
            metadata: { amount: 100 },
          });
          const acked = await first.notify({ tenantId: 'tenant-a', kind: 'alert', ref: 'evt-1', title: 'Budget spent', summary: 's' });
          assert.equal(await first.acknowledge('tenant-a', acked.id), true);
          await first.close?.();

          const second = await fixture.open();
          try {
            assert.deepEqual(await second.listNotices({ tenantId: 'tenant-a', acknowledged: false }), [kept]);
            const done = await second.listNotices({ tenantId: 'tenant-a', acknowledged: true });
            assert.deepEqual(
              done.map((n) => n.id),
              [acked.id]
            );
            assert.ok(done[0]?.acknowledgedAt);
            // What the first instance acknowledged stays acknowledged; a retry under a kept id changes nothing.
            assert.equal(await second.acknowledge('tenant-a', acked.id), false);
            const again = await second.notify({ id: kept.id, tenantId: 'tenant-a', kind: 'escalation', ref: 'x', title: 'Other', summary: 'o' });
            assert.deepEqual(again, kept);
            assert.deepEqual(await second.listNotices({ tenantId: 'tenant-b' }), []);
          } finally {
            await second.close?.();
          }
        } finally {
          await fixture.cleanup?.();
        }
      },
    },
    {
      name: 'durable: two instances on one inbox keep one notice per id and acknowledge it once',
      run: async () => {
        const fixture = await createFixture();
        try {
          const a = await fixture.open();
          const b = await fixture.open();
          try {
            const input: NoticeInput = { id: 'esc-9', tenantId: 'tenant-a', kind: 'escalation', ref: 'esc-9', title: 'Look', summary: 's' };
            const [fromA, fromB] = await Promise.all([a.notify(input), b.notify({ ...input, title: 'Other title' })]);
            assert.equal(fromA.title, fromB.title);
            assert.equal((await b.listNotices({ tenantId: 'tenant-a' })).length, 1);
            const acks = await Promise.all([a.acknowledge('tenant-a', 'esc-9'), b.acknowledge('tenant-a', 'esc-9')]);
            assert.deepEqual(acks.filter(Boolean), [true]);
            assert.equal((await a.listNotices({ tenantId: 'tenant-a', acknowledged: true })).length, 1);
          } finally {
            await a.close?.();
            await b.close?.();
          }
        } finally {
          await fixture.cleanup?.();
        }
      },
    },
  ];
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

          assert.equal(await fixture.notifier.acknowledge('tenant-a', n1.id), true);
          assert.equal(await fixture.notifier.acknowledge('tenant-a', n1.id), false);
          assert.equal(await fixture.notifier.acknowledge('tenant-a', 'non-existent'), false);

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
    {
      name: "review #2: tenant B cannot acknowledge or list tenant A's notice",
      run: async () => {
        const fixture = await createFixture();
        try {
          const noticeA = await fixture.notifier.notify({
            tenantId: 'tenant-a',
            kind: 'approval_requested',
            ref: 'apr-a',
            title: 'Tenant A approval',
            summary: 'Only tenant A may see this',
          });
          const noticeB = await fixture.notifier.notify({
            tenantId: 'tenant-b',
            kind: 'approval_requested',
            ref: 'apr-b',
            title: 'Tenant B approval',
            summary: 'Tenant B notice',
          });

          // Tenant B's listings never include tenant A's notice, whatever else the filter says.
          assert.deepEqual(
            (await fixture.notifier.listNotices({ tenantId: 'tenant-b' })).map((n) => n.id),
            [noticeB.id]
          );
          assert.deepEqual(
            (await fixture.notifier.listNotices({ tenantId: 'tenant-b', acknowledged: false, kind: 'approval_requested' })).map(
              (n) => n.id
            ),
            [noticeB.id]
          );

          // Tenant B cannot acknowledge tenant A's notice by its id; it stays pending for tenant A.
          assert.equal(await fixture.notifier.acknowledge('tenant-b', noticeA.id), false);
          assert.deepEqual(
            (await fixture.notifier.listNotices({ tenantId: 'tenant-a', acknowledged: false })).map((n) => n.id),
            [noticeA.id]
          );
          assert.equal(await fixture.notifier.acknowledge('tenant-a', noticeA.id), true);

          // A notice id is unique only within its tenant: the same id in two tenants names two notices.
          await fixture.notifier.notify({ id: 'shared', tenantId: 'tenant-a', kind: 'escalation', ref: 'x', title: 'A', summary: 'a' });
          await fixture.notifier.notify({ id: 'shared', tenantId: 'tenant-b', kind: 'escalation', ref: 'y', title: 'B', summary: 'b' });
          assert.equal(await fixture.notifier.acknowledge('tenant-b', 'shared'), true);
          const sharedA = (await fixture.notifier.listNotices({ tenantId: 'tenant-a', kind: 'escalation' })).find(
            (n) => n.id === 'shared'
          );
          assert.equal(sharedA?.title, 'A');
          assert.equal(sharedA?.acknowledged, false);

          // A call that names no tenant is refused rather than reaching every tenant.
          const tenantRequired = (err: unknown) => (err as { code?: unknown }).code === 'TENANT_REQUIRED';
          await assert.rejects(async () => fixture.notifier.listNotices({} as ListNoticesFilter), tenantRequired);
          await assert.rejects(async () => fixture.notifier.listNotices(undefined as unknown as ListNoticesFilter), tenantRequired);
          await assert.rejects(async () => fixture.notifier.acknowledge('', noticeA.id), tenantRequired);
          await assert.rejects(
            async () =>
              fixture.notifier.notify({ tenantId: '', kind: 'escalation', ref: 'z', title: 'none', summary: 'none' }),
            tenantRequired
          );
        } finally {
          await fixture.cleanup?.();
        }
      },
    },
    {
      name: 'a notice id names one notice in its tenant: notifying under it again changes nothing',
      run: async () => {
        const fixture = await createFixture();
        try {
          const first = await fixture.notifier.notify({
            id: 'apr-7:requested',
            tenantId: 'tenant-a',
            kind: 'approval_requested',
            ref: 'apr-7',
            title: 'Approve payment',
            summary: 'Send $100 to vendor-7',
          });
          assert.equal(first.id, 'apr-7:requested');
          assert.equal(await fixture.notifier.acknowledge('tenant-a', first.id), true);

          // A retry, or another notice reusing the id, neither replaces the notice nor reopens it.
          const again = await fixture.notifier.notify({
            id: 'apr-7:requested',
            tenantId: 'tenant-a',
            kind: 'escalation',
            ref: 'esc-7',
            title: 'Replacement',
            summary: 'Must not land',
          });
          assert.equal(again.title, 'Approve payment');
          assert.equal(again.acknowledged, true);
          const stored = (await fixture.notifier.listNotices({ tenantId: 'tenant-a' })).filter((n) => n.id === first.id);
          assert.equal(stored.length, 1);
          assert.equal(stored[0]?.kind, 'approval_requested');
          assert.equal(stored[0]?.title, 'Approve payment');
          assert.equal(stored[0]?.acknowledged, true);
          assert.deepEqual(await fixture.notifier.listNotices({ tenantId: 'tenant-a', acknowledged: false }), []);
        } finally {
          await fixture.cleanup?.();
        }
      },
    },
    {
      name: "keeps an alert's urgency, and stores none for a notice that gives none",
      run: async () => {
        const fixture = await createFixture();
        try {
          const urgent = await fixture.notifier.notify({
            tenantId: 'tenant-a',
            kind: 'alert',
            ref: 'evt-1',
            title: 'Budget spent',
            summary: 'scopeId=scope-1',
            urgency: 'urgent',
          });
          assert.equal(urgent.urgency, 'urgent');
          const plain = await fixture.notifier.notify({ tenantId: 'tenant-a', kind: 'escalation', ref: 'esc-1', title: 't', summary: 's' });
          assert.equal(plain.urgency, undefined);
          const alerts = await fixture.notifier.listNotices({ tenantId: 'tenant-a', kind: 'alert' });
          assert.deepEqual(alerts.map((n) => [n.id, n.urgency]), [[urgent.id, 'urgent']]);
        } finally {
          await fixture.cleanup?.();
        }
      },
    },
  ];
}
