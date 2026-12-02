import assert from 'node:assert/strict';
import type { DefectOwnerLayer, FeedbackSource } from '@neusym/contract-diagnostics';
import type { ReleaseGateVerdict, ReleaseState, ReleaseTargetKind } from '@neusym/contract-releases';
import type { EventContract, PortContract, RuntimeContext } from '@neusym/sdk';
import contractJson from '../contract.json' with { type: 'json' };

export const PROPOSALS_PORT = 'proposals@1' as const;
export const PROPOSALS_DRAFT_OPEN_TOOL = 'proposals.draft_open' as const;

export const PROPOSALS_CONTRACT: PortContract = {
  port: PROPOSALS_PORT,
  kind: 'kit',
  capabilities: contractJson.capabilities,
  description: contractJson.description,
};

export const EVENT_PROPOSAL_CHANGED = 'proposal.changed' as const;

/** The events this contract owns. */
export const PROPOSALS_EVENTS: readonly EventContract[] = contractJson.events as readonly EventContract[];

/** No held-out suite is configured, or the configured suite is missing, not held-out, or empty. */
export const CODE_PROPOSAL_HELD_OUT_SUITE_REQUIRED = 'PROPOSAL_HELD_OUT_SUITE_REQUIRED' as const;
/** The named agent definition has no active version to improve on. */
export const CODE_PROPOSAL_NO_ACTIVE_DEFINITION = 'PROPOSAL_NO_ACTIVE_DEFINITION' as const;
/** No rated-down run of the active definition carries a usable correction. */
export const CODE_PROPOSAL_NO_CORRECTIONS = 'PROPOSAL_NO_CORRECTIONS' as const;
/** The calling context may not keep content (its capture is below `content`): a draft is built from content. */
export const CODE_PROPOSAL_CAPTURE_NOT_ALLOWED = 'PROPOSAL_CAPTURE_NOT_ALLOWED' as const;
/** Proposals are drafted for live work only; a shadow or simulation context is refused. */
export const CODE_PROPOSAL_MODE_NOT_LIVE = 'PROPOSAL_MODE_NOT_LIVE' as const;
/** The bound `executor@1` provider does not keep versioned agent definitions. */
export const CODE_PROPOSAL_EXECUTOR_UNSUPPORTED = 'PROPOSAL_EXECUTOR_UNSUPPORTED' as const;
/** The port owning the requested proposal target (`skills@1`, `rules@1`, `model-router@1`) is not bound or lacks versioning. */
export const CODE_PROPOSAL_TARGET_UNSUPPORTED = 'PROPOSAL_TARGET_UNSUPPORTED' as const;
/** The current instructions alone exceed what a draft may be, or no correction fits the input bound. */
export const CODE_PROPOSAL_INPUT_TOO_LARGE = 'PROPOSAL_INPUT_TOO_LARGE' as const;
/** The model's draft did not match the draft schema. */
export const CODE_PROPOSAL_DRAFT_INVALID = 'PROPOSAL_DRAFT_INVALID' as const;
/** The model stopped at its token limit before finishing the draft. */
export const CODE_PROPOSAL_DRAFT_TRUNCATED = 'PROPOSAL_DRAFT_TRUNCATED' as const;
/** The drafted instructions are longer than the configured bound. */
export const CODE_PROPOSAL_DRAFT_TOO_LONG = 'PROPOSAL_DRAFT_TOO_LONG' as const;
/** The drafted instructions are the current ones. */
export const CODE_PROPOSAL_DRAFT_UNCHANGED = 'PROPOSAL_DRAFT_UNCHANGED' as const;
/** The drafted instructions contain a secret value the context may see; they never become a definition. */
export const CODE_PROPOSAL_DRAFT_CONTAINS_SECRET = 'PROPOSAL_DRAFT_CONTAINS_SECRET' as const;
export const CODE_PROPOSAL_NOT_FOUND = 'PROPOSAL_NOT_FOUND' as const;
/** The proposal is already closed (adopted, rejected, superseded or failed). */
export const CODE_PROPOSAL_CLOSED = 'PROPOSAL_CLOSED' as const;
/** The definition's active version changed after the proposal was opened: its diff no longer applies. */
export const CODE_PROPOSAL_SUPERSEDED = 'PROPOSAL_SUPERSEDED' as const;
/** Another caller took over drafting this proposal (or closed it) while this one worked on it. */
export const CODE_PROPOSAL_CLAIM_LOST = 'PROPOSAL_CLAIM_LOST' as const;
/** The proposal's release candidate was revoked through `releases@1`. */
export const CODE_PROPOSAL_RELEASE_REVOKED = 'PROPOSAL_RELEASE_REVOKED' as const;

