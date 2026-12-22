// What a person decides or controls: `neusym waiting`, `approve`, `reject`, `reconcile`, `audit`,
// `memory`, `kill-switch`, `retention`, `grants`, `budget`, `reviews` and `reversibility`.

import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { APPROVALS_PORT, EVENT_APPROVAL_DECIDED, type ApprovalRecord, type ApprovalsPort } from '@neusym/contract-approvals';
import {
  AUDIT_PORT,
  parseAuditWitnessPayload,
  type AuditAnchor,
  type AuditPort,
} from '@neusym/contract-audit';
import { BUDGET_PORT, type BudgetLimits, type BudgetPort } from '@neusym/contract-budget';
import { CHOICES_PORT, type ChoiceRecord, type ChoicesPort, type ChoiceStatus } from '@neusym/contract-choices';
import {
  REVERSIBILITY_PORT,
  type ReversibilityPort,
  type ReversibilityEvidenceScope,
  type ReversibilityRule,
  type UndoTier,
} from '@neusym/contract-reversibility';
import {
  REVIEW_PORT,
  type ReviewPort,
  type ReviewStatus,
  type ReviewSubjectKind,
} from '@neusym/contract-review';
import { GRANTS_PORT, type GrantStatus, type GrantsPort } from '@neusym/contract-grants';
import {
  MEMORY_PORT,
  type MemoryClaimKind,
  type MemoryClaimRecord,
  type MemoryClaimStatus,
  type MemoryPort,
} from '@neusym/contract-memory';
import { OPERATIONS_PORT, type OperationRecord, type OperationsPort } from '@neusym/contract-operations';
import { TOOLS_PORT, type ToolsPort } from '@neusym/contract-tools';
import { WORKERS_PORT, type WorkersPort } from '@neusym/contract-workers';
import { readConfigFile } from '@neusym/loader';
import type { ActionEffectKind } from '@neusym/sdk';
import {
  isRetentionTarget,
  pruneRetention,
  RETENTION_TARGETS,
  RetentionTargetUnavailableError,
  type RetentionPruneResult,
  type RetentionTarget,
} from '@neusym/operator';
import { renderDeliveryFailures } from '../render.js';
import type { WorkspaceSession } from '../session.js';
import { collectCliWaiting, renderWaiting } from '../waiting.js';
import {
  type CommandResult,
  type ParsedArgs,
  one,
  all,
  positiveInt,
  requirePort,
  json,
  decider,
} from './common.js';

/** `neusym waiting <dir> [--json]`: unified view of pending approvals, unresolved operations, and delivery failures. */
export async function showWaiting(session: WorkspaceSession, args: ParsedArgs): Promise<CommandResult> {
  const snapshot = await collectCliWaiting(session);
  return args.switches.has('json') ? json(snapshot) : { exitCode: 0, stdout: renderWaiting(snapshot) };
}

function renderApproval(approval: ApprovalRecord, hasWorkers: boolean): string {
  return [
    `approval ${approval.id}: ${approval.status} by ${approval.decidedBy ?? '?'}${approval.decidedByRule !== undefined ? ' (a decision rule)' : ''} · tool=${approval.toolName}` +
      (approval.taskId !== undefined ? ` · task=${approval.taskId}` : ''),
    ...(approval.grantId !== undefined ? [`grant ${approval.grantId} (single use, for exactly the approved call)`] : []),
    ...(approval.taskId !== undefined
      ? [
          hasWorkers
            ? `the task waiting on it is woken; neusym work <dir> runs it on`
            : `the task waiting on it is woken; neusym run <dir> --resume ${approval.taskId} runs it on`,
        ]
      : []),
  ].join('\n');
}

/**
 * `neusym approve <dir> <approvalId> --as <actorId> [--reason text] [--target-state hash] [--json]` and
 * `neusym reject <dir> <approvalId> --as <actorId> [--reason text] [--json]`: decides a pending request.
 * The decision wakes the task waiting on it (its events are delivered before this returns).
 */
export async function decideApproval(
  session: WorkspaceSession,
  decision: 'approved' | 'rejected',
  args: ParsedArgs
): Promise<CommandResult> {
  const verb = decision === 'approved' ? 'approve' : 'reject';
  const usage = `Usage: neusym ${verb} <dir> <approvalId> --as <actorId> [--reason text]${decision === 'approved' ? ' [--target-state hash]' : ''} [--json]`;
  const approvals = requirePort<ApprovalsPort>(session, APPROVALS_PORT);
  const [approvalId, ...extra] = args.positionals;
  if (approvalId === undefined || extra.length > 0) throw new Error(usage);
  const ctx = session.newContext({ actorId: decider(args, usage) });
  const reason = one(args, 'reason');
  const targetState = one(args, 'target-state');
  // An approval bound to the state of what its call would change is approved for a state the
  // person saw: show the current one and its hash, and let them pass the hash back. A hash passed
  // back must still be the current state's (when it can be read here): a state that moved since
  // the person checked it is shown again instead of being approved unseen.
  const pending = decision === 'approved' ? await approvals.getApproval(ctx, approvalId) : undefined;
  if (pending?.status === 'pending' && pending.targetStateHash !== undefined && targetState !== undefined) {
    const reading = await session.port<ToolsPort>(TOOLS_PORT)?.readTargetState?.(ctx, pending.toolName, { ...pending.args });
    if (reading !== undefined && reading.hash !== targetState) {
      throw new Error(
        `The state you checked (${targetState.slice(0, 12)}) is not the current state of what ${pending.toolName} would change (${reading.hash.slice(0, 12)}). ` +
          `Run neusym approve <dir> ${approvalId} --as <actorId> without --target-state to see it.`
      );
    }
  }
  if (decision === 'approved' && targetState === undefined) {
    if (pending?.targetStateHash !== undefined) {
      const reading = await session.port<ToolsPort>(TOOLS_PORT)?.readTargetState?.(ctx, pending.toolName, { ...pending.args });
      throw new Error(
        reading
          ? `Approval ${approvalId} is bound to the state of what ${pending.toolName} would change. Its current state is:\n` +
              `${JSON.stringify(reading.state, null, 2)}\n` +
              (reading.hash !== pending.targetStateHash ? 'It changed since the request was made, so this request can no longer be approved.\n' : '') +
              `To approve this state: neusym approve <dir> ${approvalId} --as <actorId> --target-state ${reading.hash}`
          : `Approval ${approvalId} is bound to the state of what ${pending.toolName} would change, which cannot be read here: pass --target-state with the hash of the state you checked.`
      );
    }
  }
  const approval = await approvals.decideApproval(ctx, approvalId, {
    decision,
    ...(reason !== undefined ? { reason } : {}),
    ...(targetState !== undefined ? { currentTargetStateHash: targetState } : {}),
  });
  const deliveryFailures = (await session.flushEvents()).failures ?? [];
  if (args.switches.has('json')) return json({ approval, deliveryFailures });
  const hasWorkers = session.port<WorkersPort>(WORKERS_PORT) !== undefined;
  return { exitCode: 0, stdout: [renderApproval(approval, hasWorkers), ...renderDeliveryFailures(deliveryFailures)].join('\n') };
}

