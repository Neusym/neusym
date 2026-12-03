// How a new version goes live: `neusym proposals`, `releases` (with canaries), and `constraints`,
// whose direct activation the release gate refuses while releases@1 is loaded.

import { resolve } from 'node:path';
import { CONSTRAINTS_PORT, type ConstraintEntry, type ConstraintsPort } from '@neusym/contract-constraints';
import {
  PROPOSALS_PORT,
  PROPOSAL_STATES,
  type ProposalRecord,
  type ProposalState,
  type ProposalsPort,
} from '@neusym/contract-proposals';
import {
  RELEASES_PORT,
  type ReleaseRecord,
  type ReleaseState,
  type ReleaseTargetKind,
  type ReleasesPort,
} from '@neusym/contract-releases';
import { readConfigFile } from '@neusym/loader';
import { assertReleaseGateAllowsDirectActivation } from '@neusym/operator';
import { renderDeliveryFailures } from '../render.js';
import type { WorkspaceSession } from '../session.js';
import {
  type CommandResult,
  type ParsedArgs,
  one,
  positiveInt,
  requirePort,
  json,
  decider,
} from './common.js';

const RELEASE_STATES: readonly ReleaseState[] = [
  'candidate',
  'evaluating',
  'canary',
  'active',
  'blocked',
  'superseded',
  'rolled_back',
  'revoked',
];

function renderProposalLine(p: ProposalRecord): string {
  const verdict = p.verdict ? ` · gate=${p.verdict.passed ? 'PASS' : 'FAIL'} (${p.verdict.suite})` : '';
  const rel = p.releaseId ? ` · release=${p.releaseId}` : '';
  const taint = p.tainted ? ' · tainted' : '';
  return `${p.id}  ${p.state.padEnd(10)}  def=${p.agentDefName}@v${p.baseVersion}${rel}${verdict}${taint}`;
}

function renderReleaseLine(r: ReleaseRecord): string {
  const gate = r.gate ? ` · gate=${r.gate.passed ? 'PASS' : 'FAIL'} (${r.gate.suite})` : '';
  return `${r.id}  ${r.state.padEnd(11)}  ${r.name}@v${r.version}  def=${r.agentDefId}${gate}`;
}