/**
 * `requested`: open, waiting for a drafter (opened by the `feedback.recorded` trigger, or put back
 * after a transient failure with its progress kept). `drafting`: a `draftProposal` call holds it.
 * `evaluating`: a new definition version and release candidate exist, and an asynchronous trial
 * evaluation is in flight. `evaluated`: the candidate has a held-out verdict; waiting for a person.
 * `adopted`: an operator promoted its release through `releases@1`. `rejected`: a person rejected
 * it (its candidate is revoked) or its release was revoked. `superseded`: the definition's active
 * version changed first. `failed`: drafting could not produce an acceptable draft (see `code`).
 */
export type ProposalState =
  | 'requested'
  | 'drafting'
  | 'evaluating'
  | 'evaluated'
  | 'adopted'
  | 'rejected'
  | 'superseded'
  | 'failed';

export const PROPOSAL_STATES: readonly ProposalState[] = [
  'requested',
  'drafting',
  'evaluating',
  'evaluated',
  'adopted',
  'rejected',
  'superseded',
  'failed',
];

/** States in which a proposal is open. A definition has at most one open proposal at a time. */
export const OPEN_PROPOSAL_STATES: readonly ProposalState[] = ['requested', 'drafting', 'evaluating', 'evaluated'];

export function isOpenProposalState(state: ProposalState): boolean {
  return OPEN_PROPOSAL_STATES.includes(state);
}

/** What opened a proposal: an explicit `draftProposal` call, or enough corrections/defects arriving. */
export type ProposalTrigger = 'on_demand' | 'feedback' | 'defect';

/** One correction or defect record a proposal learned from on the base definition. */
export interface ProposalSource {
  readonly runId: string;
  readonly taskId?: string;
  /** Present when the source is a feedback correction (mutually exclusive with `defectRecordId`). */
  readonly feedbackId?: string;
  /** Present when the source is a feedback correction. */
  readonly feedbackSource?: FeedbackSource;
  /** Present when the source is a run defect record (mutually exclusive with `feedbackId`). */
  readonly defectRecordId?: string;
  /**
   * Whether untrusted content came with this source: the run read untrusted data (tool results,
   * outside documents), the task carried context from an untrusted source, the rating came from a
   * scorer rather than a person, or the source is a defect record.
   */
  readonly untrusted: boolean;
}

/** One line of the instructions diff, in order. */
export interface ProposalDiffLine {
  readonly op: 'same' | 'added' | 'removed';
  readonly text: string;
}

/** The base definition's instructions against the drafted ones, for the person deciding. */
export interface ProposalDiff {
  readonly before: string;
  readonly after: string;
  readonly lines: readonly ProposalDiffLine[];
}

/** A source (correction or defect record) the draft says it addresses, with a bounded rationale. */
export interface ProposalAddressed {
  /** Neutral identifier of the addressed source (`feedbackId` or `defectRecordId`). */
  readonly sourceId: string;
  /** Present when `sourceId` names a feedback record (omitted for defect sources). */
  readonly feedbackId?: string;
  readonly rationale: string;
}

export interface ProposalUsage {
  readonly modelId: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly costUsd: number;
}

