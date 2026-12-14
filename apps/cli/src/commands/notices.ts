// `neusym notices list|ack`: the tenant's notices, through a notifier whose inbox outlives the
// process (`durable`, such as `notifier-file`), the same way the server's `GET /notices` serves them.

import { isNoticeKind, type NoticeRecord } from '@neusym/contract-notifier';
import { acknowledgeKeptNotice, isNoticeStatus, listKeptNotices, NOTICE_STATUSES } from '@neusym/operator';
import type { WorkspaceSession } from '../session.js';
import { type CommandResult, type ParsedArgs, one, json } from './common.js';

function renderNotice(n: NoticeRecord): string {
  const kind = `${n.kind}${n.urgency !== undefined ? `/${n.urgency}` : ''}`;
  return `  ${n.id}  ${n.acknowledged ? 'acknowledged' : 'pending     '}  ${n.createdAt}  [${kind}] ${n.ref}: ${n.title} — ${n.summary}`;
}

/**
 * `neusym notices list <dir> [--status pending|acknowledged] [--kind k] [--json]` lists the tenant's
 * kept notices, oldest first. `neusym notices ack <dir> <noticeId> [--json]` acknowledges one. Both
 * fail, saying why, when the workspace binds a notifier that keeps notices only in the memory of the
 * process that took them.
 */
export async function noticesCommand(session: WorkspaceSession, sub: string | undefined, args: ParsedArgs): Promise<CommandResult> {
  if (sub === 'list') {
    if (args.positionals.length > 0) throw new Error('Usage: neusym notices list <dir> [--status pending|acknowledged] [--kind k] [--json]');
    const status = one(args, 'status')?.trim();
    if (status !== undefined && !isNoticeStatus(status)) throw new Error(`--status must be ${NOTICE_STATUSES.join(' or ')}.`);
    const kind = one(args, 'kind')?.trim();
    if (kind !== undefined && !isNoticeKind(kind)) throw new Error(`Unknown notice kind "${kind}".`);
    const notices = await listKeptNotices(session.kernel, session.tenantId, {
      ...(status !== undefined ? { status } : {}),
      ...(kind !== undefined ? { kind } : {}),
    });
    if (args.switches.has('json')) return json(notices);
    if (notices.length === 0) return { exitCode: 0, stdout: `notices (${session.tenantId}): none.` };
    const pending = notices.filter((n) => !n.acknowledged).length;
    return {
      exitCode: 0,
      stdout: [
        `notices (${session.tenantId}) · ${notices.length} notice(s): ${pending} pending · ${notices.length - pending} acknowledged`,
        ...notices.map(renderNotice),
        ...(pending > 0 ? ['acknowledge: neusym notices ack <dir> <noticeId>'] : []),
      ].join('\n'),
    };
  }
  if (sub === 'ack') {
    const [noticeId, ...extra] = args.positionals;
    if (noticeId === undefined || extra.length > 0) throw new Error('Usage: neusym notices ack <dir> <noticeId> [--json]');
    const result = await acknowledgeKeptNotice(session.kernel, session.tenantId, noticeId);
    if (result.outcome === 'not_found') throw new Error(`Notice "${noticeId}" was not found.`);
    if (result.outcome === 'already_acknowledged') throw new Error(`Notice "${noticeId}" was already acknowledged (${result.notice.acknowledgedAt ?? 'time unknown'}).`);
    if (args.switches.has('json')) return json(result.notice);
    return { exitCode: 0, stdout: `notice ${result.notice.id} acknowledged at ${result.notice.acknowledgedAt ?? '?'}` };
  }
  throw new Error('Usage: neusym notices list|ack <dir> ... [--json]');
}