/** `neusym proposals list|get|draft|reject <dir> ...` */
export async function proposalsCommand(
  session: WorkspaceSession,
  sub: string | undefined,
  args: ParsedArgs
): Promise<CommandResult> {
  const proposals = requirePort<ProposalsPort>(session, PROPOSALS_PORT);
  if (sub === 'list') {
    const agentDefName = one(args, 'agent-def');
    const targetKind = one(args, 'target-kind');
    if (
      targetKind !== undefined &&
      targetKind !== 'agent_def' &&
      targetKind !== 'skill' &&
      targetKind !== 'rule_table' &&
      targetKind !== 'model_route' &&
      targetKind !== 'constraint_set'
    ) {
      throw new Error('--target-kind must be agent_def, skill, rule_table, model_route, or constraint_set.');
    }
    const targetName = one(args, 'target-name');
    const state = one(args, 'state');
    if (state !== undefined && !PROPOSAL_STATES.includes(state as ProposalState)) {
      throw new Error(`--state must be one of ${PROPOSAL_STATES.join(', ')}, got "${state}".`);
    }
    const list = await proposals.listProposals(session.newContext(), {
      ...(agentDefName !== undefined ? { agentDefName } : {}),
      ...(targetKind !== undefined ? { targetKind: targetKind as ReleaseTargetKind } : {}),
      ...(targetName !== undefined ? { targetName } : {}),
      ...(state !== undefined ? { state: state as ProposalState } : {}),
    });
    if (args.switches.has('json')) return json(list);
    return {
      exitCode: 0,
      stdout: list.length === 0 ? 'No proposals recorded.' : list.map(renderProposalLine).join('\n'),
    };
  }
  if (sub === 'get') {
    const [proposalId, ...extra] = args.positionals;
    if (proposalId === undefined || extra.length > 0) {
      throw new Error('Usage: neusym proposals get <dir> <proposalId> [--json]');
    }
    const proposal = await proposals.getProposal(session.newContext(), proposalId);
    if (!proposal) return { exitCode: 1, stdout: `No proposal "${proposalId}".` };
    if (args.switches.has('json')) return json(proposal);
    const lines = [renderProposalLine(proposal)];
    if (proposal.reason) lines.push(`reason: ${proposal.reason}`);
    if (proposal.diff) {
      lines.push(`diff (${proposal.diff.lines.length} line(s)):`);
      for (const l of proposal.diff.lines) {
        const prefix = l.op === 'added' ? '+' : l.op === 'removed' ? '-' : ' ';
        lines.push(`  ${prefix} ${l.text}`);
      }
    }
    return { exitCode: 0, stdout: lines.join('\n') };
  }
  if (sub === 'draft') {
    const [agentDefName, ...extra] = args.positionals;
    if (agentDefName === undefined || extra.length > 0) {
      throw new Error(
        'Usage: neusym proposals draft <dir> <agentDefName> [--target-kind agent_def|skill|rule_table|model_route|constraint_set] [--target-name name] [--auto-route] [--trial-max-cost usd] [--max-runs n] [--as actorId] [--json]'
      );
    }
    const maxRuns = positiveInt(args, 'max-runs');
    let targetKind = one(args, 'target-kind');
    if (
      targetKind !== undefined &&
      targetKind !== 'agent_def' &&
      targetKind !== 'skill' &&
      targetKind !== 'rule_table' &&
      targetKind !== 'model_route' &&
      targetKind !== 'constraint_set'
    ) {
      throw new Error('--target-kind must be agent_def, skill, rule_table, model_route, or constraint_set.');
    }
    const targetName = one(args, 'target-name')?.trim();
    const trialCostRaw = one(args, 'trial-max-cost');
    let trialMaxCost: number | undefined;
    if (trialCostRaw !== undefined) {
      trialMaxCost = Number(trialCostRaw);
      if (!Number.isFinite(trialMaxCost) || trialMaxCost <= 0) {
        throw new Error(`--trial-max-cost must be a positive number, got "${trialCostRaw}".`);
      }
    }
    const actorId = one(args, 'as')?.trim();
    const ctx = session.newContext(actorId ? { actorId } : {});
    if (args.switches.has('auto-route') && targetKind === undefined && proposals.routeDefectsToTargets) {
      const recommendations = await proposals.routeDefectsToTargets(ctx, { limit: 1 });
      const top = recommendations.find((r) => r.targetKind !== undefined);
      if (top?.targetKind) targetKind = top.targetKind;
    }
    const proposal = await proposals.draftProposal(ctx, {
      agentDefName,
      ...(targetKind !== undefined ? { targetKind: targetKind as ReleaseTargetKind } : {}),
      ...(targetName ? { targetName } : {}),
      ...(maxRuns !== undefined ? { maxRuns } : {}),
      ...(trialMaxCost !== undefined ? { trialLimits: { maxCostUsd: trialMaxCost } } : {}),
    });
    const deliveryFailures = (await session.flushEvents()).failures ?? [];
    if (args.switches.has('json')) return json({ proposal, deliveryFailures });
    return {
      exitCode: 0,
      stdout: [renderProposalLine(proposal), ...renderDeliveryFailures(deliveryFailures)].join('\n'),
    };
  }
  if (sub === 'reject') {
    const usage = 'Usage: neusym proposals reject <dir> <proposalId> --as <actorId> --reason <text> [--json]';
    const [proposalId, ...extra] = args.positionals;
    const reason = one(args, 'reason')?.trim();
    if (proposalId === undefined || extra.length > 0 || !reason) throw new Error(usage);
    const ctx = session.newContext({ actorId: decider(args, usage) });
    const proposal = await proposals.rejectProposal(ctx, { proposalId, reason });
    const deliveryFailures = (await session.flushEvents()).failures ?? [];
    if (args.switches.has('json')) return json({ proposal, deliveryFailures });
    return {
      exitCode: 0,
      stdout: [renderProposalLine(proposal), ...renderDeliveryFailures(deliveryFailures)].join('\n'),
    };
  }
  throw new Error('Usage: neusym proposals list|get|draft|reject <dir> ...');
}

