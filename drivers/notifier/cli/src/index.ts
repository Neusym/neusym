import {
  assertNoticeTenantId,
  NOTIFIER_CONTRACT,
  type ListNoticesFilter,
  type NoticeInput,
  type NoticeRecord,
  type NotifierDriver,
} from '@neusym/contract-notifier';
import type { Clock, DriverDefinition, DriverManifest, IdGenerator } from '@neusym/sdk';
import driverJson from '../driver.json' with { type: 'json' };

export const CLI_NOTIFIER_MANIFEST: DriverManifest = driverJson as DriverManifest;

export interface CliNotifierOptions {
  clock?: Clock;
  ids?: IdGenerator;
  /** Optional sink for formatted inbox lines (defaults to silent in-memory inbox unless provided). */
  writeLine?: (line: string) => void;
}

export function createCliNotifierDriver(options: CliNotifierOptions = {}): NotifierDriver {
  let seq = 0;
  const nowIso = (): string => (options.clock ? options.clock.nowIso() : new Date().toISOString());
  const nextId = (): string => (options.ids ? options.ids.next('ntc') : `ntc_${++seq}`);
  // Notices are kept per tenant (review #2): a notice id is unique only within its tenant, and
  // listing or acknowledging never looks outside the tenant the call names.
  const inbox = new Map<string, Map<string, NoticeRecord>>();
  const inboxOf = (tenantId: string): Map<string, NoticeRecord> => {
    let notices = inbox.get(tenantId);
    if (!notices) {
      notices = new Map();
      inbox.set(tenantId, notices);
    }
    return notices;
  };

  return {
    async notify(input: NoticeInput): Promise<NoticeRecord> {
      assertNoticeTenantId(input?.tenantId, 'notify');
      const id = input.id?.trim() || nextId();
      // An id the tenant already has names that notice: a retry changes nothing.
      const existing = inboxOf(input.tenantId).get(id);
      if (existing) return existing;
      const record: NoticeRecord = {
        id,
        tenantId: input.tenantId,
        kind: input.kind,
        ref: input.ref,
        title: input.title,
        summary: input.summary,
        ...(input.taskId !== undefined ? { taskId: input.taskId } : {}),
        ...(input.goalId !== undefined ? { goalId: input.goalId } : {}),
        ...(input.urgency !== undefined ? { urgency: input.urgency } : {}),
        ...(input.metadata !== undefined ? { metadata: { ...input.metadata } } : {}),
        acknowledged: false,
        createdAt: nowIso(),
      };
      inboxOf(input.tenantId).set(id, record);
      options.writeLine?.(`[${record.kind}${record.urgency !== undefined ? `/${record.urgency}` : ''}] (${record.tenantId}) ${record.ref}: ${record.title} — ${record.summary}`);
      return record;
    },

    async listNotices(filter: ListNoticesFilter): Promise<readonly NoticeRecord[]> {
      assertNoticeTenantId(filter?.tenantId, 'listNotices');
      return [...(inbox.get(filter.tenantId)?.values() ?? [])].filter((n) => {
        if (filter.acknowledged !== undefined && n.acknowledged !== filter.acknowledged) return false;
        if (filter.kind !== undefined && n.kind !== filter.kind) return false;
        return true;
      });
    },

    async acknowledge(tenantId: string, noticeId: string): Promise<boolean> {
      assertNoticeTenantId(tenantId, 'acknowledge');
      const notices = inbox.get(tenantId);
      const existing = notices?.get(noticeId);
      if (!notices || !existing || existing.acknowledged) return false;
      notices.set(noticeId, {
        ...existing,
        acknowledged: true,
        acknowledgedAt: nowIso(),
      });
      return true;
    },

    async close(): Promise<void> {
      inbox.clear();
    },
  };
}

export const cliNotifierDriver: DriverDefinition<NotifierDriver> = {
  manifest: CLI_NOTIFIER_MANIFEST,
  contract: NOTIFIER_CONTRACT,
  create(env) {
    const writeLine =
      typeof env.runtime?.writeLine === 'function'
        ? (env.runtime.writeLine as (line: string) => void)
        : undefined;
    return createCliNotifierDriver({ clock: env.clock, ids: env.ids, writeLine });
  },
};

export default cliNotifierDriver;