function renderOperation(operation: OperationRecord): string {
  return [
    `operation ${operation.opKey}: ${operation.status} by ${operation.reconciledBy ?? '?'} · tool=${operation.toolName}` +
      (operation.taskId !== undefined ? ` · task=${operation.taskId}` : ''),
    ...(operation.reconciledNote !== undefined ? [`note: ${operation.reconciledNote}`] : []),
  ].join('\n');
}

/**
 * `neusym reconcile <dir> <opKey> <confirmed|rejected> --as <actorId> [--note text] [--error-code c] [--json]`:
 * records what happened to an operation whose outcome is unknown (or that never got past PREPARED),
 * after someone checked the external system. A task held in `reconciling` goes back to the queue once
 * none of its operations is unresolved.
 */
export async function reconcileOperation(session: WorkspaceSession, args: ParsedArgs): Promise<CommandResult> {
  const usage =
    'Usage: neusym reconcile <dir> (<opKey> <confirmed|rejected> | --sweep [--limit N]) --as <actorId> [--note text] [--error-code c] [--json]';
  const operations = requirePort<OperationsPort>(session, OPERATIONS_PORT);
  if (args.switches.has('sweep')) {
    if (!operations.sweepUnknown) throw new Error(`Port "${OPERATIONS_PORT}" does not support sweepUnknown.`);
    const ctx = session.newContext({ actorId: decider(args, usage) });
    const rawLimit = one(args, 'limit');
    const limit = rawLimit !== undefined ? Number(rawLimit) : undefined;
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) {
      throw new Error('--limit must be a positive integer.');
    }
    const summary = await operations.sweepUnknown(ctx, limit !== undefined ? { limit } : undefined);
    const deliveryFailures = (await session.flushEvents()).failures ?? [];
    if (args.switches.has('json')) return json({ ...summary, deliveryFailures });
    return {
      exitCode: 0,
      stdout: [
        `sweepUnknown: scanned=${summary.scanned} confirmed=${summary.confirmed} rejected=${summary.rejected} pending=${summary.pending} escalated=${summary.escalated}`,
        ...renderDeliveryFailures(deliveryFailures),
      ].join('\n'),
    };
  }
  const [opKey, outcome, ...extra] = args.positionals;
  if (opKey === undefined || (outcome !== 'confirmed' && outcome !== 'rejected') || extra.length > 0) throw new Error(usage);
  const ctx = session.newContext({ actorId: decider(args, usage) });
  const note = one(args, 'note');
  const errorCode = one(args, 'error-code');
  if (errorCode !== undefined && outcome !== 'rejected') throw new Error('--error-code describes a rejected operation only.');
  const operation = await operations.reconcileOperation(ctx, opKey, {
    status: outcome === 'confirmed' ? 'CONFIRMED' : 'REJECTED',
    ...(note !== undefined ? { note } : {}),
    ...(errorCode !== undefined ? { errorCode } : {}),
  });
  const deliveryFailures = (await session.flushEvents()).failures ?? [];
  if (args.switches.has('json')) return json({ operation, deliveryFailures });
  return { exitCode: 0, stdout: [renderOperation(operation), ...renderDeliveryFailures(deliveryFailures)].join('\n') };
}

/**
 * `neusym audit anchor <dir> [--json]` prints the head of the tenant's audit chain as an anchor to keep
 * somewhere the store's writers cannot reach. `neusym audit verify <dir> [--anchor <seq>:<hash>]...
 * [--json]` verifies the chain, and that it still holds every anchor given (review #95): a rewrite
 * that recomputed every hash and the head inside the store still fails against an anchor kept outside.
 * Exit code 1 when the chain does not verify.
 */
