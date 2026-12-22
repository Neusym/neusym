import {
  NOTICES_DURABLE_CAPABILITY,
  NOTIFIER_PORT,
  type NoticeKind,
  type NoticeRecord,
  type NotifierDriver,
} from '@neusym/contract-notifier';
import type { Kernel } from '@neusym/kernel';

/** What an operator filters notices by: `pending` (not acknowledged yet) or `acknowledged`. */
export type NoticeStatus = 'pending' | 'acknowledged';
export const NOTICE_STATUSES: readonly NoticeStatus[] = Object.freeze(['pending', 'acknowledged'] as const);

export function isNoticeStatus(value: unknown): value is NoticeStatus {
  return value === 'pending' || value === 'acknowledged';
}

/**
 * Why a host cannot list or acknowledge notices: no notifier is loaded (`NOTIFIER_NOT_LOADED`), or
 * the bound one keeps them only in the memory of the process that took them (`NOTICES_NOT_KEPT`).
 */
export class NoticesUnavailableError extends Error {
  constructor(
    readonly code: 'NOTIFIER_NOT_LOADED' | 'NOTICES_NOT_KEPT',
    message: string,
    /** The bound notifier's driver id, when one is bound. */
    readonly driverId?: string
  ) {
    super(message);
    this.name = 'NoticesUnavailableError';
  }
}

/** What the notice functions use of a kernel. */
export type NoticesKernel = Pick<Kernel, 'getPort' | 'deployment'>;

/**
 * The bound notifier, when its inbox outlives the process (it advertises `durable`). A host lists
 * and acknowledges notices only through such a one: an inbox kept in one process's memory would show
 * an operator only the notices of the process that answers, and lose them at its restart.
 */
export function keptNoticeInbox(kernel: NoticesKernel): NotifierDriver {
  const bound = kernel.deployment.drivers.find((driver) => driver.port === NOTIFIER_PORT);
  const notifier = kernel.getPort<NotifierDriver>(NOTIFIER_PORT);
  if (bound === undefined || notifier === undefined) {
    throw new NoticesUnavailableError(
      'NOTIFIER_NOT_LOADED',
      `This workspace loads no notifier (${NOTIFIER_PORT}): none of its kits sends notices.`
    );
  }
  if (!bound.capabilities?.includes(NOTICES_DURABLE_CAPABILITY)) {
    throw new NoticesUnavailableError(
      'NOTICES_NOT_KEPT',
      `The bound notifier, ${bound.id}, keeps notices only in the memory of the process that took them, so they cannot be listed or acknowledged here. ` +
        `Bind a notifier whose inbox outlives the process (capability "${NOTICES_DURABLE_CAPABILITY}"), such as @neusym/driver-notifier-file.`,
      bound.id
    );
  }
  return notifier;
}

export interface KeptNoticesQuery {
  readonly status?: NoticeStatus;
  readonly kind?: NoticeKind;
}

/** `tenantId`'s kept notices, oldest first, as the bound notifier lists them. */
export async function listKeptNotices(
  kernel: NoticesKernel,
  tenantId: string,
  query: KeptNoticesQuery = {}
): Promise<readonly NoticeRecord[]> {
  return keptNoticeInbox(kernel).listNotices({
    tenantId,
    ...(query.status !== undefined ? { acknowledged: query.status === 'acknowledged' } : {}),
    ...(query.kind !== undefined ? { kind: query.kind } : {}),
  });
}

export type AcknowledgeKeptNoticeResult =
  | { readonly outcome: 'acknowledged'; readonly notice: NoticeRecord }
  | { readonly outcome: 'already_acknowledged'; readonly notice: NoticeRecord }
  | { readonly outcome: 'not_found' };

/**
 * Acknowledges `tenantId`'s kept notice `noticeId`. `notifier@1` answers only whether this call
 * acknowledged it, so on false the notice is looked up to tell an operator which it was: already
 * acknowledged (by another call, or another process on the same inbox) or not there at all.
 */
export async function acknowledgeKeptNotice(
  kernel: NoticesKernel,
  tenantId: string,
  noticeId: string
): Promise<AcknowledgeKeptNoticeResult> {
  const notifier = keptNoticeInbox(kernel);
  const acknowledged = await notifier.acknowledge(tenantId, noticeId);
  const notice = (await notifier.listNotices({ tenantId, acknowledged: true })).find((n) => n.id === noticeId);
  if (notice === undefined) return { outcome: 'not_found' };
  return { outcome: acknowledged ? 'acknowledged' : 'already_acknowledged', notice };
}