/** `neusym releases list|get|evaluate|promote|rollback|revoke|canary <dir> ...` */
export async function releasesCommand(
  session: WorkspaceSession,
  sub: string | undefined,
  args: ParsedArgs
): Promise<CommandResult> {
  const releases = requirePort<ReleasesPort>(session, RELEASES_PORT);
  if (sub === 'list') {
    const name = one(args, 'name');
    const state = one(args, 'state');
    if (state !== undefined && !RELEASE_STATES.includes(state as ReleaseState)) {
      throw new Error(`--state must be one of ${RELEASE_STATES.join(', ')}, got "${state}".`);
    }
    const list = await releases.listReleases(session.newContext(), {
      ...(name !== undefined ? { name } : {}),
      ...(state !== undefined ? { state: state as ReleaseState } : {}),
    });
    if (args.switches.has('json')) return json(list);
    return {
      exitCode: 0,
      stdout: list.length === 0 ? 'No releases recorded.' : list.map(renderReleaseLine).join('\n'),
    };
  }
  if (sub === 'get') {
    const [releaseId, ...extra] = args.positionals;
    if (releaseId === undefined || extra.length > 0) {
      throw new Error('Usage: neusym releases get <dir> <releaseId> [--json]');
    }
    const release = await releases.getRelease(session.newContext(), releaseId);
    if (!release) return { exitCode: 1, stdout: `No release "${releaseId}".` };
    if (args.switches.has('json')) return json(release);
    return { exitCode: 0, stdout: renderReleaseLine(release) };
  }
  if (sub === 'evaluate') {
    const usage =
      'Usage: neusym releases evaluate <dir> <releaseId> --suite <suite> [--repeats n] [--max-judge-cost usd] [--json]';
    const [releaseId, ...extra] = args.positionals;
    const suite = one(args, 'suite')?.trim();
    if (releaseId === undefined || extra.length > 0 || !suite) throw new Error(usage);
    const repeats = positiveInt(args, 'repeats');
    const costRaw = one(args, 'max-judge-cost');
    const maxJudgeCostUsd = costRaw === undefined ? undefined : Number(costRaw);
    if (maxJudgeCostUsd !== undefined && (!Number.isFinite(maxJudgeCostUsd) || maxJudgeCostUsd < 0)) {
      throw new Error(`--max-judge-cost must be a non-negative number, got "${costRaw}".`);
    }
    const release = await releases.evaluateRelease(session.newContext(), {
      releaseId,
      suite,
      ...(repeats !== undefined ? { repeats } : {}),
      ...(maxJudgeCostUsd !== undefined ? { maxJudgeCostUsd } : {}),
    });
    const deliveryFailures = (await session.flushEvents()).failures ?? [];
    const exitCode = release.gate?.passed === false ? 1 : 0;
    if (args.switches.has('json')) return { exitCode, stdout: JSON.stringify({ release, deliveryFailures }, null, 2) };
    const reasons = release.gate && release.gate.reasons.length > 0 ? [`reasons: ${release.gate.reasons.join('; ')}`] : [];
    return {
      exitCode,
      stdout: [renderReleaseLine(release), ...reasons, ...renderDeliveryFailures(deliveryFailures)].join('\n'),
    };
  }
  if (sub === 'promote') {
    const usage =
      'Usage: neusym releases promote <dir> <releaseId> --as <actorId> [--eval-run id] [--allow-cost-increase] [--bootstrap] [--json]';
    const [releaseId, ...extra] = args.positionals;
    if (releaseId === undefined || extra.length > 0) throw new Error(usage);
    const ctx = session.newContext({ actorId: decider(args, usage) });
    const evalRunId = one(args, 'eval-run');
    const release = await releases.promote(ctx, {
      releaseId,
      ...(evalRunId !== undefined ? { evalRunId } : {}),
      ...(args.switches.has('allow-cost-increase') ? { allowCostIncrease: true } : {}),
      ...(args.switches.has('bootstrap') ? { bootstrap: true } : {}),
    });
    const deliveryFailures = (await session.flushEvents()).failures ?? [];
    if (args.switches.has('json')) return json({ release, deliveryFailures });
    return {
      exitCode: 0,
      stdout: [renderReleaseLine(release), ...renderDeliveryFailures(deliveryFailures)].join('\n'),
    };
  }
  if (sub === 'rollback') {
    const usage = 'Usage: neusym releases rollback <dir> --as <actorId> [--name name] [--to releaseId] [--reason text] [--json]';
    if (args.positionals.length > 0) throw new Error(usage);
    const ctx = session.newContext({ actorId: decider(args, usage) });
    const name = one(args, 'name');
    const toReleaseId = one(args, 'to');
    const reason = one(args, 'reason');
    const release = await releases.rollback(ctx, {
      ...(name !== undefined ? { name } : {}),
      ...(toReleaseId !== undefined ? { toReleaseId } : {}),
      ...(reason !== undefined ? { reason } : {}),
    });
    const deliveryFailures = (await session.flushEvents()).failures ?? [];
    if (args.switches.has('json')) return json({ release, deliveryFailures });
    return {
      exitCode: 0,
      stdout: [renderReleaseLine(release), ...renderDeliveryFailures(deliveryFailures)].join('\n'),
    };
  }
  if (sub === 'revoke') {
    const usage = 'Usage: neusym releases revoke <dir> <releaseId> --as <actorId> --reason <text> [--json]';
    const [releaseId, ...extra] = args.positionals;
    const reason = one(args, 'reason')?.trim();
    if (releaseId === undefined || extra.length > 0 || !reason) throw new Error(usage);
    const ctx = session.newContext({ actorId: decider(args, usage) });
    const release = await releases.revokeRelease(ctx, { releaseId, reason });
    const deliveryFailures = (await session.flushEvents()).failures ?? [];
    if (args.switches.has('json')) return json({ release, deliveryFailures });
    return {
      exitCode: 0,
      stdout: [renderReleaseLine(release), ...renderDeliveryFailures(deliveryFailures)].join('\n'),
    };
  }
  if (sub === 'canary') return releasesCanary(session, releases, args);
  throw new Error('Usage: neusym releases list|get|evaluate|promote|rollback|revoke|canary <dir> ...');
}