export async function auditCommand(session: WorkspaceSession, sub: string | undefined, args: ParsedArgs): Promise<CommandResult> {
  const audit = requirePort<AuditPort>(session, AUDIT_PORT);
  const ctx = session.newContext();
  if (sub === 'anchor') {
    const anchor = await audit.getAnchor(ctx);
    if (args.switches.has('json')) return json({ anchor: anchor ?? null });
    return {
      exitCode: 0,
      stdout: anchor
        ? `anchor ${anchor.seq}:${anchor.hash} (tenant ${anchor.tenantId})\nkeep it outside this workspace; neusym audit verify <dir> --anchor ${anchor.seq}:${anchor.hash} checks the chain still holds it`
        : `The audit chain of tenant ${ctx.tenantId} is empty: nothing to anchor yet.`,
    };
  }
  if (sub === 'witness') {
    if (!audit.anchorWitness) throw new Error(`Port "${AUDIT_PORT}" does not support anchorWitness.`);
    const witness = await audit.anchorWitness(ctx);
    const outPath = one(args, 'out');
    if (witness && outPath) {
      writeFileSync(resolve(outPath), witness.payload + '\n', 'utf8');
    }
    if (args.switches.has('json')) return json({ witness: witness ?? null });
    return {
      exitCode: 0,
      stdout: witness
        ? `witness ${witness.payload}` + (witness.blobSha256 ? ` (blob sha256:${witness.blobSha256})` : '')
        : `The audit chain of tenant ${ctx.tenantId} is empty: nothing to witness yet.`,
    };
  }
  if (sub === 'decisions') {
    // Approval decisions on the record: who decided each, a person or a decision rule (`rule:<id>`).
    const ruleFilter = one(args, 'rule');
    const entries = (await audit.listEntries(ctx, { eventType: EVENT_APPROVAL_DECIDED }))
      .filter((e) => {
        const by = typeof e.payloadSummary.decidedBy === 'string' ? e.payloadSummary.decidedBy : undefined;
        return ruleFilter === undefined || by === `rule:${ruleFilter}`;
      })
      .map((e) => ({
        seq: e.seq,
        approvalId: e.payloadSummary.approvalId,
        toolName: e.payloadSummary.toolName,
        decision: e.payloadSummary.decision,
        decidedBy: e.payloadSummary.decidedBy,
        byRule: typeof e.payloadSummary.decidedBy === 'string' && e.payloadSummary.decidedBy.startsWith('rule:'),
        recordedAt: e.recordedAt,
      }));
    if (args.switches.has('json')) return json({ decisions: entries });
    return {
      exitCode: 0,
      stdout:
        entries.length === 0
          ? `No approval decisions in the audit chain of tenant ${ctx.tenantId}${ruleFilter !== undefined ? ` by rule "${ruleFilter}"` : ''}.`
          : entries
              .map((d) => `#${d.seq}  ${String(d.approvalId)}  ${String(d.decision)}  tool=${String(d.toolName)}  by ${String(d.decidedBy ?? '?')}${d.byRule ? ' (a decision rule)' : ''}  ${d.recordedAt}`)
              .join('\n'),
    };
  }
  if (sub === 'verify') {
    const anchors: AuditAnchor[] = all(args, 'anchor').map((raw) => {
      const match = /^([1-9]\d{0,15}):([0-9a-f]{64})$/.exec(raw);
      if (!match) throw new Error(`--anchor is "<seq>:<64 hex digits>", got "${raw}".`);
      return { tenantId: ctx.tenantId, seq: Number(match[1]), hash: match[2]! };
    });
    for (const witnessPath of all(args, 'witness')) {
      const rawText = readFileSync(resolve(witnessPath), 'utf8');
      anchors.push(parseAuditWitnessPayload(rawText));
    }
    const verification = await audit.verifyChain(ctx, anchors.length > 0 ? { anchors } : undefined);
    const exitCode = verification.valid ? 0 : 1;
    if (args.switches.has('json')) return { ...json({ verification, auditChainVerified: verification.valid }), exitCode };
    return {
      exitCode,
      stdout: verification.valid
        ? `audit chain ok: ${verification.count} entr${verification.count === 1 ? 'y' : 'ies'}` +
          (anchors.length > 0 ? `, holds ${anchors.length} anchor(s)` : ' (no anchor given: a rewrite of the whole chain would not show)')
        : `audit chain BROKEN at seq ${verification.brokenAtSeq ?? '?'}: ${verification.reason ?? 'invalid'}`,
    };
  }
  throw new Error(
    'Usage: neusym audit anchor|witness <dir> [--out <file>] [--json] | neusym audit verify <dir> [--anchor <seq>:<hash>]... [--witness <file>]... [--json] | neusym audit decisions <dir> [--rule <id>] [--json]'
  );
}

const MEMORY_KINDS: readonly MemoryClaimKind[] = ['fact', 'episode', 'preference'];
const MEMORY_STATUSES: readonly MemoryClaimStatus[] = ['candidate', 'verified', 'invalidated'];

function renderMemoryClaimLine(c: MemoryClaimRecord): string {
  const title = c.title ? ` "${c.title}"` : '';
  return `${c.id}  [${c.status}]  ${c.kind}/${c.scope}${title}  source=${c.source}`;
}

