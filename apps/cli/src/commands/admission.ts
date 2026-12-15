// `neusym admission list|release|cancel`: the admission queue, as the server's `GET /admission` and
// `POST /admission/:id/release|cancel` serve it.

import { ADMISSION_PORT, type AdmissionPort, type AdmissionRecord, type AdmissionStatus } from '@neusym/contract-admission';
import type { WorkspaceSession } from '../session.js';
import { type CommandResult, type ParsedArgs, decider, json, one, requirePort } from './common.js';

const STATUSES: readonly AdmissionStatus[] = ['waiting', 'started', 'finished', 'refused', 'cancelled'];

/** One line per record: never its title or description (untrusted text, shown with --json only). */
function renderAdmission(r: AdmissionRecord): string {
  const work = r.planId !== undefined ? `  plan=${r.planId}` : r.taskId !== undefined ? `  task=${r.taskId}` : '';
  return (
    `  ${r.id}  ${r.status}${r.held === true ? ' (held)' : ''}${r.outcome !== undefined ? `/${r.outcome}` : ''}` +
    `  ${r.group}/${r.key}  source=${r.source}  priority=${r.priority}${r.depth > 0 ? `  depth=${r.depth}` : ''}${work}`
  );
}

/**
 * `neusym admission list <dir> [--status s] [--group g] [--json]` lists the queue, newest first.
 * `neusym admission release <dir> <admissionId> --as <actorId> [--reason text]` releases work a held
 * source submitted; `neusym admission cancel <dir> <admissionId> --as <actorId> [--reason text]`
 * cancels waiting or started work (its plan cancelled, or its task halted). Both act for `--as`.
 */
export async function admissionCommand(session: WorkspaceSession, sub: string | undefined, args: ParsedArgs): Promise<CommandResult> {
  const admission = requirePort<AdmissionPort>(session, ADMISSION_PORT);
  if (sub === 'list') {
    if (args.positionals.length > 0) throw new Error('Usage: neusym admission list <dir> [--status s] [--group g] [--json]');
    const status = one(args, 'status')?.trim();
    if (status !== undefined && !STATUSES.includes(status as AdmissionStatus)) throw new Error(`--status must be one of ${STATUSES.join(', ')}.`);
    const group = one(args, 'group')?.trim();
    const records = await admission.listAdmissions(session.newContext(), {
      ...(status !== undefined ? { status: status as AdmissionStatus } : {}),
      ...(group !== undefined ? { group } : {}),
    });
    if (args.switches.has('json')) return json(records);
    if (records.length === 0) return { exitCode: 0, stdout: `admission (${session.tenantId}): nothing.` };
    const count = (s: AdmissionStatus) => records.filter((r) => r.status === s).length;
    return {
      exitCode: 0,
      stdout: [
        `admission (${session.tenantId}) · ${records.length} record(s): ${count('started')} started · ${count('waiting')} waiting`,
        ...records.map(renderAdmission),
        ...(records.some((r) => r.held === true && r.status === 'waiting') ? ['release: neusym admission release <dir> <admissionId> --as <you>'] : []),
      ].join('\n'),
    };
  }
  if (sub === 'release' || sub === 'cancel') {
    const usage = `Usage: neusym admission ${sub} <dir> <admissionId> --as <actorId> [--reason text] [--json]`;
    const [admissionId, ...extra] = args.positionals;
    if (admissionId === undefined || extra.length > 0) throw new Error(usage);
    const ctx = session.newContext({ actorId: decider(args, usage) });
    const reason = one(args, 'reason');
    const input = reason !== undefined ? { reason } : {};
    const record = sub === 'release' ? await admission.releaseAdmission(ctx, admissionId, input) : await admission.cancelAdmission(ctx, admissionId, input);
    await session.flushEvents();
    if (args.switches.has('json')) return json(record);
    return { exitCode: 0, stdout: renderAdmission(record).trim() };
  }
  throw new Error('Usage: neusym admission list|release|cancel <dir> ...');
}
