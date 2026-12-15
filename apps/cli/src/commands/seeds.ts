// `neusym seeds status`: what the workspace's seed files declare against what the store holds.

import { compareDomainSeeds, describeSeedDifference, hasDomainSeeds, type SeedComparison } from '@neusym/operator';
import type { WorkspaceSession } from '../session.js';
import { type CommandResult, type ParsedArgs, json } from './common.js';

const STATUS_USAGE = 'Usage: neusym seeds status <dir> [--json] [--fail-on-drift]';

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

/** `neusym seeds status <dir> ...` */
export async function seedsCommand(
  session: WorkspaceSession,
  sub: string | undefined,
  args: ParsedArgs
): Promise<CommandResult> {
  if (sub === 'status') return seedsStatus(session, args);
  throw new Error(STATUS_USAGE);
}