/** `neusym memory claims|verify|invalidate|export <dir> ...` */
export async function memoryCommand(
  session: WorkspaceSession,
  sub: string | undefined,
  args: ParsedArgs
): Promise<CommandResult> {
  const memory = requirePort<MemoryPort>(session, MEMORY_PORT);
  if (sub === 'claims') {
    const query = one(args, 'query');
    const sourceId = one(args, 'source');
    const limit = positiveInt(args, 'limit');
    const kinds = all(args, 'kind');
    for (const k of kinds) {
      if (!MEMORY_KINDS.includes(k as MemoryClaimKind)) {
        throw new Error(`--kind must be one of ${MEMORY_KINDS.join(', ')}, got "${k}".`);
      }
    }
    const statuses = all(args, 'status');
    for (const s of statuses) {
      if (!MEMORY_STATUSES.includes(s as MemoryClaimStatus)) {
        throw new Error(`--status must be one of ${MEMORY_STATUSES.join(', ')}, got "${s}".`);
      }
    }
    const actorId = one(args, 'as')?.trim();
    const ctx = session.newContext(actorId ? { actorId } : {});
    const claims = await memory.queryClaims(ctx, {
      ...(query !== undefined ? { query } : {}),
      ...(kinds.length > 0 ? { kinds: kinds as MemoryClaimKind[] } : {}),
      ...(statuses.length > 0 ? { statuses: statuses as MemoryClaimStatus[] } : {}),
      ...(sourceId !== undefined ? { sourceId } : {}),
      ...(limit !== undefined ? { limit } : {}),
    });
    if (args.switches.has('json')) return json(claims);
    return {
      exitCode: 0,
      stdout: claims.length === 0 ? 'No memory claims found.' : claims.map(renderMemoryClaimLine).join('\n'),
    };
  }
  if (sub === 'verify') {
    const usage = 'Usage: neusym memory verify <dir> <claimId> --as <actorId> [--json]';
    const [claimId, ...extra] = args.positionals;
    if (claimId === undefined || extra.length > 0) throw new Error(usage);
    const ctx = session.newContext({ actorId: decider(args, usage) });
    const claim = await memory.verifyClaim(ctx, claimId);
    const deliveryFailures = (await session.flushEvents()).failures ?? [];
    if (args.switches.has('json')) return json({ claim, deliveryFailures });
    return {
      exitCode: 0,
      stdout: [renderMemoryClaimLine(claim), ...renderDeliveryFailures(deliveryFailures)].join('\n'),
    };
  }
  if (sub === 'invalidate') {
    const usage = 'Usage: neusym memory invalidate <dir> <claimId> --as <actorId> [--reason text] [--json]';
    const [claimId, ...extra] = args.positionals;
    if (claimId === undefined || extra.length > 0) throw new Error(usage);
    const ctx = session.newContext({ actorId: decider(args, usage) });
    const reason = one(args, 'reason');
    const claim = await memory.invalidateClaim(ctx, claimId, reason);
    const deliveryFailures = (await session.flushEvents()).failures ?? [];
    if (args.switches.has('json')) return json({ claim, deliveryFailures });
    return {
      exitCode: 0,
      stdout: [renderMemoryClaimLine(claim), ...renderDeliveryFailures(deliveryFailures)].join('\n'),
    };
  }
  if (sub === 'export') {
    const actorId = one(args, 'as')?.trim();
    const ctx = session.newContext(actorId ? { actorId } : {});
    const markdown = await memory.exportAuditMarkdown(ctx);
    return args.switches.has('json') ? json({ markdown }) : { exitCode: 0, stdout: markdown };
  }
  throw new Error('Usage: neusym memory claims|verify|invalidate|export <dir> ...');
}

/** `neusym kill-switch status|on|off <dir> ...` */
export async function killSwitchCommand(
  session: WorkspaceSession,
  sub: string | undefined,
  args: ParsedArgs
): Promise<CommandResult> {
  const budget = requirePort<BudgetPort>(session, BUDGET_PORT);
  if (sub === 'status') {
    const enabled = await budget.isKillSwitchEnabled(session.newContext());
    if (args.switches.has('json')) return json({ tenantId: session.tenantId, enabled });
    return {
      exitCode: 0,
      stdout: `kill-switch (${session.tenantId}): ${enabled ? 'ENABLED' : 'disabled'}`,
    };
  }
  if (sub === 'on' || sub === 'off') {
    const usage = `Usage: neusym kill-switch ${sub} <dir> --as <actorId> [--reason text] [--json]`;
    if (args.positionals.length > 0) throw new Error(usage);
    const ctx = session.newContext({ actorId: decider(args, usage) });
    const enabled = sub === 'on';
    const reason = one(args, 'reason');
    await budget.setKillSwitch(ctx, enabled, reason);
    const deliveryFailures = (await session.flushEvents()).failures ?? [];
    if (args.switches.has('json')) return json({ tenantId: session.tenantId, enabled, ...(reason ? { reason } : {}), deliveryFailures });
    return {
      exitCode: 0,
      stdout: [
        `kill-switch (${session.tenantId}): ${enabled ? 'ENABLED' : 'disabled'}${reason ? ` · reason=${reason}` : ''}`,
        ...renderDeliveryFailures(deliveryFailures),
      ].join('\n'),
    };
  }
  throw new Error('Usage: neusym kill-switch status|on|off <dir> ...');
}

const DAY_MS = 24 * 60 * 60 * 1000;

