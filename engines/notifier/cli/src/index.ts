import {
  NOTIFIER_CONTRACT,
  type ListNoticesFilter,
  type NoticeInput,
  type NoticeRecord,
  type NotifierEngine,
} from '@nsym/contract-notifier';
import type { Clock, EngineDefinition, EngineManifest, IdGenerator } from '@nsym/sdk';
import engineJson from '../engine.json' with { type: 'json' };

export const CLI_NOTIFIER_MANIFEST: EngineManifest = engineJson as EngineManifest;

export interface CliNotifierOptions {
  clock?: Clock;
  ids?: IdGenerator;
  /** Optional sink for formatted inbox lines (defaults to silent in-memory inbox unless provided). */
  writeLine?: (line: string) => void;
}

export function createCliNotifierEngine(options: CliNotifierOptions = {}): NotifierEngine {
  let seq = 0;
  const nowIso = (): string => (options.clock ? options.clock.nowIso() : new Date().toISOString());
  const nextId = (): string => (options.ids ? options.ids.next('ntc') : `ntc_${++seq}`);
  const inbox = new Map<string, NoticeRecord>();

  return {
    async notify(input: NoticeInput): Promise<NoticeRecord> {
      const id = input.id?.trim() || nextId();
      const record: NoticeRecord = {
        id,
        tenantId: input.tenantId,
        kind: input.kind,
        ref: input.ref,
        title: input.title,
        summary: input.summary,
        ...(input.taskId !== undefined ? { taskId: input.taskId } : {}),
        ...(input.goalId !== undefined ? { goalId: input.goalId } : {}),
        ...(input.metadata !== undefined ? { metadata: { ...input.metadata } } : {}),
        acknowledged: false,
        createdAt: nowIso(),
      };
      inbox.set(id, record);
      options.writeLine?.(`[${record.kind}] (${record.tenantId}) ${record.ref}: ${record.title} — ${record.summary}`);
      return record;
    },

    async listNotices(filter?: ListNoticesFilter): Promise<readonly NoticeRecord[]> {
      return [...inbox.values()].filter((n) => {
        if (filter?.tenantId !== undefined && n.tenantId !== filter.tenantId) return false;
        if (filter?.acknowledged !== undefined && n.acknowledged !== filter.acknowledged) return false;
        if (filter?.kind !== undefined && n.kind !== filter.kind) return false;
        return true;
      });
    },

    async acknowledge(noticeId: string): Promise<boolean> {
      const existing = inbox.get(noticeId);
      if (!existing || existing.acknowledged) return false;
      inbox.set(noticeId, {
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

export const cliNotifierEngine: EngineDefinition<NotifierEngine> = {
  manifest: CLI_NOTIFIER_MANIFEST,
  contract: NOTIFIER_CONTRACT,
  create(env) {
    const writeLine =
      typeof env.runtime?.writeLine === 'function'
        ? (env.runtime.writeLine as (line: string) => void)
        : undefined;
    return createCliNotifierEngine({ clock: env.clock, ids: env.ids, writeLine });
  },
};

export default cliNotifierEngine;
