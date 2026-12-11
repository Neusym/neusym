import {
  HARNESS_REFINEMENT_PORT,
  HARNESS_LAYER_KINDS,
  type HarnessRefinementPort,
  type HarnessLayerKind,
  type HarnessRefinementRecord,
  type RefinementScope,
  type RefinementStatus,
} from '@neusym/contract-harness-refinement';
import type { WorkspaceSession } from '../session.js';
import {
  all,
  decider,
  json,
  one,
  positiveInt,
  requirePort,
  type CommandResult,
  type ParsedArgs,
} from './common.js';

const REFINE_USAGE = [
  'Usage:',
  '  neusym refine request <dir> [--scope session|global] [--session id] [--layer k] [--target-key k] [--agent-def name] [--run id]... [--defect id]... [--reason text] [--note-key k --note-title t --note-content c] [--as actorId] [--json]',
  '  neusym refine history <dir> [--scope session|global] [--session id] [--status s] [--layer k] [--limit n] [--json]',
  '  neusym refine get <dir> <refinementId> [--json]',
  '  neusym refine rollback <dir> <refinementId> --as <actorId> --reason <text> [--json]',
  '  neusym refine components <dir> [--layer k] [--session id] [--active-only] [--limit n] [--json]',
  '  neusym refine notes <dir> [--session id] [--key k] [--active-only] [--include-expired] [--limit n] [--json]',
  '  neusym refine purge <dir> <sessionId> --as <actorId> [--reason text] [--json]',
].join('\n');

function renderRefinementLine(r: HarnessRefinementRecord): string {
  const ref = r.noteId ?? r.releaseId ?? r.proposalId ?? r.afterRef ?? '-';
  const err = r.errorCode ? ` err=${r.errorCode}` : '';
  return `${r.id}  ${r.scope.padEnd(7)} ${r.status.padEnd(9)} ${r.layer}:${r.targetKey}  ref=${ref}${err}  ${r.updatedAt}`;
}