export async function retentionCommand(
  session: WorkspaceSession,
  sub: string | undefined,
  args: ParsedArgs
): Promise<CommandResult> {
  if (sub !== 'prune') {
    throw new Error(`Unknown retention subcommand "${sub ?? ''}". Expected: prune.`);
  }
  const daysRaw = one(args, 'days');
  const beforeRaw = one(args, 'before');
  if (daysRaw !== undefined && beforeRaw !== undefined) {
    throw new Error('Pass either --days or --before, not both.');
  }
  if (daysRaw === undefined && beforeRaw === undefined) {
    throw new Error('retention prune requires --days <n> or --before <iso>.');
  }
  const ctx = session.newContext();
  let beforeIso: string;
  if (beforeRaw !== undefined) {
    const parsed = Date.parse(beforeRaw);
    if (!Number.isFinite(parsed)) {
      throw new Error(`Invalid --before timestamp "${beforeRaw}".`);
    }
    beforeIso = new Date(parsed).toISOString();
  } else {
    const days = Number(daysRaw);
    if (!Number.isFinite(days) || days < 0) {
      throw new Error(`--days must be a non-negative finite number, got "${daysRaw}".`);
    }
    beforeIso = new Date(ctx.nowMs() - days * DAY_MS).toISOString();
  }

  const rawTargets = all(args, 'target')
    .flatMap((t) => t.split(','))
    .map((t) => t.trim())
    .filter((t) => t.length > 0);
  const targets: RetentionTarget[] = [];
  for (const t of rawTargets) {
    if (!isRetentionTarget(t)) {
      throw new Error(`--target must be one of ${RETENTION_TARGETS.join(', ')}, got "${t}".`);
    }
    targets.push(t);
  }
  let summary: RetentionPruneResult;
  try {
    summary = await pruneRetention(session.kernel, ctx, { beforeIso, ...(targets.length > 0 ? { targets } : {}) });
  } catch (err) {
    if (err instanceof RetentionTargetUnavailableError) {
      throw new Error(`This workspace cannot prune ${err.target}: ${err.message} Nothing was pruned.`);
    }
    throw err;
  }
  if (args.switches.has('json')) return json(summary);
  const lines = [`retention prune (${session.tenantId}) before ${beforeIso}:`];
  const { tasks, activity, feedback, evals, events } = summary;
  if (tasks) lines.push(`  tasks: removed=${tasks.removedTasks} runs=${tasks.removedRuns} kept=${tasks.keptTasks}`);
  if (activity) lines.push(`  activity: removed=${activity.removed} kept=${activity.kept}`);
  if (feedback) lines.push(`  feedback: removed=${feedback.removed} kept=${feedback.kept}`);
  if (evals) lines.push(`  evals: removed=${evals.removed} kept=${evals.kept}`);
  if (events) {
    lines.push(
      `  events: removed=${events.removed} kept=${events.kept}${events.upToSeq !== undefined ? ` upToSeq=${events.upToSeq}` : ''}`
    );
  }
  return { exitCode: 0, stdout: lines.join('\n') };
}

const VALID_CLI_EFFECTS: ReadonlySet<ActionEffectKind> = new Set(['read', 'draft', 'execute', 'commit']);
/** `neusym grants list|issue|revoke|seal|unseal <dir> ...` */
export async function grantsCommand(
  session: WorkspaceSession,
  sub: string | undefined,
  args: ParsedArgs
): Promise<CommandResult> {
  const grants = requirePort<GrantsPort>(session, GRANTS_PORT);
  if (sub === 'list') {
    const goalId = one(args, 'goal')?.trim();
    const status = one(args, 'status');
    if (
      status !== undefined &&
      status !== 'active' &&
      status !== 'revoked' &&
      status !== 'spent' &&
      status !== 'expired'
    ) {
      throw new Error('--status must be "active", "revoked", "spent", or "expired".');
    }
    const ctx = session.newContext();
    const list = await grants.listGrants(ctx, {
      ...(goalId ? { goalId } : {}),
      ...(status !== undefined ? { status: status as GrantStatus } : {}),
    });
    const standingSeals = args.switches.has('seals') && grants.listStandingSeals ? await grants.listStandingSeals(ctx) : undefined;
    if (args.switches.has('json')) {
      return json(standingSeals !== undefined ? { grants: list, standingSeals } : list);
    }
    const lines = list.map((g) => `${g.id}  [${g.status}]  tools=${g.tools.join(',')}  effects=${g.effects.join(',')}`);
    if (standingSeals) {
      for (const s of standingSeals) {
        lines.push(`seal:${s.id}  [${s.active ? 'active' : 'revoked'}]  workKind=${s.workKind}  tools=${s.tools.join(',')}`);
      }
    }
    return { exitCode: 0, stdout: lines.length === 0 ? 'No grants recorded.' : lines.join('\n') };
  }
  if (sub === 'issue') {
    const tools = all(args, 'tool').map((t) => t.trim()).filter(Boolean);
    if (tools.length === 0) {
      throw new Error('Usage: neusym grants issue <dir> --tool <name>... [--effect read|draft|execute|commit]... [--as actorId] [--json]');
    }
    const effectsRaw = all(args, 'effect');
    for (const e of effectsRaw) {
      if (!VALID_CLI_EFFECTS.has(e as ActionEffectKind)) {
        throw new Error(`--effect must be read, draft, execute, or commit, got "${e}".`);
      }
    }
    const actor = one(args, 'as')?.trim();
    const ctx = session.newContext(actor ? { actorId: actor } : {});
    const id = one(args, 'id')?.trim();
    const targetActorId = one(args, 'actor')?.trim();
    const goalId = one(args, 'goal')?.trim();
    const goalRevision = positiveInt(args, 'goal-revision');
    const taskId = one(args, 'task')?.trim();
    const opKey = one(args, 'op-key')?.trim();
    const paramsHash = one(args, 'params-hash')?.trim();
    const maxUses = positiveInt(args, 'max-uses');
    const policyVersion = one(args, 'policy-version')?.trim();
    const grant = await grants.issueGrant(ctx, {
      ...(id ? { id } : {}),
      ...(policyVersion ? { policyVersion } : {}),
      ...(targetActorId ? { actorId: targetActorId } : {}),
      ...(goalId ? { goalId } : {}),
      ...(goalRevision !== undefined ? { goalRevision } : {}),
      ...(taskId ? { taskId } : {}),
      ...(opKey ? { opKey } : {}),
      ...(paramsHash ? { paramsHash } : {}),
      tools,
      ...(effectsRaw.length > 0 ? { effects: effectsRaw as ActionEffectKind[] } : {}),
      ...(maxUses !== undefined ? { maxUses } : {}),
    });
    await session.flushEvents();
    if (args.switches.has('json')) return json(grant);
    return { exitCode: 0, stdout: `grant ${grant.id}: active · tools=${grant.tools.join(',')} · effects=${grant.effects.join(',')}` };
  }
  if (sub === 'revoke') {
    const usage = 'Usage: neusym grants revoke <dir> <grantId> --as <actorId> [--reason text] [--json]';
    const [grantId, ...extra] = args.positionals;
    if (!grantId || extra.length > 0) throw new Error(usage);
    const ctx = session.newContext({ actorId: decider(args, usage) });
    const reason = one(args, 'reason');
    const grant = await grants.revokeGrant(ctx, grantId, reason);
    await session.flushEvents();
    if (args.switches.has('json')) return json(grant);
    return { exitCode: 0, stdout: `grant ${grant.id}: ${grant.status}` };
  }
  if (sub === 'seal') {
    const workKind = one(args, 'work-kind')?.trim();
    const tools = all(args, 'tool').map((t) => t.trim()).filter(Boolean);
    if (!workKind || tools.length === 0) {
      throw new Error('Usage: neusym grants seal <dir> --work-kind <label> --tool <name>... [--effect read|draft|execute]... [--id id] [--as actorId] [--json]');
    }
    const effectsRaw = all(args, 'effect');
    for (const e of effectsRaw) {
      if (!VALID_CLI_EFFECTS.has(e as ActionEffectKind)) {
        throw new Error(`--effect must be read, draft, or execute, got "${e}".`);
      }
    }
    const actor = one(args, 'as')?.trim();
    const ctx = session.newContext(actor ? { actorId: actor } : {});
    const id = one(args, 'id')?.trim();
    const policyVersion = one(args, 'policy-version')?.trim();
    const seal = await grants.issueStandingSeal(ctx, {
      ...(id ? { id } : {}),
      workKind,
      ...(policyVersion ? { policyVersion } : {}),
      tools,
      ...(effectsRaw.length > 0 ? { effects: effectsRaw as ActionEffectKind[] } : {}),
    });
    await session.flushEvents();
    if (args.switches.has('json')) return json(seal);
    return { exitCode: 0, stdout: `standing seal ${seal.id}: active · workKind=${seal.workKind} · tools=${seal.tools.join(',')}` };
  }
  if (sub === 'unseal') {
    const usage = 'Usage: neusym grants unseal <dir> <sealId> --as <actorId> [--json]';
    const [sealId, ...extra] = args.positionals;
    if (!sealId || extra.length > 0) throw new Error(usage);
    const ctx = session.newContext({ actorId: decider(args, usage) });
    const seal = await grants.revokeStandingSeal(ctx, sealId);
    await session.flushEvents();
    if (args.switches.has('json')) return json(seal);
    return { exitCode: 0, stdout: `standing seal ${seal.id}: revoked` };
  }
  throw new Error('Usage: neusym grants list|issue|revoke|seal|unseal <dir> ...');
}