/**
 * `neusym releases canary <dir> start <releaseId> --as <actorId> [--eval-run id] [--stages 5,25,100]
 * [--min-samples n] [--max-error-delta x] [--max-cost-ratio x] [--auto-promote kinds] [--allow-cost-increase] [--json]`,
 * `neusym releases canary <dir> status <name> [--json]` and
 * `neusym releases canary <dir> abort <name> --as <actorId> --reason <text> [--json]`.
 */
async function releasesCanary(session: WorkspaceSession, releases: ReleasesPort, args: ParsedArgs): Promise<CommandResult> {
  const usage =
    'Usage: neusym releases canary <dir> start <releaseId> --as <actorId> [--eval-run id] [--stages 5,25,100] [--min-samples n] [--max-error-delta x] [--max-cost-ratio x] [--auto-promote kinds] [--allow-cost-increase] [--json]\n' +
    '       neusym releases canary <dir> status <name> [--json]\n' +
    '       neusym releases canary <dir> abort <name> --as <actorId> --reason <text> [--json]';
  const [action, target, ...extra] = args.positionals;
  if (target === undefined || extra.length > 0) throw new Error(usage);
  const number = (flag: string): number | undefined => {
    const raw = one(args, flag);
    if (raw === undefined) return undefined;
    const n = Number(raw);
    if (!Number.isFinite(n)) throw new Error(`--${flag} must be a number.\n${usage}`);
    return n;
  };
  if (action === 'status') {
    const [release] = await releases.listReleases(session.newContext({}), { name: target, state: 'canary' });
    if (!release) throw new Error(`Release name "${target}" has no release in canary.`);
    if (args.switches.has('json')) return json(release);
    const c = release.canary;
    return {
      exitCode: 0,
      stdout: [
        renderReleaseLine(release),
        ...(c !== undefined
          ? [`canary stage ${c.stageIndex + 1}: ${c.currentStagePercent}% · ${c.stageSamples} sample(s), ${c.stageFailures} failed · ${c.totalSamples} in total`]
          : []),
      ].join('\n'),
    };
  }
  if (action === 'start') {
    if (!releases.startCanary) throw new Error(`${RELEASES_PORT} provider does not support canaries.`);
    const ctx = session.newContext({ actorId: decider(args, usage) });
    const stages = one(args, 'stages');
    const minSamples = number('min-samples');
    const maxErrorRateDelta = number('max-error-delta');
    const maxCostRatioDelta = number('max-cost-ratio');
    const autoPromote = one(args, 'auto-promote');
    const policy = {
      ...(stages !== undefined ? { stagesPercent: stages.split(',').map((p) => Number(p.trim())) } : {}),
      ...(minSamples !== undefined ? { minSamplesPerStage: minSamples } : {}),
      ...(maxErrorRateDelta !== undefined ? { maxErrorRateDelta } : {}),
      ...(maxCostRatioDelta !== undefined ? { maxCostRatioDelta } : {}),
      ...(autoPromote !== undefined
        ? { autoPromoteTargets: autoPromote.split(',').map((k) => k.trim()).filter((k) => k.length > 0) as ReleaseTargetKind[] }
        : {}),
    };
    const evalRunId = one(args, 'eval-run');
    const release = await releases.startCanary(ctx, {
      releaseId: target,
      ...(evalRunId !== undefined ? { evalRunId } : {}),
      ...(args.switches.has('allow-cost-increase') ? { allowCostIncrease: true } : {}),
      ...(Object.keys(policy).length > 0 ? { policy } : {}),
    });
    const deliveryFailures = (await session.flushEvents()).failures ?? [];
    if (args.switches.has('json')) return json({ release, deliveryFailures });
    return { exitCode: 0, stdout: [renderReleaseLine(release), ...renderDeliveryFailures(deliveryFailures)].join('\n') };
  }
  if (action === 'abort') {
    if (!releases.abortCanary) throw new Error(`${RELEASES_PORT} provider does not support aborting canaries.`);
    const reason = one(args, 'reason')?.trim();
    if (!reason) throw new Error(usage);
    const ctx = session.newContext({ actorId: decider(args, usage) });
    const release = await releases.abortCanary(ctx, { name: target, reason });
    const deliveryFailures = (await session.flushEvents()).failures ?? [];
    if (args.switches.has('json')) return json({ release, deliveryFailures });
    return { exitCode: 0, stdout: [renderReleaseLine(release), ...renderDeliveryFailures(deliveryFailures)].join('\n') };
  }
  throw new Error(usage);
}