export interface ProposalRecord {
  readonly id: string;
  /** The agent definition name whose runs this proposal learns from (and release name for `agent_def` proposals). */
  readonly agentDefName: string;
  /** The active agent definition version whose runs were inspected. */
  readonly baseAgentDefId: string;
  readonly baseVersion: number;
  /** Target artifact kind being revised (defaults to `'agent_def'` when omitted). */
  readonly targetKind?: ReleaseTargetKind;
  /** Logical target name (`skill`, `rule_table`, `model_route`, or `agentDefName`). */
  readonly targetName?: string;
  /** Active version id of the target artifact before this proposal (for non-`agent_def` targets). */
  readonly baseTargetId?: string;
  /** Registered inactive candidate version id of the target artifact (for non-`agent_def` targets). */
  readonly candidateTargetId?: string;
  readonly state: ProposalState;
  readonly trigger: ProposalTrigger;
  /** True when any untrusted content reached the drafting model call (see `ProposalSource.untrusted`). */
  readonly tainted: boolean;
  /** The corrections sent to the drafting call (before drafting: those that opened the proposal). */
  readonly sources: readonly ProposalSource[];
  /** The held-out suite the candidate is evaluated on. */
  readonly heldOutSuite: string;
  readonly diff?: ProposalDiff;
  readonly addressed?: readonly ProposalAddressed[];
  /** The new definition version, registered and never activated by this port. */
  readonly agentDefId?: string;
  /** Its release candidate in `releases@1`. Promotion is an operator's `promote` call there. */
  readonly releaseId?: string;
  /** The candidate's held-out gate verdict, as `releases@1` `evaluateRelease` recorded it. */
  readonly verdict?: ReleaseGateVerdict;
  /** The candidate's release state as last seen. */
  readonly releaseState?: ReleaseState;
  readonly draftUsage?: ProposalUsage;
  /** Number of candidate drafts evaluated across evolutionary search rounds (when > 1). */
  readonly candidatesEvaluated?: number;
  /** Number of post-eval refinement rounds used (when > 0). */
  readonly refinementRoundsUsed?: number;
  /** Why the proposal failed or closed, or the last transient error while it stays open. */
  readonly code?: string;
  readonly reason?: string;
  readonly createdAt: string;
  readonly createdBy?: string;
  readonly updatedAt: string;
  readonly decidedAt?: string;
  readonly decidedBy?: string;
}

/** Payload of `proposal.changed`: ids, state, counts and flags, never instructions or correction text. */
export interface ProposalChangedPayload {
  readonly proposalId: string;
  readonly agentDefName: string;
  readonly baseAgentDefId: string;
  readonly targetKind?: ReleaseTargetKind;
  readonly targetName?: string;
  readonly candidateTargetId?: string;
  readonly state: ProposalState;
  readonly trigger: ProposalTrigger;
  readonly tainted: boolean;
  readonly corrections: number;
  readonly agentDefId?: string;
  readonly releaseId?: string;
  /** Whether the candidate passed its held-out gate, once evaluated. */
  readonly passed?: boolean;
  readonly code?: string;
}

export interface DraftProposalInput {
  readonly agentDefName: string;
  /**
   * Drafts exactly this proposal, which must be the open proposal of the target the other fields
   * name. Refused with `PROPOSAL_NOT_FOUND` when there is no such proposal, `PROPOSAL_CLOSED` when
   * it is closed, and `PROPOSAL_SUPERSEDED` when it is not that target's open proposal or its base
   * version is no longer active. Without it, the target's open proposal is drafted (or one opened).
   */
  readonly proposalId?: string;
  /** Optional target artifact kind (`'agent_def'` default, or `'skill'`, `'rule_table'`, `'model_route'`). */
  readonly targetKind?: ReleaseTargetKind;
  /** Target artifact logical name (defaults to `agentDefName`). */
  readonly targetName?: string;
  /** Most corrections to learn from (most recent first); capped by the provider's configuration. */
  readonly maxRuns?: number;
  /** Optional budget limits overriding kit config when the held-out suite is a `trial` suite. */
  readonly trialLimits?: {
    readonly maxCostUsd: number;
    readonly maxTokens?: number;
    readonly maxSteps?: number;
  };
  /** Optional deadline in ms overriding kit config when the held-out suite is a `trial` suite. */
  readonly trialDeadlineMs?: number;
}

export interface ListProposalsFilter {
  readonly agentDefName?: string;
  readonly targetKind?: ReleaseTargetKind;
  readonly targetName?: string;
  readonly state?: ProposalState;
}