/** `neusym budget status|set <dir> ...` */
export async function budgetCommand(
  session: WorkspaceSession,
  sub: string | undefined,
  args: ParsedArgs
): Promise<CommandResult> {
  const budget = requirePort<BudgetPort>(session, BUDGET_PORT);
  const scopeId = one(args, 'scope')?.trim() || args.positionals[0]?.trim();
  if (sub === 'status') {
    if (!scopeId) throw new Error('Usage: neusym budget status <dir> --scope <scopeId> [--json]');
    const ledger = await budget.getScopeBudget(session.newContext(), scopeId);
    if (!ledger) return { exitCode: 1, stdout: `No budget scope "${scopeId}".` };
    if (args.switches.has('json')) return json(ledger);
    return {
      exitCode: 0,
      stdout: `budget ${ledger.scopeId}: usedSteps=${ledger.usedSteps} usedActions=${ledger.usedActions} usedTokens=${ledger.usedTokens} usedCostUsd=${ledger.usedCostUsd.toFixed(4)}`,
    };
  }
  if (sub === 'set') {
    if (!scopeId) {
      throw new Error(
        'Usage: neusym budget set <dir> --scope <scopeId> [--max-cost usd] [--max-tokens n] [--max-steps n] [--max-actions n] [--max-duration-ms ms] [--as actorId] [--json]'
      );
    }
    const limits: BudgetLimits = {};
    const costRaw = one(args, 'max-cost');
    if (costRaw !== undefined) {
      const n = Number(costRaw);
      if (!Number.isFinite(n) || n < 0) throw new Error(`--max-cost must be a non-negative number, got "${costRaw}".`);
      limits.maxCostUsd = n;
    }
    for (const [flag, key] of [
      ['max-tokens', 'maxTokens'],
      ['max-steps', 'maxSteps'],
      ['max-actions', 'maxActions'],
    ] as const) {
      const raw = one(args, flag);
      if (raw !== undefined) {
        const n = Number(raw);
        if (!Number.isInteger(n) || n < 0) throw new Error(`--${flag} must be a non-negative integer, got "${raw}".`);
        limits[key] = n;
      }
    }
    const durRaw = one(args, 'max-duration-ms');
    if (durRaw !== undefined) {
      const n = Number(durRaw);
      if (!Number.isInteger(n) || n < 1) throw new Error(`--max-duration-ms must be a positive integer, got "${durRaw}".`);
      limits.maxDurationMs = n;
    }
    // setScopeBudget replaces every limit: with none given the scope would become unlimited.
    if (Object.keys(limits).length === 0) {
      throw new Error(
        'neusym budget set needs at least one of --max-cost, --max-tokens, --max-steps, --max-actions or --max-duration-ms.'
      );
    }
    const actor = one(args, 'as')?.trim();
    const ctx = session.newContext(actor ? { actorId: actor } : {});
    const ledger = await budget.setScopeBudget(ctx, scopeId, limits);
    await session.flushEvents();
    if (args.switches.has('json')) return json(ledger);
    return { exitCode: 0, stdout: `budget ${ledger.scopeId}: limits=${JSON.stringify(ledger.limits)}` };
  }
  throw new Error('Usage: neusym budget status|set <dir> ...');
}

