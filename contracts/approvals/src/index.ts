import assert from 'node:assert/strict';
import { sha256Hex, stableJson, type ActionEffectKind, type EventContract, type PortContract, type RuntimeContext } from '@neusym/sdk';
import contractJson from '../contract.json' with { type: 'json' };

export const APPROVALS_PORT = 'approvals@1' as const;

export const EVENT_APPROVAL_REQUESTED = 'approval.requested' as const;
export const EVENT_APPROVAL_DECIDED = 'approval.decided' as const;
export const EVENT_APPROVAL_EXPIRED = 'approval.expired' as const;
export const EVENT_APPROVAL_STALE = 'approval.stale' as const;

export interface ApprovalRequestedPayload {
  readonly approvalId: string;
  readonly toolName: string;
  readonly paramsHash: string;
  readonly bindingHash: string;
  readonly policyVersion: string;
  readonly opKey?: string;
  readonly goalId?: string;
  readonly goalRevision?: number;
  readonly taskId?: string;
  readonly runId?: string;
}

export interface ApprovalDecidedPayload {
  readonly approvalId: string;
  readonly toolName: string;
  readonly decision: 'approved' | 'rejected';
  readonly decidedBy?: string;
  /** The decision rule that decided it (`decidedBy` is then `rule:<id>`), when no person did. */
  readonly ruleId?: string;
  readonly grantId?: string;
  readonly goalId?: string;
  readonly taskId?: string;
  readonly runId?: string;
}

export interface ApprovalExpiredPayload {
  readonly approvalId: string;
  readonly toolName: string;
  readonly goalId?: string;
  readonly taskId?: string;
  readonly runId?: string;
}

export interface ApprovalStalePayload {
  readonly approvalId: string;
  readonly toolName: string;
  readonly goalId?: string;
  readonly taskId?: string;
  readonly runId?: string;
}

export const APPROVALS_EVENTS: readonly EventContract[] = (contractJson.events ?? []) as readonly EventContract[];

export const APPROVALS_CONTRACT: PortContract = {
  port: APPROVALS_PORT,
  kind: 'kit',
  capabilities: contractJson.capabilities,
  /** A decision is a person's, made through the host: no kit decides an approval. */
  hostMembers: contractJson.hostMembers,
  description: contractJson.description,
};

/**
 * The `signal.resolved` kind an approvals@1 provider publishes when an approval is decided, goes stale
 * or expires (outcome `approved`, `rejected`, `stale` or `expired`); its `ref` is the approval id. A
 * task parked on `{ kind: APPROVAL_SIGNAL_KIND, ref }` wakes then.
 */
export const APPROVAL_SIGNAL_KIND = 'approval' as const;
export const CODE_APPROVER_ROLE_FORBIDDEN = 'APPROVER_ROLE_FORBIDDEN' as const;
export const CODE_DUPLICATE_APPROVER = 'DUPLICATE_APPROVER' as const;

export type ApprovalStatus = 'pending' | 'approved' | 'rejected' | 'stale' | 'expired';

export interface ApproverDecisionRecord {
  readonly actorId: string;
  readonly decision: 'approved' | 'rejected';
  readonly reason?: string;
  readonly decidedAt: string;
}

export interface ApprovalEscalationStep {
  readonly afterMs: number;
  readonly escalateToRoles: readonly string[];
  readonly notifyChannel?: string;
}

/** A check that sent a call to a person: the guard stage (`kit:stage`) and the code it refused with. */
export interface ApprovalAsker {
  readonly by: string;
  readonly code: string;
}

