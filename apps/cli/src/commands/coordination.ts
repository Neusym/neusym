// How agents share work: `neusym blackboard`, `sagas`, `a2a` and `convergence`.

import { A2A_PORT, type A2aExchangeDirection, type A2aPort } from '@neusym/contract-a2a';
import { BLACKBOARD_PORT, type BlackboardNoteKind, type BlackboardPort } from '@neusym/contract-blackboard';
import { SAGA_PORT, type SagaPort, type SagaStatus } from '@neusym/contract-saga';
import { CONVERGENCE_PORT, type ConvergencePort } from '@neusym/contract-convergence';
import type { WorkspaceSession } from '../session.js';
import { type CommandResult, type ParsedArgs, one, positiveInt, requirePort, json } from './common.js';

const BLACKBOARD_NOTE_KINDS: readonly BlackboardNoteKind[] = [
  'symbol_map',
  'constraint',
  'interface_spec',
  'discovery',
];

const SAGA_STATUSES: readonly SagaStatus[] = [
  'active',
  'completed',
  'compensating',
  'compensated',
  'needs_reconciliation',
  'compensation_failed',
];

const A2A_DIRECTIONS: readonly A2aExchangeDirection[] = ['inbound', 'outbound'];

/** `neusym blackboard leases|contracts|notes <dir> ...` */
export async function blackboardCommand(
  session: WorkspaceSession,
  sub: string | undefined,
  args: ParsedArgs
): Promise<CommandResult> {
  const blackboard = requirePort<BlackboardPort>(session, BLACKBOARD_PORT);
  if (sub === 'leases') {
    const resourceScope = one(args, 'scope')?.trim();
    const holderTaskId = one(args, 'task')?.trim();
    const limit = positiveInt(args, 'limit');
    const leases = await blackboard.listLeases(session.newContext(), {
      ...(resourceScope ? { resourceScope } : {}),
      ...(holderTaskId ? { holderTaskId } : {}),
      ...(limit !== undefined ? { limit } : {}),
    });
    if (args.switches.has('json')) return json(leases);
    return {
      exitCode: 0,
      stdout:
        leases.length === 0
          ? 'No active blackboard leases.'
          : leases
              .map(
                (l) =>
                  `${l.id}  scope=${l.resourceScope}  mode=${l.mode ?? 'exclusive'}  run=${l.holderRunId}  paths=${l.paths.join(',') || '*'}`
              )
              .join('\n'),
    };
  }
  if (sub === 'contracts') {
    const resourceScope = one(args, 'scope')?.trim();
    const contractKey = one(args, 'key')?.trim();
    const limit = positiveInt(args, 'limit');
    const frozenOnly = args.switches.has('frozen-only');
    const includeInvalidated = args.switches.has('include-invalidated');
    const contracts = await blackboard.listContracts(session.newContext(), {
      ...(resourceScope ? { resourceScope } : {}),
      ...(contractKey ? { contractKey } : {}),
      ...(frozenOnly ? { frozenOnly: true } : {}),
      ...(includeInvalidated ? { includeInvalidated: true } : {}),
      ...(limit !== undefined ? { limit } : {}),
    });
    if (args.switches.has('json')) return json(contracts);
    return {
      exitCode: 0,
      stdout:
        contracts.length === 0
          ? 'No blackboard contracts.'
          : contracts
              .map(
                (c) =>
                  `${c.contractKey}  v${c.version}  [${c.status}${c.frozen ? ',frozen' : ''}]  scope=${c.resourceScope}  paths=${c.boundPaths.join(',') || '*'}  ${c.summary}`
              )
              .join('\n'),
    };
  }
  if (sub === 'notes') {
    const resourceScope = one(args, 'scope')?.trim();
    const rawKind = one(args, 'kind')?.trim();
    let kind: BlackboardNoteKind | undefined;
    if (rawKind !== undefined) {
      if (!BLACKBOARD_NOTE_KINDS.includes(rawKind as BlackboardNoteKind)) {
        throw new Error(`--kind must be one of ${BLACKBOARD_NOTE_KINDS.join(', ')}, got "${rawKind}".`);
      }
      kind = rawKind as BlackboardNoteKind;
    }
    const limit = positiveInt(args, 'limit');
    const notes = await blackboard.listNotes(session.newContext(), {
      ...(resourceScope ? { resourceScope } : {}),
      ...(kind !== undefined ? { kind } : {}),
      ...(limit !== undefined ? { limit } : {}),
    });
    if (args.switches.has('json')) return json(notes);
    return {
      exitCode: 0,
      stdout:
        notes.length === 0
          ? 'No blackboard notes.'
          : notes.map((n) => `${n.key}  [${n.kind}]  scope=${n.resourceScope}`).join('\n'),
    };
  }
  throw new Error('Usage: neusym blackboard leases|contracts|notes <dir> ...');
}

