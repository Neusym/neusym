// `neusym seeds status` and `neusym seeds apply`: what the workspace's seed files declare against what
// the store holds, and making chosen entries match on purpose.

import { EVENT_OPERATOR_ACTED } from '@neusym/sdk';
import {
  applySeedEntries,
  compareDomainSeeds,
  describeSeedDifference,
  hasDomainSeeds,
  parseSeedSelector,
  type SeedComparison,
} from '@neusym/operator';
import { renderDeliveryFailures } from '../render.js';
import type { WorkspaceSession } from '../session.js';
import { type CommandResult, type ParsedArgs, all, decider, json, one } from './common.js';

const STATUS_USAGE = 'Usage: neusym seeds status <dir> [--json] [--fail-on-drift]';
const APPLY_USAGE =
  'Usage: neusym seeds apply <dir> --only <kind>:<id> [--only <kind>:<id>]... --as <actorId> --reason <text> [--json]';

function renderStatus(comparison: SeedComparison, warnings: readonly string[]): string {
  const lines: string[] = [];
  const absent = comparison.differences.filter((d) => d.state === 'absent').length;
  const head = `seeds · tenant ${comparison.tenantId} · `;
  lines.push(
    comparison.drift > 0
      ? `${head}${comparison.drift} differ${comparison.drift === 1 ? 's' : ''} from the store`
      : absent > 0
        ? `${head}nothing differs from the store; ${absent} not stored yet (the next start adds ${absent === 1 ? 'it' : 'them'})`
        : `${head}the store holds every declared entry`
  );
  const refWidth = Math.max(0, ...comparison.differences.map((d) => d.kind.length + d.id.length + 1));
  for (const d of comparison.differences) {
    lines.push(`  ${d.state.padEnd(8)}  ${`${d.kind}:${d.id}`.padEnd(refWidth)}  ${describeSeedDifference(d)}`);
  }
  for (const { kind, reason } of comparison.notCompared) lines.push(`  not compared: ${kind} (${reason})`);
  for (const warning of warnings) lines.push(`warning: ${warning}`);
  if (comparison.drift > 0) {
    lines.push(
      'To make an entry match its declaration: neusym seeds apply <dir> --only <kind>:<id> --as <actorId> --reason <text>'
    );
  }
  return lines.join('\n');
}

/**
 * `neusym seeds status <dir> [--json] [--fail-on-drift]`: compares the seeds the workspace declares
 * with what the `--tenant`'s store holds (`compareDomainSeeds`), and names any agent definition key no
 * agent definition has. The workspace is opened without applying its seeds, so the command writes
 * nothing. `--fail-on-drift` exits 1 when an entry differs (an entry the next start adds does not).
 */
async function seedsStatus(session: WorkspaceSession, args: ParsedArgs): Promise<CommandResult> {
  if (args.positionals.length > 0) throw new Error(STATUS_USAGE);
  const comparison = hasDomainSeeds(session.seeds)
    ? await compareDomainSeeds(session.kernel, session.newContext(), session.seeds)
    : { tenantId: session.tenantId, differences: [], drift: 0, notCompared: [] };
  const exitCode = args.switches.has('fail-on-drift') && comparison.drift > 0 ? 1 : 0;
  if (args.switches.has('json')) {
    return { ...json({ ...comparison, warnings: session.seedWarnings }), exitCode };
  }
  if (!hasDomainSeeds(session.seeds) && session.seedWarnings.length === 0) {
    return { exitCode, stdout: 'This workspace declares no seeds.' };
  }
  return { exitCode, stdout: renderStatus(comparison, session.seedWarnings) };
}

/**
 * `neusym seeds apply <dir> --only <kind>:<id>... --as <actorId> --reason <text> [--json]`: makes the
 * `--tenant`'s store match the declaration for the named entries only (`applySeedEntries`), as the
 * operator named by `--as`, and records it as an `operator.acted` event when anything was written.
 * The workspace is opened without applying its seeds, so nothing else changes. It is a command of
 * the host alone: no tool or route reaches it. Exits 1 when an entry was refused or waits for its
 * release gate.
 */
async function seedsApply(session: WorkspaceSession, args: ParsedArgs): Promise<CommandResult> {
  if (args.positionals.length > 0) throw new Error(APPLY_USAGE);
  const only = all(args, 'only').map(parseSeedSelector);
  const reason = one(args, 'reason')?.trim();
  if (only.length === 0 || !reason) throw new Error(APPLY_USAGE);
  const ctx = session.newContext({ actorId: decider(args, APPLY_USAGE) });
  const applied = await applySeedEntries(session.kernel, ctx, session.seeds, { only, reason });
  const deliveryFailures = (await session.flushEvents()).failures ?? [];
  const exitCode = applied.results.some((r) => r.outcome === 'refused' || r.outcome === 'pending') ? 1 : 0;
  if (args.switches.has('json')) return { ...json({ ...applied, deliveryFailures }), exitCode };
  const refWidth = Math.max(...applied.results.map((r) => r.kind.length + r.id.length + 1));
  return {
    exitCode,
    stdout: [
      ...applied.results.map((r) => `${r.outcome.padEnd(9)}  ${`${r.kind}:${r.id}`.padEnd(refWidth)}  ${r.detail}`),
      applied.recorded
        ? `recorded as ${EVENT_OPERATOR_ACTED} (event ${applied.recorded.seq})`
        : 'nothing written, nothing recorded',
      ...renderDeliveryFailures(deliveryFailures),
    ].join('\n'),
  };
}

/** `neusym seeds status|apply <dir> ...` */
export async function seedsCommand(
  session: WorkspaceSession,
  sub: string | undefined,
  args: ParsedArgs
): Promise<CommandResult> {
  if (sub === 'status') return seedsStatus(session, args);
  if (sub === 'apply') return seedsApply(session, args);
  throw new Error(`${STATUS_USAGE}\n${APPLY_USAGE}`);
}