export async function refineCommand(
  session: WorkspaceSession,
  sub: string | undefined,
  args: ParsedArgs
): Promise<CommandResult> {
  const ch = requirePort<HarnessRefinementPort>(session, HARNESS_REFINEMENT_PORT);

  if (sub === 'request') {
    const scopeRaw = (one(args, 'scope') ?? 'session').trim();
    if (scopeRaw !== 'session' && scopeRaw !== 'global') {
      throw new Error(`--scope must be "session" or "global", got "${scopeRaw}".`);
    }
    const layerRaw = one(args, 'layer')?.trim();
    if (layerRaw !== undefined && !HARNESS_LAYER_KINDS.includes(layerRaw as HarnessLayerKind)) {
      throw new Error(`--layer must be one of ${HARNESS_LAYER_KINDS.join(', ')}, got "${layerRaw}".`);
    }
    const actorId = one(args, 'as')?.trim();
    const sessionId = one(args, 'session')?.trim();
    const targetKey = one(args, 'target-key')?.trim();
    const agentDefName = one(args, 'agent-def')?.trim();
    const runIds = all(args, 'run');
    const defectIds = all(args, 'defect');
    const reason = one(args, 'reason')?.trim();
    const noteKey = one(args, 'note-key')?.trim();
    const noteTitle = one(args, 'note-title')?.trim();
    const noteContent = one(args, 'note-content')?.trim();
    const proposedNote =
      noteKey && noteTitle && noteContent ? { key: noteKey, title: noteTitle, content: noteContent } : undefined;

    const ctx = session.newContext({
      ...(actorId !== undefined ? { actorId } : {}),
      ...(sessionId !== undefined ? { sessionId } : {}),
    });
    const queued = await ch.requestRefinement(ctx, {
      scope: scopeRaw as RefinementScope,
      ...(sessionId !== undefined ? { sessionId } : {}),
      ...(layerRaw !== undefined ? { targetLayer: layerRaw as HarnessLayerKind } : {}),
      ...(targetKey !== undefined ? { targetKey } : {}),
      ...(agentDefName !== undefined ? { agentDefName } : {}),
      ...(runIds.length > 0 ? { runIds } : {}),
      ...(defectIds.length > 0 ? { defectIds } : {}),
      ...(reason !== undefined ? { reason } : {}),
      ...(proposedNote !== undefined ? { proposedNote } : {}),
      triggerKind: 'manual',
    });
    await session.flushEvents();
    const refinement = (await ch.getRefinement(ctx, queued.id)) ?? queued;
    if (args.switches.has('json')) return json({ refinement });
    return { exitCode: 0, stdout: `${refinement.status === 'queued' ? 'Queued' : 'Refinement'} ${renderRefinementLine(refinement)}` };
  }

  if (sub === 'history' || sub === 'list') {
    const scopeRaw = one(args, 'scope')?.trim();
    if (scopeRaw !== undefined && scopeRaw !== 'session' && scopeRaw !== 'global') {
      throw new Error(`--scope must be "session" or "global", got "${scopeRaw}".`);
    }
    const statusRaw = one(args, 'status')?.trim();
    const layerRaw = one(args, 'layer')?.trim();
    if (layerRaw !== undefined && !HARNESS_LAYER_KINDS.includes(layerRaw as HarnessLayerKind)) {
      throw new Error(`--layer must be one of ${HARNESS_LAYER_KINDS.join(', ')}, got "${layerRaw}".`);
    }
    const sessionId = one(args, 'session')?.trim();
    const limit = positiveInt(args, 'limit');
    const refinements = await ch.listRefinements(session.newContext(), {
      ...(scopeRaw !== undefined ? { scope: scopeRaw as RefinementScope } : {}),
      ...(statusRaw !== undefined ? { status: statusRaw as RefinementStatus } : {}),
      ...(layerRaw !== undefined ? { layer: layerRaw as HarnessLayerKind } : {}),
      ...(sessionId !== undefined ? { sessionId } : {}),
      ...(limit !== undefined ? { limit } : {}),
    });
    if (args.switches.has('json')) return json({ refinements });
    if (refinements.length === 0) return { exitCode: 0, stdout: 'No refinements recorded.' };
    return { exitCode: 0, stdout: refinements.map(renderRefinementLine).join('\n') };
  }

  if (sub === 'get') {
    const refinementId = args.positionals[0];
    if (!refinementId) throw new Error(`Missing <refinementId>.\n${REFINE_USAGE}`);
    const refinement = await ch.getRefinement(session.newContext(), refinementId);
    if (!refinement) throw new Error(`Refinement "${refinementId}" was not found.`);
    if (args.switches.has('json')) return json({ refinement });
    return { exitCode: 0, stdout: renderRefinementLine(refinement) };
  }

  if (sub === 'rollback') {
    const refinementId = args.positionals[0];
    if (!refinementId) throw new Error(`Missing <refinementId>.\n${REFINE_USAGE}`);
    const actorId = decider(args, REFINE_USAGE);
    const reason = one(args, 'reason')?.trim();
    if (!reason) throw new Error(`Provide a rollback reason with --reason <text>.\n${REFINE_USAGE}`);
    const ctx = session.newContext({ actorId });
    const existing = await ch.getRefinement(ctx, refinementId);
    if (!existing) throw new Error(`Refinement "${refinementId}" was not found.`);
    const refinement =
      existing.scope === 'global'
        ? await ch.rollbackGlobal!(ctx, { refinementId, reason })
        : await ch.rollbackSessionRefinement(ctx, { refinementId, reason });
    if (args.switches.has('json')) return json({ refinement });
    return { exitCode: 0, stdout: `Reverted ${renderRefinementLine(refinement)}` };
  }

  if (sub === 'components') {
    const layerRaw = one(args, 'layer')?.trim();
    if (layerRaw !== undefined && !HARNESS_LAYER_KINDS.includes(layerRaw as HarnessLayerKind)) {
      throw new Error(`--layer must be one of ${HARNESS_LAYER_KINDS.join(', ')}, got "${layerRaw}".`);
    }
    const sessionId = one(args, 'session')?.trim();
    const activeOnly = args.switches.has('active-only');
    const limit = positiveInt(args, 'limit');
    const components = await ch.listComponents(session.newContext(), {
      ...(layerRaw !== undefined ? { layer: layerRaw as HarnessLayerKind } : {}),
      ...(sessionId !== undefined ? { sessionId } : {}),
      ...(activeOnly ? { activeOnly: true } : {}),
      ...(limit !== undefined ? { limit } : {}),
    });
    if (args.switches.has('json')) return json({ components });
    if (components.length === 0) return { exitCode: 0, stdout: 'No harness components found.' };
    return {
      exitCode: 0,
      stdout: components
        .map(
          (c) =>
            `${c.layer.padEnd(15)} ${c.id}  ${c.active ? 'active' : 'inactive'}  ${c.scope}${c.summary ? `  ${c.summary}` : ''}`
        )
        .join('\n'),
    };
  }

  if (sub === 'notes') {
    const sessionId = one(args, 'session')?.trim();
    const key = one(args, 'key')?.trim();
    const activeOnly = args.switches.has('active-only');
    const includeExpired = args.switches.has('include-expired');
    const limit = positiveInt(args, 'limit');
    const notes = await ch.listPromptNotes(session.newContext(), {
      ...(sessionId !== undefined ? { sessionId } : {}),
      ...(key !== undefined ? { key } : {}),
      ...(activeOnly ? { activeOnly: true } : {}),
      ...(includeExpired ? { includeExpired: true } : {}),
      ...(limit !== undefined ? { limit } : {}),
    });
    if (args.switches.has('json')) return json({ notes });
    if (notes.length === 0) return { exitCode: 0, stdout: 'No session prompt notes found.' };
    return {
      exitCode: 0,
      stdout: notes
        .map((n) => `${n.id}  session=${n.sessionId}  ${n.active ? 'active' : 'inactive'}  ${n.title}`)
        .join('\n'),
    };
  }

  if (sub === 'purge') {
    const sessionId = args.positionals[0];
    if (!sessionId) throw new Error(`Missing <sessionId>.\n${REFINE_USAGE}`);
    const actorId = decider(args, REFINE_USAGE);
    const reason = one(args, 'reason')?.trim();
    const result = await ch.purgeSessionOverlays!(session.newContext({ actorId }), sessionId, reason);
    if (args.switches.has('json')) return json(result);
    return {
      exitCode: 0,
      stdout: `Purged ${result.deactivatedNotes} active overlay note(s) for session ${result.sessionId}.`,
    };
  }

  throw new Error(`Unknown refine subcommand "${sub ?? ''}".\n${REFINE_USAGE}`);
}