/** `neusym reviews list|request|resolve <dir> ...` */
export async function reviewsCommand(
  session: WorkspaceSession,
  sub: string | undefined,
  args: ParsedArgs
): Promise<CommandResult> {
  const review = requirePort<ReviewPort>(session, REVIEW_PORT);
  const actorId = one(args, 'as')?.trim();
  const ctx = session.newContext(actorId ? { actorId } : {});
  if (sub === 'list') {
    const status = one(args, 'status')?.trim();
    const subjectId = one(args, 'subject')?.trim();
    if (status !== undefined && status !== 'pending' && status !== 'approved' && status !== 'rejected' && status !== 'disagreed') {
      throw new Error('--status must be pending, approved, rejected, or disagreed.');
    }
    const list = await review.listReviews(ctx, {
      ...(status !== undefined ? { status: status as ReviewStatus } : {}),
      ...(subjectId ? { subjectId } : {}),
    });
    if (args.switches.has('json')) return json(list);
    return {
      exitCode: 0,
      stdout:
        list.length === 0
          ? 'No reviews recorded.'
          : list.map((r) => `${r.id}  [${r.status}]  ${r.subjectKind}:${r.subjectId}  reviewers=${r.reviewerCount}`).join('\n'),
    };
  }
  if (sub === 'request') {
    const subjectKind = one(args, 'subject-kind')?.trim();
    const subjectId = one(args, 'subject-id')?.trim();
    if (
      (subjectKind !== 'task' && subjectKind !== 'action' && subjectKind !== 'artifact') ||
      !subjectId
    ) {
      throw new Error(
        'Usage: neusym reviews request <dir> --subject-kind task|action|artifact --subject-id <id> [--artifact id]... [--evidence id]... [--args json|@path] [--args-hash sha256] [--instructions text] [--reviewers n] [--arbiter actorId] [--as actorId] [--json]'
      );
    }
    const artifactIds = args.values.get('artifact') ?? [];
    const evidenceArtifactIds = args.values.get('evidence') ?? [];
    const rawArgs = one(args, 'args');
    let callArgs: Readonly<Record<string, unknown>> | undefined;
    if (rawArgs !== undefined) {
      const trimmed = rawArgs.trim();
      const parsed: unknown = trimmed.startsWith('@')
        ? readConfigFile(resolve(trimmed.slice(1)))
        : (() => {
            try {
              return JSON.parse(trimmed);
            } catch {
              throw new Error('--args must be a valid JSON object or @<path.json|yaml>.');
            }
          })();
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('--args must evaluate to a plain object.');
      }
      callArgs = parsed as Readonly<Record<string, unknown>>;
    }
    const argsHash = one(args, 'args-hash')?.trim();
    const instructions = one(args, 'instructions');
    const reviewerCount = positiveInt(args, 'reviewers');
    const arbiterId = one(args, 'arbiter')?.trim();
    const created = await review.requestReview(ctx, {
      subjectKind: subjectKind as ReviewSubjectKind,
      subjectId,
      ...(artifactIds.length > 0 ? { artifactIds } : {}),
      ...(evidenceArtifactIds.length > 0 ? { evidenceArtifactIds } : {}),
      ...(callArgs !== undefined ? { args: callArgs } : {}),
      ...(argsHash ? { argsHash } : {}),
      ...(instructions !== undefined ? { instructions } : {}),
      ...(reviewerCount !== undefined ? { reviewerCount } : {}),
      ...(arbiterId ? { arbiterId } : {}),
    });
    await session.flushEvents();
    if (args.switches.has('json')) return json(created);
    return { exitCode: 0, stdout: `review ${created.id} [${created.status}] ${created.subjectKind}:${created.subjectId}` };
  }
  if (sub === 'resolve') {
    const usage = 'Usage: neusym reviews resolve <dir> <reviewId> --decision approved|rejected --as <actorId> [--note text] [--json]';
    const [reviewId, ...extra] = args.positionals;
    const decision = one(args, 'decision')?.trim();
    if (!reviewId || extra.length > 0 || (decision !== 'approved' && decision !== 'rejected')) {
      throw new Error(usage);
    }
    const resolveCtx = session.newContext({ actorId: decider(args, usage) });
    const note = one(args, 'note');
    const resolved = await review.resolveDisagreement(resolveCtx, reviewId, {
      decision,
      ...(note !== undefined ? { note } : {}),
    });
    await session.flushEvents();
    if (args.switches.has('json')) return json(resolved);
    return { exitCode: 0, stdout: `review ${resolved.id} [${resolved.status}]` };
  }
  throw new Error('Usage: neusym reviews list|request|resolve <dir> ...');
}

/** One choice for a person: the question, each option (the recommended one marked), and the answer. */
function renderChoice(c: ChoiceRecord): string {
  const lines = [
    `${c.id}  [${c.status}]${c.authorKind === 'agent' ? '  (written by an agent)' : ''}`,
    `  ${c.question}`,
    ...c.options.map(
      (o) =>
        `  - ${o.id}: ${o.label}${o.id === c.recommendedOptionId ? '  (recommended)' : ''}${o.id === c.defaultOptionId ? '  (default)' : ''}${o.description ? `\n      ${o.description}` : ''}`
    ),
  ];
  if (c.deadlineAtMs !== undefined && c.status === 'pending') lines.push(`  waits until ${new Date(c.deadlineAtMs).toISOString()}`);
  if (c.status === 'answered') {
    lines.push(`  answer: ${c.chosenOptionId}${c.usedDefault ? ' (the default, nobody answered)' : ` by ${c.answeredBy}`}`);
  }
  return lines.join('\n');
}