/**
 * While a releases provider is loaded, a version goes live only by promoting a release (its eval
 * gate, canary and rollback apply), so switching one live directly is refused, as the server does
 * (`assertReleaseGateAllowsDirectActivation` from @neusym/operator; `RELEASE_GATE_REQUIRED`).
 */
function refuseDirectActivation(session: WorkspaceSession): void {
  assertReleaseGateAllowsDirectActivation(session.kernel, { kind: 'constraint_set', promoteHint: '`neusym releases promote`' });
}

/** `neusym constraints list|register|activate <dir> ...` */
export async function constraintsCommand(
  session: WorkspaceSession,
  sub: string | undefined,
  args: ParsedArgs
): Promise<CommandResult> {
  const constraints = requirePort<ConstraintsPort>(session, CONSTRAINTS_PORT);
  const actorId = one(args, 'as')?.trim();
  const ctx = session.newContext(actorId ? { actorId } : {});
  if (sub === 'list') {
    const name = one(args, 'name')?.trim();
    const list = await constraints.listConstraintSets(ctx, name);
    const active = name ? await constraints.getActiveConstraintSet(ctx, name) : await constraints.listActiveConstraintSets(ctx);
    if (args.switches.has('json')) return json({ constraintSets: list, active: active ?? null });
    return {
      exitCode: 0,
      stdout:
        list.length === 0
          ? 'No constraint sets recorded.'
          : list.map((c) => `${c.id}  name=${c.name}  v${c.version}  entries=${c.entries.length}`).join('\n'),
    };
  }
  if (sub === 'register') {
    const filePath = one(args, 'file')?.trim();
    if (!filePath) {
      throw new Error('Usage: neusym constraints register <dir> --file <spec.json|yaml> [--name n] [--domain d] [--activate] [--as actorId] [--json]');
    }
    const raw = readConfigFile<Record<string, unknown>>(resolve(filePath));
    const name = one(args, 'name')?.trim() ?? (typeof raw.name === 'string' ? raw.name.trim() : '');
    const domain = one(args, 'domain')?.trim() ?? (typeof raw.domain === 'string' ? raw.domain.trim() : undefined);
    const entries = Array.isArray(raw.entries) ? (raw.entries as readonly ConstraintEntry[]) : undefined;
    if (!name || !entries || entries.length === 0) {
      throw new Error('Constraint set registration requires a non-empty name and entries array.');
    }
    if (args.switches.has('activate')) refuseDirectActivation(session);
    const created = await constraints.registerConstraintSet(ctx, {
      name,
      ...(domain ? { domain } : {}),
      entries,
    });
    const active = args.switches.has('activate')
      ? await constraints.setActiveConstraintSet(ctx, { constraintSetVersionId: created.id })
      : undefined;
    await session.flushEvents();
    if (args.switches.has('json')) return json({ constraintSet: created, ...(active ? { active } : {}) });
    return { exitCode: 0, stdout: `constraint-set ${created.id} (${created.entries.length} entries)${active ? ' [active]' : ''}` };
  }
  if (sub === 'activate') {
    const [versionId, ...extra] = args.positionals;
    if (!versionId || extra.length > 0) {
      throw new Error('Usage: neusym constraints activate <dir> <constraintSetVersionId> [--release id] [--as actorId] [--json]');
    }
    refuseDirectActivation(session);
    const releaseId = one(args, 'release')?.trim();
    const active = await constraints.setActiveConstraintSet(ctx, {
      constraintSetVersionId: versionId,
      ...(releaseId ? { releaseId } : {}),
    });
    await session.flushEvents();
    if (args.switches.has('json')) return json(active);
    return { exitCode: 0, stdout: `active constraint-set ${active.name} -> ${active.constraintSetVersionId}` };
  }
  throw new Error('Usage: neusym constraints list|register|activate <dir> ...');
}