export interface ApprovalRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly status: ApprovalStatus;
  readonly toolName: string;
  /** Declared effect of the tool when requested (defaults to `'commit'` for legacy records). */
  readonly effect?: ActionEffectKind;
  readonly args: Readonly<Record<string, unknown>>;
  /** SHA-256 digest of `{ toolName, args }` so approvals bind strictly to exact parameters. */
  readonly paramsHash: string;
  /** SHA-256 digest binding parameters, goal, goalRevision, and optional targetStateHash. */
  readonly bindingHash: string;
  readonly opKey?: string;
  readonly goalId?: string;
  readonly goalRevision?: number;
  readonly targetStateHash?: string;
  readonly taskId?: string;
  readonly runId?: string;
  readonly policyVersion: string;
  readonly requestedBy?: string;
  readonly reason?: string;
  /** Number of distinct approvers required before the approval completes (1..5, default 1). */
  readonly requiredApprovers?: number;
  /** Optional role allow-list restricting who can approve this request. */
  readonly allowedApproverRoles?: readonly string[];
  /** Optional progressive escalation steps scheduled via scheduler@1. */
  readonly escalationSteps?: readonly ApprovalEscalationStep[];
  /** Individual multi-sig approver decisions collected so far. */
  readonly approverDecisions?: readonly ApproverDecisionRecord[];
  /** Highest escalation step index fired so far. */
  readonly escalatedStepIndex?: number;
  /** Single-use `commit` grant id issued via `grants@1` when approved. */
  readonly grantId?: string;
  /** Number of times this approval has been consumed by an authorized commit action. */
  readonly usedCount?: number;
  readonly decidedBy?: string;
  /**
   * The workspace's decision rule that approved the request (`approvals` config `decisionRules`),
   * when no person did; `decidedBy` is then `rule:<id>`.
   */
  readonly decidedByRule?: string;
  /**
   * The codes of the checks that sent this call to a person on top of the approval every commit needs
   * (`UNDO_TIER_NO_UNDO`, a rule table's own code). A decision rule decides such a request only when it
   * names every one of them.
   */
  readonly escalations?: readonly string[];
  readonly decisionReason?: string;
  readonly staleReason?: string;
  readonly expiresAtMs?: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly decidedAt?: string;
}

export interface RequestApprovalInput {
  id?: string;
  toolName: string;
  effect?: ActionEffectKind;
  args: Readonly<Record<string, unknown>>;
  opKey?: string;
  goalId?: string;
  goalRevision?: number;
  targetStateHash?: string;
  taskId?: string;
  runId?: string;
  policyVersion?: string;
  reason?: string;
  expiresAtMs?: number;
  requiredApprovers?: number;
  allowedApproverRoles?: readonly string[];
  escalationSteps?: readonly ApprovalEscalationStep[];
  /**
   * The checks that sent this call to a person. Leave out the authority's own need for a grant, which
   * every commit has; the provider leaves out its own. The rest are stored as `escalations`.
   */
  askedBy?: readonly ApprovalAsker[];
}

export interface DecideApprovalInput {
  decision: 'approved' | 'rejected';
  reason?: string;
  /** Current target-state hash verified against `approval.targetStateHash` if bound. */
  currentTargetStateHash?: string;
}

export interface ListApprovalsFilter {
  status?: ApprovalStatus;
  goalId?: string;
  taskId?: string;
}

/**
 * Whether an approved request answers a check that sends calls to a person with `code`. A person's
 * decision answers every check. A decision rule's answers only the escalations it was allowed to
 * decide, so a check that starts to ask after the rule approved still gets a person.
 */
export function approvalAnswers(approval: ApprovalRecord, code: string): boolean {
  return approval.decidedByRule === undefined || (approval.escalations ?? []).includes(code);
}

export function approvalParamsHash(toolName: string, args: Readonly<Record<string, unknown>>): string {
  return sha256Hex(stableJson({ toolName, args }));
}

export function approvalBindingHash(input: {
  toolName: string;
  args: Readonly<Record<string, unknown>>;
  goalId?: string;
  goalRevision?: number;
  targetStateHash?: string;
}): string {
  return sha256Hex(
    stableJson({
      toolName: input.toolName,
      args: input.args,
      goalId: input.goalId ?? null,
      goalRevision: input.goalRevision ?? null,
      targetStateHash: input.targetStateHash ?? null,
    })
  );
}