/** `neusym sagas list|get|compensate <dir> ...` */
export async function sagasCommand(
  session: WorkspaceSession,
  sub: string | undefined,
  args: ParsedArgs
): Promise<CommandResult> {
  const saga = requirePort<SagaPort>(session, SAGA_PORT);
  const actor = one(args, 'as')?.trim();
  const ctx = session.newContext(actor ? { actorId: actor } : {});
  if (sub === 'list') {
    const rawStatus = one(args, 'status')?.trim();
    let status: SagaStatus | undefined;
    if (rawStatus !== undefined) {
      if (!SAGA_STATUSES.includes(rawStatus as SagaStatus)) {
        throw new Error(`--status must be one of ${SAGA_STATUSES.join(', ')}, got "${rawStatus}".`);
      }
      status = rawStatus as SagaStatus;
    }
    const rootTaskId = one(args, 'task')?.trim();
    const sagas = await saga.listSagas(ctx, {
      ...(status !== undefined ? { status } : {}),
      ...(rootTaskId ? { rootTaskId } : {}),
    });
    if (args.switches.has('json')) return json(sagas);
    return {
      exitCode: 0,
      stdout:
        sagas.length === 0
          ? 'No sagas.'
          : sagas
              .map(
                (s) =>
                  `${s.id}  key=${s.sagaKey}  [${s.status}]  policy=${s.failurePolicy}${s.rootTaskId ? `  task=${s.rootTaskId}` : ''}`
              )
              .join('\n'),
    };
  }
  if (sub === 'get') {
    const [sagaId, ...extra] = args.positionals;
    if (!sagaId || extra.length > 0) throw new Error('Usage: neusym sagas get <dir> <sagaId> [--json]');
    const detail = await saga.getSaga(ctx, sagaId);
    if (!detail) return { exitCode: 1, stdout: `No saga "${sagaId}".` };
    if (args.switches.has('json')) return json(detail);
    const header = `saga ${detail.saga.id}  key=${detail.saga.sagaKey}  [${detail.saga.status}]  steps=${detail.steps.length}`;
    if (detail.steps.length === 0) return { exitCode: 0, stdout: header };
    return {
      exitCode: 0,
      stdout: [
        header,
        ...detail.steps.map(
          (st) => `  #${st.order} ${st.stepKey}  [${st.status}]  fwd=${st.forwardToolName}  comp=${st.compensateToolName}`
        ),
      ].join('\n'),
    };
  }
  if (sub === 'compensate') {
    const [sagaId, ...extra] = args.positionals;
    if (!sagaId || extra.length > 0) {
      throw new Error('Usage: neusym sagas compensate <dir> <sagaId> [--reason text] [--as actorId] [--json]');
    }
    const reason = one(args, 'reason')?.trim();
    const result = await saga.compensateSaga(ctx, sagaId, reason ? { reason } : {});
    await session.flushEvents();
    if (args.switches.has('json')) return json(result);
    return {
      exitCode: 0,
      stdout: `saga ${result.saga.id} [${result.saga.status}] compensated=${result.compensatedStepKeys.join(',') || 'none'} skipped=${result.skippedStepKeys.join(',') || 'none'}`,
    };
  }
  if (sub === 'resume-stalled') {
    if (!saga.resumeStalledCompensations) {
      throw new Error(`Port "${SAGA_PORT}" does not support resumeStalledCompensations.`);
    }
    const rawLimit = one(args, 'limit');
    const limit = rawLimit !== undefined ? Number(rawLimit) : undefined;
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) {
      throw new Error('--limit must be a positive integer.');
    }
    const result = await saga.resumeStalledCompensations(ctx, limit !== undefined ? { limit } : undefined);
    await session.flushEvents();
    if (args.switches.has('json')) return json(result);
    return {
      exitCode: 0,
      stdout: `resume-stalled: scanned=${result.scanned} compensated=${result.compensated} needsReconciliation=${result.needsReconciliation} failed=${result.failed}`,
    };
  }
  throw new Error('Usage: neusym sagas list|get|compensate|resume-stalled <dir> ...');
}