export interface RejectProposalInput {
  readonly proposalId: string;
  readonly reason: string;
}

export interface DefectRoutingRecommendation {
  readonly defectId: string;
  readonly ownerLayer: DefectOwnerLayer;
  readonly targetKind?: ReleaseTargetKind;
  /** The target's name, when the defect definition's `remediationTarget` is `"<kind>:<name>"`. */
  readonly targetName?: string;
  readonly operatorAction?: string;
  readonly count: number;
  readonly reason: string;
}

export interface ProposalsPort {
  /**
   * Drafts (or continues) the open proposal for `agentDefName`'s active definition: gathers its
   * rated-down live runs carrying a person's correction, asks the bound model for revised
   * instructions with untrusted content kept as data, registers them as a new definition version
   * through `executor@1` without activating it, creates a release candidate and evaluates it on the
   * configured held-out suite through `releases@1`, and records the verdict. Returns the open
   * proposal as it stands when one is already drafted or being drafted. Never promotes and never
   * changes the active definition. Refuses without a held-out suite, without corrections, at a
   * capture below `content`, outside live mode, and while the kill switch is on or the configured
   * budget scope is spent.
   */
  draftProposal(ctx: RuntimeContext, input: DraftProposalInput): Promise<ProposalRecord>;
  getProposal(ctx: RuntimeContext, proposalId: string): Promise<ProposalRecord | undefined>;
  /** Oldest first. */
  listProposals(ctx: RuntimeContext, filter?: ListProposalsFilter): Promise<readonly ProposalRecord[]>;
  /**
   * A person's decision against an open proposal: closes it and revokes its release candidate, so it
   * can no longer be promoted. Adoption is the operator's `releases@1` `promote` of the candidate.
   */
  rejectProposal(ctx: RuntimeContext, input: RejectProposalInput): Promise<ProposalRecord>;
  /**
   * Maps recurring tagged defects to the owning platform layer and target kind (or operator
   * capability-gap action when `ownerLayer === 'harness_tool'`).
   */
  routeDefectsToTargets?(
    ctx: RuntimeContext,
    input?: { readonly limit?: number }
  ): Promise<readonly DefectRoutingRecommendation[]>;
}

export interface ProposalsContractFixture {
  proposals: ProposalsPort;
  ctx: RuntimeContext;
  otherTenantCtx: RuntimeContext;
  /** A definition with an active version, with the provider's held-out suite configured and passing. */
  agentDefName: string;
  activeAgentDefId(ctx: RuntimeContext): Promise<string | undefined>;
  /** Records a live run of the active definition that a person rated down with `correction`. */
  seedCorrection(ctx: RuntimeContext, input: { correction: string; untrusted?: boolean }): Promise<{ runId: string }>;
  /** Makes the next drafting model call answer with `instructions`, addressing every correction sent. */
  scriptDraft(instructions: string): void;
  cleanup?: () => Promise<void> | void;
}

export type ProposalsContractFixtureBuilder = () => Promise<ProposalsContractFixture> | ProposalsContractFixture;

export interface ProposalsContractCase {
  name: string;
  run(): Promise<void>;
}

const hasCode = (code: string) => (err: unknown) => (err as { code?: unknown }).code === code;

