import { collectWaitingSnapshot, type WaitingSnapshot } from '@neusym/operator';
import type { WorkspaceSession } from './session.js';

export type CliWaitingSnapshot = WaitingSnapshot;

/**
 * Collects every parked or unresolved item for the session's tenant across whichever ports are
 * loaded: pending approvals, unresolved external operations (`UNKNOWN` / `PREPARED`), and failed
 * event deliveries (the same snapshot as the server's `GET /waiting`).
 */
export function collectCliWaiting(session: WorkspaceSession): Promise<CliWaitingSnapshot> {
  return collectWaitingSnapshot(session.kernel, session.newContext());
}

/** Formats a waiting snapshot into a concise operator summary. */
export function renderWaiting(snapshot: CliWaitingSnapshot): string {
  // What a decision rule approved without a person in the last day: nothing waits on it.
  const ruleLines = (snapshot.decidedByRule ?? []).map(
    (a) => `  [by rule]   ${a.id}  tool=${a.toolName}  rule=${a.decidedByRule}  at ${a.decidedAt ?? '?'}${a.taskId ? `  task=${a.taskId}` : ''}`
  );
  if (snapshot.counts.total === 0) {
    return [`waiting (${snapshot.tenantId}): nothing pending.`, ...(ruleLines.length > 0 ? ['approved by a rule in the last day:', ...ruleLines] : [])].join('\n');
  }
  const lines: string[] = [
    `waiting (${snapshot.tenantId}) · ${snapshot.counts.total} item(s): ` +
      `${snapshot.counts.approvals} approval(s) · ${snapshot.counts.operations} operation(s) · ` +
      `${snapshot.counts.deliveryFailures} delivery failure(s)`,
  ];
  for (const a of snapshot.approvals) {
    lines.push(
      `  [approval]  ${a.id}  tool=${a.toolName}${a.taskId ? `  task=${a.taskId}` : ''}${a.goalId ? `  goal=${a.goalId}@${a.goalRevision ?? '?'}` : ''}`
    );
  }
  for (const op of snapshot.operations) {
    lines.push(
      `  [operation] ${op.opKey}  status=${op.status}  tool=${op.toolName}${op.taskId ? `  task=${op.taskId}` : ''}`
    );
  }
  for (const f of snapshot.deliveryFailures) {
    lines.push(
      `  [delivery]  ${f.consumerId}#${f.seq}  ${f.status}  ${f.eventType}  attempts=${f.attempts}  ${f.message}`
    );
  }
  // What settles each kind of item, for the kinds listed.
  if (snapshot.counts.approvals > 0) lines.push('decide:     neusym approve|reject <dir> <approvalId> --as <you>');
  if (snapshot.counts.operations > 0) lines.push('settle:     neusym reconcile <dir> <opKey> confirmed|rejected --as <you>');
  if (snapshot.counts.deliveryFailures > 0) lines.push('redeliver:  neusym events <dir> --redeliver');
  if (ruleLines.length > 0) lines.push('approved by a rule in the last day:', ...ruleLines);
  return lines.join('\n');
}