/** `neusym a2a card|exchanges <dir> ...` */
export async function a2aCommand(
  session: WorkspaceSession,
  sub: string | undefined,
  args: ParsedArgs
): Promise<CommandResult> {
  const a2a = requirePort<A2aPort>(session, A2A_PORT);
  const ctx = session.newContext();
  if (sub === 'card') {
    if (args.positionals.length > 0) throw new Error('Usage: neusym a2a card <dir> [--json]');
    const card = await a2a.getAgentCard(ctx);
    if (args.switches.has('json')) return json(card);
    return {
      exitCode: 0,
      stdout: `agent-card "${card.name}" v${card.version} (a2a ${card.protocolVersion}) skills=${card.skills.length}`,
    };
  }
  if (sub === 'exchanges') {
    if (args.positionals.length > 0) {
      throw new Error('Usage: neusym a2a exchanges <dir> [--direction inbound|outbound] [--json]');
    }
    const rawDir = one(args, 'direction')?.trim();
    let direction: A2aExchangeDirection | undefined;
    if (rawDir !== undefined) {
      if (!A2A_DIRECTIONS.includes(rawDir as A2aExchangeDirection)) {
        throw new Error(`--direction must be one of ${A2A_DIRECTIONS.join(', ')}, got "${rawDir}".`);
      }
      direction = rawDir as A2aExchangeDirection;
    }
    const exchanges = await a2a.listExchanges(ctx, direction);
    if (args.switches.has('json')) return json(exchanges);
    return {
      exitCode: 0,
      stdout:
        exchanges.length === 0
          ? 'No A2A exchanges.'
          : exchanges
              .map(
                (ex) =>
                  `${ex.id}  [${ex.direction}/${ex.state}]  peer=${ex.peerId}  ext=${ex.externalTaskId}${ex.localTaskId ? `  task=${ex.localTaskId}` : ''}`
              )
              .join('\n'),
    };
  }
  throw new Error('Usage: neusym a2a card|exchanges <dir> ...');
}

/** `neusym convergence show|reset <dir> <scopeId> ...` */
export async function convergenceCommand(
  session: WorkspaceSession,
  sub: string | undefined,
  args: ParsedArgs
): Promise<CommandResult> {
  const convergence = requirePort<ConvergencePort>(session, CONVERGENCE_PORT);
  const [scopeId, ...extra] = args.positionals;
  if (!scopeId || extra.length > 0) {
    throw new Error('Usage: neusym convergence show|reset <dir> <scopeId> [--as actorId] [--json]');
  }
  const actorId = one(args, 'as')?.trim();
  const ctx = session.newContext(actorId ? { actorId } : {});
  if (sub === 'show') {
    const ledger = await convergence.getLedger(ctx, scopeId);
    if (!ledger) return { exitCode: 1, stdout: `No convergence ledger for scope "${scopeId}".` };
    if (args.switches.has('json')) return json(ledger);
    return {
      exitCode: 0,
      stdout: `convergence ${ledger.scopeId} [${ledger.status}] attempts=${ledger.attempts.length}`,
    };
  }
  if (sub === 'reset') {
    const ledger = await convergence.resetScope(ctx, scopeId);
    if (!ledger) return { exitCode: 1, stdout: `No convergence ledger for scope "${scopeId}".` };
    await session.flushEvents();
    if (args.switches.has('json')) return json(ledger);
    return {
      exitCode: 0,
      stdout: `convergence ${ledger.scopeId} reset [${ledger.status}]`,
    };
  }
  throw new Error('Usage: neusym convergence show|reset <dir> <scopeId> ...');
}