/** `neusym choices list|show|answer <dir> ...` */
export async function choicesCommand(
  session: WorkspaceSession,
  sub: string | undefined,
  args: ParsedArgs
): Promise<CommandResult> {
  const choices = requirePort<ChoicesPort>(session, CHOICES_PORT);
  if (sub === 'list') {
    const status = one(args, 'status')?.trim();
    if (status !== undefined && status !== 'pending' && status !== 'answered' && status !== 'expired' && status !== 'cancelled') {
      throw new Error('--status must be pending, answered, expired, or cancelled.');
    }
    const taskId = one(args, 'task')?.trim();
    const goalId = one(args, 'goal')?.trim();
    const list = await choices.listChoices(session.newContext({}), {
      ...(status !== undefined ? { status: status as ChoiceStatus } : {}),
      ...(taskId ? { taskId } : {}),
      ...(goalId ? { goalId } : {}),
    });
    if (args.switches.has('json')) return json(list);
    return {
      exitCode: 0,
      stdout:
        list.length === 0
          ? 'No choices recorded.'
          : list.map((c) => `${c.id}  [${c.status}]  ${c.options.length} options${c.chosenOptionId ? `  -> ${c.chosenOptionId}` : ''}`).join('\n'),
    };
  }
  if (sub === 'show') {
    const [choiceId, ...extra] = args.positionals;
    if (!choiceId || extra.length > 0) throw new Error('Usage: neusym choices show <dir> <choiceId> [--json]');
    const found = await choices.getChoice(session.newContext({}), choiceId);
    if (!found) throw new Error(`Choice "${choiceId}" was not found.`);
    if (args.switches.has('json')) return json(found);
    return { exitCode: 0, stdout: renderChoice(found) };
  }
  if (sub === 'answer') {
    const usage = 'Usage: neusym choices answer <dir> <choiceId> --option <optionId> --as <actorId> [--note text] [--json]';
    const [choiceId, ...extra] = args.positionals;
    const optionId = one(args, 'option')?.trim();
    if (!choiceId || extra.length > 0 || !optionId) throw new Error(usage);
    // The answer is the --as actor's own, as with approvals.
    const ctx = session.newContext({ actorId: decider(args, usage) });
    const note = one(args, 'note');
    const answered = await choices.answerChoice(ctx, choiceId, { optionId, ...(note !== undefined ? { note } : {}) });
    await session.flushEvents();
    if (args.switches.has('json')) return json(answered);
    return { exitCode: 0, stdout: `choice ${answered.id} [${answered.status}] -> ${answered.chosenOptionId}` };
  }
  throw new Error('Usage: neusym choices list|show|answer <dir> ...');
}

/** `neusym reversibility list|upsert <dir> ...` */
export async function reversibilityCommand(
  session: WorkspaceSession,
  sub: string | undefined,
  args: ParsedArgs
): Promise<CommandResult> {
  const rev = requirePort<ReversibilityPort>(session, REVERSIBILITY_PORT);
  const actorId = one(args, 'as')?.trim();
  const ctx = session.newContext(actorId ? { actorId } : {});
  if (sub === 'list') {
    const policies = await rev.listPolicies(ctx, args.switches.has('active-only') ? { activeOnly: true } : {});
    if (args.switches.has('json')) return json(policies);
    return {
      exitCode: 0,
      stdout:
        policies.length === 0
          ? 'No reversibility policies recorded.'
          : policies.map((p) => `${p.name}  [${p.active ? 'active' : 'inactive'}]  rules=${p.rules.length}`).join('\n'),
    };
  }
  if (sub === 'upsert') {
    const filePath = one(args, 'file')?.trim();
    if (!filePath) {
      throw new Error('Usage: neusym reversibility upsert <dir> --file <policy.json|yaml> [--as actorId] [--json]');
    }
    const raw = readConfigFile<Record<string, unknown>>(resolve(filePath));
    if (typeof raw.name !== 'string' || raw.name.trim().length === 0 || !Array.isArray(raw.rules)) {
      throw new Error('Reversibility policy file requires non-empty "name" and "rules" array.');
    }
    const policy = await rev.upsertPolicy(ctx, {
      name: raw.name.trim(),
      ...(typeof raw.active === 'boolean' ? { active: raw.active } : {}),
      ...(raw.defaultTierByEffect !== undefined
        ? { defaultTierByEffect: raw.defaultTierByEffect as Readonly<Partial<Record<ActionEffectKind, UndoTier>>> }
        : {}),
      rules: raw.rules as readonly ReversibilityRule[],
      ...(raw.labelTierMap !== undefined
        ? { labelTierMap: raw.labelTierMap as Readonly<Record<string, UndoTier>> }
        : {}),
      ...(typeof raw.unknownLabelTier === 'string' ? { unknownLabelTier: raw.unknownLabelTier as UndoTier } : {}),
      ...(Array.isArray(raw.requireTrustedEvidenceTiers)
        ? { requireTrustedEvidenceTiers: raw.requireTrustedEvidenceTiers as readonly UndoTier[] }
        : {}),
      ...(Array.isArray(raw.requiredTraceToolsForCleanup)
        ? { requiredTraceToolsForCleanup: raw.requiredTraceToolsForCleanup as readonly string[] }
        : {}),
      ...(typeof raw.evidenceScope === 'string' ? { evidenceScope: raw.evidenceScope as ReversibilityEvidenceScope } : {}),
      ...(Array.isArray(raw.evidenceTools) ? { evidenceTools: raw.evidenceTools as readonly string[] } : {}),
      ...(Array.isArray(raw.appliesToTools) ? { appliesToTools: raw.appliesToTools as readonly string[] } : {}),
    });
    await session.flushEvents();
    if (args.switches.has('json')) return json(policy);
    return { exitCode: 0, stdout: `reversibility policy ${policy.name} [${policy.active ? 'active' : 'inactive'}] (${policy.rules.length} rules)` };
  }
  throw new Error('Usage: neusym reversibility list|upsert <dir> ...');
}