export interface ApprovalsPort {
  requestApproval(ctx: RuntimeContext, input: RequestApprovalInput): Promise<ApprovalRecord>;
  /**
   * Returns the open approval for exactly this call, or requests one. Open means `pending` and not
   * expired. Exactly this call means the same requester (`ctx.actorId`), task (`input.taskId`, else
   * `ctx.taskId`), tool, arguments, goal and goal revision, target state and op key. A caller refused
   * with `require_approval` again gets the same request back, never a second one for a person to decide.
   */
  ensureApproval(ctx: RuntimeContext, input: RequestApprovalInput): Promise<ApprovalRecord>;
  /**
   * Records a person's decision on a pending approval. Host only (`hostMembers`): a kit able to call
   * it could approve the very action it asked approval for.
   */
  decideApproval(ctx: RuntimeContext, approvalId: string, input: DecideApprovalInput): Promise<ApprovalRecord>;
  getApproval(ctx: RuntimeContext, approvalId: string): Promise<ApprovalRecord | undefined>;
  listApprovals(ctx: RuntimeContext, filter?: ListApprovalsFilter): Promise<readonly ApprovalRecord[]>;
}

export interface ApprovalsContractFixture {
  approvals: ApprovalsPort;
  requesterCtx: RuntimeContext;
  approverCtx: RuntimeContext;
  otherTenantCtx: RuntimeContext;
  cleanup?: () => Promise<void> | void;
}

export interface ApprovalsContractCase {
  name: string;
  run(): Promise<void>;
}

