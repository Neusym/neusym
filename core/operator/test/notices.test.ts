import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ListNoticesFilter, NoticeRecord, NotifierDriver } from '@neusym/contract-notifier';
import type { DeploymentInfo } from '@neusym/sdk';
import {
  acknowledgeKeptNotice,
  keptNoticeInbox,
  listKeptNotices,
  NoticesUnavailableError,
  type NoticesKernel,
} from '../src/index.js';

/** A notifier over a fixed list, recording the filters it was asked for. */
function fakeNotifier(notices: NoticeRecord[]): NotifierDriver & { filters: ListNoticesFilter[] } {
  const filters: ListNoticesFilter[] = [];
  return {
    filters,
    async notify() {
      throw new Error('not used');
    },
    async listNotices(filter) {
      filters.push(filter);
      return notices.filter(
        (n) =>
          n.tenantId === filter.tenantId &&
          (filter.acknowledged === undefined || n.acknowledged === filter.acknowledged) &&
          (filter.kind === undefined || n.kind === filter.kind)
      );
    },
    async acknowledge(tenantId, noticeId) {
      const i = notices.findIndex((n) => n.tenantId === tenantId && n.id === noticeId && !n.acknowledged);
      if (i < 0) return false;
      notices[i] = { ...notices[i]!, acknowledged: true, acknowledgedAt: '2026-12-15T00:00:01.000Z' };
      return true;
    },
  };
}

function kernelWith(notifier: NotifierDriver | undefined, driver?: DeploymentInfo['drivers'][number]): NoticesKernel {
  return {
    getPort: <T>(port: string) => (port === 'notifier@1' ? (notifier as T | undefined) : undefined),
    deployment: { level: 'commit', kits: [], drivers: driver ? [driver] : [] },
  } as NoticesKernel;
}

const notice = (id: string, tenantId: string, acknowledged = false): NoticeRecord => ({
  id,
  tenantId,
  kind: 'alert',
  ref: id,
  title: id,
  summary: 's',
  acknowledged,
  createdAt: '2026-12-15T00:00:00.000Z',
});

describe('@neusym/operator kept notices', () => {
  it('serves notices only through a notifier that says its inbox outlives the process', () => {
    const notifier = fakeNotifier([]);
    const refused = (kernel: NoticesKernel, code: string) =>
      assert.throws(() => keptNoticeInbox(kernel), (err: unknown) => err instanceof NoticesUnavailableError && err.code === code);
    refused(kernelWith(undefined), 'NOTIFIER_NOT_LOADED');
    refused(kernelWith(notifier, { port: 'notifier@1', id: 'notifier-cli', version: '0.1.0', capabilities: ['inbox'] }), 'NOTICES_NOT_KEPT');
    refused(kernelWith(notifier, { port: 'notifier@1', id: 'notifier-bare', version: '0.1.0' }), 'NOTICES_NOT_KEPT');
    assert.equal(
      keptNoticeInbox(kernelWith(notifier, { port: 'notifier@1', id: 'notifier-file', version: '0.1.0', capabilities: ['durable', 'inbox'] })),
      notifier
    );
  });

  it("lists one tenant's notices by status and kind, and tells an acknowledged notice from a missing one", async () => {
    const notifier = fakeNotifier([notice('n-1', 't1'), notice('n-2', 't1', true), notice('n-3', 't2')]);
    const kernel = kernelWith(notifier, { port: 'notifier@1', id: 'notifier-file', version: '0.1.0', capabilities: ['durable'] });
    assert.deepEqual((await listKeptNotices(kernel, 't1')).map((n) => n.id), ['n-1', 'n-2']);
    assert.deepEqual((await listKeptNotices(kernel, 't1', { status: 'pending', kind: 'alert' })).map((n) => n.id), ['n-1']);
    assert.deepEqual(notifier.filters.at(-1), { tenantId: 't1', acknowledged: false, kind: 'alert' });

    const acked = await acknowledgeKeptNotice(kernel, 't1', 'n-1');
    assert.equal(acked.outcome, 'acknowledged');
    assert.equal(acked.outcome === 'acknowledged' && acked.notice.acknowledgedAt, '2026-12-15T00:00:01.000Z');
    assert.equal((await acknowledgeKeptNotice(kernel, 't1', 'n-2')).outcome, 'already_acknowledged');
    assert.equal((await acknowledgeKeptNotice(kernel, 't1', 'n-3')).outcome, 'not_found');
    assert.equal((await acknowledgeKeptNotice(kernel, 't1', 'nope')).outcome, 'not_found');
  });
});