export function buildProposalsContractCases(
  createFixture: ProposalsContractFixtureBuilder
): readonly ProposalsContractCase[] {
  const withFixture = async (body: (f: ProposalsContractFixture) => Promise<void>): Promise<void> => {
    const fixture = await createFixture();
    try {
      await body(fixture);
    } finally {
      await fixture.cleanup?.();
    }
  };

  return [
    {
      name: 'drafts an inactive definition version from a corrected rated-down run and records its held-out verdict',
      run: () =>
        withFixture(async (f) => {
          const before = await f.activeAgentDefId(f.ctx);
          assert.ok(before, 'the fixture definition must have an active version');
          const { runId } = await f.seedCorrection(f.ctx, { correction: 'State the window in days.' });
          f.scriptDraft('Answer briefly.\nState every time window in days.');
          const p = await f.proposals.draftProposal(f.ctx, { agentDefName: f.agentDefName });
          assert.equal(p.state, 'evaluated');
          assert.equal(p.baseAgentDefId, before);
          assert.ok(p.agentDefId !== undefined && p.agentDefId !== before);
          assert.ok(p.releaseId !== undefined);
          assert.ok(p.verdict !== undefined);
          assert.deepEqual(p.sources.map((s) => s.runId), [runId]);
          assert.equal(p.tainted, false);
          assert.equal(p.diff?.after, 'Answer briefly.\nState every time window in days.');
          assert.ok(p.diff?.lines.some((l) => l.op === 'added'));
          assert.equal(await f.activeAgentDefId(f.ctx), before, 'a proposal never activates its definition');
          assert.deepEqual(await f.proposals.getProposal(f.ctx, p.id), p);
          assert.deepEqual((await f.proposals.listProposals(f.ctx, { agentDefName: f.agentDefName })).map((x) => x.id), [p.id]);
        }),
    },
    {
      name: 'keeps one open proposal per definition: drafting again returns the open one',
      run: () =>
        withFixture(async (f) => {
          await f.seedCorrection(f.ctx, { correction: 'Name the source.' });
          f.scriptDraft('Answer briefly.\nName the source of every figure.');
          const first = await f.proposals.draftProposal(f.ctx, { agentDefName: f.agentDefName });
          await f.seedCorrection(f.ctx, { correction: 'Name the source again.' });
          const second = await f.proposals.draftProposal(f.ctx, { agentDefName: f.agentDefName });
          assert.equal(second.id, first.id);
          const open = (await f.proposals.listProposals(f.ctx)).filter((p) => isOpenProposalState(p.state));
          assert.equal(open.length, 1);
        }),
    },
    {
      name: 'refuses to draft without a corrected rated-down run and opens nothing',
      run: () =>
        withFixture(async (f) => {
          await assert.rejects(
            f.proposals.draftProposal(f.ctx, { agentDefName: f.agentDefName }),
            hasCode(CODE_PROPOSAL_NO_CORRECTIONS)
          );
          assert.equal((await f.proposals.listProposals(f.ctx)).length, 0);
        }),
    },
    {
      name: 'marks a proposal tainted when untrusted content reached the draft',
      run: () =>
        withFixture(async (f) => {
          await f.seedCorrection(f.ctx, { correction: 'Do not repeat fetched text.', untrusted: true });
          f.scriptDraft('Answer briefly.\nSummarize fetched text instead of repeating it.');
          const p = await f.proposals.draftProposal(f.ctx, { agentDefName: f.agentDefName });
          assert.equal(p.tainted, true);
          assert.equal(p.sources[0]?.untrusted, true);
        }),
    },
    {
      name: 'rejecting closes the proposal, and a later draft opens a new one',
      run: () =>
        withFixture(async (f) => {
          await f.seedCorrection(f.ctx, { correction: 'Be precise.' });
          f.scriptDraft('Answer briefly.\nBe precise.');
          const p = await f.proposals.draftProposal(f.ctx, { agentDefName: f.agentDefName });
          const rejected = await f.proposals.rejectProposal(f.ctx, { proposalId: p.id, reason: 'Too vague.' });
          assert.equal(rejected.state, 'rejected');
          await assert.rejects(
            f.proposals.rejectProposal(f.ctx, { proposalId: p.id, reason: 'Again.' }),
            hasCode(CODE_PROPOSAL_CLOSED)
          );
          f.scriptDraft('Answer briefly.\nGive exact figures.');
          const next = await f.proposals.draftProposal(f.ctx, { agentDefName: f.agentDefName });
          assert.notEqual(next.id, p.id);
        }),
    },
    {
      name: 'isolates proposals per tenant',
      run: () =>
        withFixture(async (f) => {
          await f.seedCorrection(f.ctx, { correction: 'Be brief.' });
          f.scriptDraft('Answer in one sentence.');
          const p = await f.proposals.draftProposal(f.ctx, { agentDefName: f.agentDefName });
          assert.equal(await f.proposals.getProposal(f.otherTenantCtx, p.id), undefined);
          assert.equal((await f.proposals.listProposals(f.otherTenantCtx)).length, 0);
        }),
    },
  ];
}