export function buildApprovalsContractCases(
  createFixture: () => Promise<ApprovalsContractFixture> | ApprovalsContractFixture
): readonly ApprovalsContractCase[] {
  return [
    {
      name: 'creates bound pending approval, refuses self-approval, and approves via distinct actor with grant',
      run: async () => {
        const fixture = await createFixture();
        try {
          const req = await fixture.approvals.requestApproval(fixture.requesterCtx, {
            toolName: 'bank.send_payment',
            args: { to: 'vendor-1', amount: 500 },
            opKey: 'pay:1',
            targetStateHash: 'state-v1',
            reason: 'Monthly invoice payout',
          });
          assert.equal(req.status, 'pending');
          assert.equal(req.paramsHash, approvalParamsHash('bank.send_payment', { to: 'vendor-1', amount: 500 }));

          // Tenant isolation
          assert.equal(await fixture.approvals.getApproval(fixture.otherTenantCtx, req.id), undefined);

          // Self-approval forbidden by default
          await assert.rejects(
            () => fixture.approvals.decideApproval(fixture.requesterCtx, req.id, { decision: 'approved' }),
            /self-approval/i
          );

          // Approver approves with matching targetStateHash
          const approved = await fixture.approvals.decideApproval(fixture.approverCtx, req.id, {
            decision: 'approved',
            currentTargetStateHash: 'state-v1',
          });
          assert.equal(approved.status, 'approved');
          assert.equal(approved.decidedBy, fixture.approverCtx.actorId);
          assert.ok(approved.grantId, 'approving must issue a bound grantId');
        } finally {
          await fixture.cleanup?.();
        }
      },
    },
    {
      name: 'marks approval stale when targetStateHash mismatches on decision and records rejection reason',
      run: async () => {
        const fixture = await createFixture();
        try {
          const req1 = await fixture.approvals.requestApproval(fixture.requesterCtx, {
            toolName: 'bank.send_payment',
            args: { to: 'vendor-2', amount: 200 },
            targetStateHash: 'hash-before',
          });
          await assert.rejects(
            () =>
              fixture.approvals.decideApproval(fixture.approverCtx, req1.id, {
                decision: 'approved',
                currentTargetStateHash: 'hash-after',
              }),
            /target state/i
          );
          assert.equal((await fixture.approvals.getApproval(fixture.approverCtx, req1.id))?.status, 'stale');

          const req2 = await fixture.approvals.requestApproval(fixture.requesterCtx, {
            toolName: 'bank.send_payment',
            args: { to: 'vendor-3', amount: 900 },
          });
          const rejected = await fixture.approvals.decideApproval(fixture.approverCtx, req2.id, {
            decision: 'rejected',
            reason: 'Amount exceeds vendor PO',
          });
          assert.equal(rejected.status, 'rejected');
          assert.equal(rejected.decisionReason, 'Amount exceeds vendor PO');
        } finally {
          await fixture.cleanup?.();
        }
      },
    },
    {
      name: 'ensureApproval keeps one open request per call and opens a new one once it is decided',
      run: async () => {
        const fixture = await createFixture();
        try {
          const call = { toolName: 'bank.send_payment', args: { to: 'vendor-4', amount: 75 }, taskId: 'task-1' };
          const first = await fixture.approvals.ensureApproval(fixture.requesterCtx, call);
          assert.equal(first.status, 'pending');
          assert.equal((await fixture.approvals.ensureApproval(fixture.requesterCtx, call)).id, first.id);

          // Different arguments, or the same call for another task, is another request.
          const otherArgs = await fixture.approvals.ensureApproval(fixture.requesterCtx, {
            ...call,
            args: { to: 'vendor-4', amount: 76 },
          });
          assert.notEqual(otherArgs.id, first.id);
          const otherTask = await fixture.approvals.ensureApproval(fixture.requesterCtx, { ...call, taskId: 'task-2' });
          assert.notEqual(otherTask.id, first.id);

          // Another tenant never sees this tenant's request.
          const foreign = await fixture.approvals.ensureApproval(fixture.otherTenantCtx, call);
          assert.notEqual(foreign.id, first.id);

          // Once decided, the next request for the same call is a new one.
          await fixture.approvals.decideApproval(fixture.approverCtx, first.id, { decision: 'rejected' });
          const next = await fixture.approvals.ensureApproval(fixture.requesterCtx, call);
          assert.notEqual(next.id, first.id);
          assert.equal(next.status, 'pending');
        } finally {
          await fixture.cleanup?.();
        }
      },
    },
    {
      name: 'contract review #24: a decision is final, its tenant\'s own, and a bound approval needs the current target state',
      run: async () => {
        const fixture = await createFixture();
        try {
          const code = (c: string) => (err: unknown) => (err as { code?: unknown }).code === c;
          const free = await fixture.approvals.requestApproval(fixture.requesterCtx, {
            toolName: 'crm.close_deal',
            args: { deal: 'd-1' },
          });
          // Another tenant can neither see nor decide it.
          assert.equal(await fixture.approvals.getApproval(fixture.otherTenantCtx, free.id), undefined);
          await assert.rejects(() =>
            fixture.approvals.decideApproval(fixture.otherTenantCtx, free.id, { decision: 'approved' })
          );
          assert.equal((await fixture.approvals.getApproval(fixture.approverCtx, free.id))?.status, 'pending');

          // Once decided, it cannot be decided again, either way.
          await fixture.approvals.decideApproval(fixture.approverCtx, free.id, { decision: 'rejected', reason: 'no' });
          await assert.rejects(
            () => fixture.approvals.decideApproval(fixture.approverCtx, free.id, { decision: 'approved' }),
            code('APPROVAL_NOT_PENDING')
          );
          assert.equal((await fixture.approvals.getApproval(fixture.approverCtx, free.id))?.status, 'rejected');

          // An approval bound to a target state is never approved without that state being presented.
          const bound = await fixture.approvals.requestApproval(fixture.requesterCtx, {
            toolName: 'bank.send_payment',
            args: { to: 'vendor-9', amount: 50 },
            targetStateHash: 'state-v7',
          });
          await assert.rejects(() => fixture.approvals.decideApproval(fixture.approverCtx, bound.id, { decision: 'approved' }));
          assert.notEqual((await fixture.approvals.getApproval(fixture.approverCtx, bound.id))?.status, 'approved');
        } finally {
          await fixture.cleanup?.();
        }
      },
    },
  ];
}
