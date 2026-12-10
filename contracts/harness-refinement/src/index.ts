import assert from 'node:assert/strict';
import {
  checkNoHarnessRefinementInGuards,
  type CompositionRule,
  type EventContract,
  type PortContract,
  type RuntimeContext,
} from '@neusym/sdk';
import contractJson from '../contract.json' with { type: 'json' };

export const HARNESS_REFINEMENT_PORT = 'harness-refinement@1' as const;
export const EVENT_HARNESS_REFINED = 'harness.refined' as const;
export const EVENT_HARNESS_REVERTED = 'harness.reverted' as const;

export const CODE_HARNESS_FENCE_STALE = 'FENCE_STALE' as const;
export const CODE_HARNESS_NOTE_NOT_FOUND = 'HARNESS_NOTE_NOT_FOUND' as const;
export const CODE_HARNESS_REFINEMENT_NOT_FOUND = 'HARNESS_REFINEMENT_NOT_FOUND' as const;
export const CODE_HARNESS_REFINEMENT_ALREADY_REVERTED = 'HARNESS_REFINEMENT_ALREADY_REVERTED' as const;
export const CODE_HARNESS_BASE_INSTRUCTIONS_IMMUTABLE = 'BASE_INSTRUCTIONS_IMMUTABLE' as const;
export const CODE_HARNESS_NOTE_CONTAINS_SECRET = 'HARNESS_NOTE_CONTAINS_SECRET' as const;
export const CODE_HARNESS_SCOPE_FORBIDDEN = 'HARNESS_SCOPE_FORBIDDEN' as const;

export const HARNESS_REFINEMENT_LIST_TOOL = 'harness_refinement.list' as const;
export const HARNESS_REFINEMENT_GET_TOOL = 'harness_refinement.get' as const;
export const HARNESS_REFINEMENT_STATUS_TOOL = 'harness_refinement.refine_status' as const;
export const HARNESS_REFINEMENT_PROPOSE_NOTE_TOOL = 'harness_refinement.propose_note' as const;
export const HARNESS_REFINEMENT_REFINE_TOOL = 'harness_refinement.refine' as const;
export const HARNESS_REFINEMENT_ROLLBACK_SESSION_TOOL = 'harness_refinement.rollback_session' as const;

/**
 * Z15 — Guard, intercept, and filter isolation from harness-refinement online refinements:
 * No kit contributing a `guard`, `intercept`, or `filter` stage may provide `harness-refinement@1`
 * or depend on it directly or transitively.
 */
export const Z15_NO_HARNESS_REFINEMENT_IN_GUARDS: CompositionRule = {
  id: 'Z15',
  description:
    'Harness-refinement session overlays and online refinements (harness-refinement@1) must never reach or influence any guard, intercept, or filter stage, directly or through another kit.',
  check: checkNoHarnessRefinementInGuards,
};

export const CONTRACT_RULES: readonly CompositionRule[] = [Z15_NO_HARNESS_REFINEMENT_IN_GUARDS];

export const HARNESS_REFINEMENT_CONTRACT: PortContract = {
  port: HARNESS_REFINEMENT_PORT,
  kind: 'kit',
  capabilities: contractJson.capabilities,
  hostMembers: contractJson.hostMembers,
  rules: CONTRACT_RULES,
  description: contractJson.description,
};

export const HARNESS_REFINEMENT_EVENTS: readonly EventContract[] =
  contractJson.events as readonly EventContract[];

export const HARNESS_LAYER_KINDS = [
  'prompt_note',
  'agent_def',
  'skill',
  'memory',
  'constraint_set',
  'rule_table',
  'model_route',
] as const;

export type HarnessLayerKind = (typeof HARNESS_LAYER_KINDS)[number];
export type RefinementScope = 'session' | 'global';
export type RefinementStatus = 'queued' | 'applied' | 'proposed' | 'skipped' | 'reverted' | 'failed';
export type RefinementTriggerKind =
  | 'manual'
  | 'defect'
  | 'convergence_stall'
  | 'run_recovered'
  | 'review_rejected';

export interface PromptNoteRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly sessionId: string;
  readonly key: string;
  readonly title: string;
  readonly content: string;
  readonly version: number;
  readonly active: boolean;
  readonly expiresAtMs: number;
  readonly refinementId?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly createdBy?: string;
}

export interface UpsertPromptNoteInput {
  readonly sessionId?: string;
  readonly key: string;
  readonly title: string;
  readonly content: string;
  readonly ttlMs?: number;
  readonly refinementId?: string;
}

export interface DeactivatePromptNoteInput {
  readonly noteId: string;
  readonly reason?: string;
}

export interface ListPromptNotesFilter {
  readonly sessionId?: string;
  readonly key?: string;
  readonly activeOnly?: boolean;
  readonly includeExpired?: boolean;
  readonly limit?: number;
}

export interface HarnessComponentSummary {
  readonly layer: HarnessLayerKind;
  readonly id: string;
  readonly name: string;
  readonly version?: number;
  readonly active: boolean;
  readonly scope: RefinementScope;
  readonly sessionId?: string;
  readonly summary?: string;
  readonly updatedAt?: string;
}

export interface HarnessComponentDetail extends HarnessComponentSummary {
  readonly spec: Readonly<Record<string, unknown>>;
}

export interface ListHarnessComponentsFilter {
  readonly layer?: HarnessLayerKind;
  readonly sessionId?: string;
  readonly activeOnly?: boolean;
  readonly limit?: number;
}

export interface RefinementEvidence {
  readonly runIds: readonly string[];
  readonly defectIds: readonly string[];
  readonly spanCount?: number;
  readonly reason: string;
}

export interface HarnessRefinementRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly scope: RefinementScope;
  readonly sessionId?: string;
  readonly layer: HarnessLayerKind;
  readonly targetKey: string;
  readonly status: RefinementStatus;
  readonly triggerKind: RefinementTriggerKind;
  readonly triggerEvidence: RefinementEvidence;
  readonly beforeRef?: string;
  readonly afterRef?: string;
  readonly noteId?: string;
  readonly proposalId?: string;
  readonly releaseId?: string;
  readonly memoryClaimId?: string;
  readonly operatorAction?: string;
  readonly revertedBy?: string;
  readonly revertedAt?: string;
  readonly revertReason?: string;
  readonly errorCode?: string;
  readonly errorMessage?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly createdBy?: string;
}

export interface RequestRefinementInput {
  readonly scope: RefinementScope;
  readonly sessionId?: string;
  readonly targetLayer?: HarnessLayerKind;
  readonly targetKey?: string;
  readonly agentDefName?: string;
  readonly runIds?: readonly string[];
  readonly defectIds?: readonly string[];
  readonly triggerKind?: RefinementTriggerKind;
  readonly reason?: string;
  /** Optional direct deterministic note text (when provided on session scope, skips LLM synthesis). */
  readonly proposedNote?: {
    readonly key: string;
    readonly title: string;
    readonly content: string;
    readonly ttlMs?: number;
  };
}

export interface ListRefinementsFilter {
  readonly scope?: RefinementScope;
  readonly sessionId?: string;
  readonly status?: RefinementStatus;
  readonly layer?: HarnessLayerKind;
  readonly limit?: number;
}

export interface RollbackRefinementInput {
  readonly refinementId: string;
  readonly reason: string;
}

export interface RollbackGlobalInput {
  readonly refinementId: string;
  readonly reason: string;
}

export interface PurgeSessionOverlaysResult {
  readonly sessionId: string;
  readonly deactivatedNotes: number;
}

export interface HarnessRefinedPayload {
  readonly refinementId: string;
  readonly scope: RefinementScope;
  readonly sessionId?: string;
  readonly layer: HarnessLayerKind;
  readonly targetKey: string;
  readonly status: RefinementStatus;
  readonly triggerKind: RefinementTriggerKind;
  readonly noteId?: string;
  readonly proposalId?: string;
  readonly releaseId?: string;
}

export interface HarnessRevertedPayload {
  readonly refinementId: string;
  readonly scope: RefinementScope;
  readonly sessionId?: string;
  readonly layer: HarnessLayerKind;
  readonly targetKey: string;
  readonly reason: string;
  readonly revertedBy?: string;
}

export interface HarnessRefinementPort {
  listComponents(ctx: RuntimeContext, filter?: ListHarnessComponentsFilter): Promise<readonly HarnessComponentSummary[]>;
  getComponent(ctx: RuntimeContext, layer: HarnessLayerKind, id: string): Promise<HarnessComponentDetail | undefined>;
  listPromptNotes(ctx: RuntimeContext, filter?: ListPromptNotesFilter): Promise<readonly PromptNoteRecord[]>;
  upsertPromptNote(ctx: RuntimeContext, input: UpsertPromptNoteInput): Promise<PromptNoteRecord>;
  deactivatePromptNote(ctx: RuntimeContext, input: DeactivatePromptNoteInput): Promise<PromptNoteRecord>;
  requestRefinement(ctx: RuntimeContext, input: RequestRefinementInput): Promise<HarnessRefinementRecord>;
  getRefinement(ctx: RuntimeContext, refinementId: string): Promise<HarnessRefinementRecord | undefined>;
  listRefinements(ctx: RuntimeContext, filter?: ListRefinementsFilter): Promise<readonly HarnessRefinementRecord[]>;
  rollbackSessionRefinement(ctx: RuntimeContext, input: RollbackRefinementInput): Promise<HarnessRefinementRecord>;
  /** Host-only: rolls back a global refinement (rejects proposal or rolls back/revokes release). */
  rollbackGlobal?(ctx: RuntimeContext, input: RollbackGlobalInput): Promise<HarnessRefinementRecord>;
  /** Host-only: deactivates every active session prompt note for `sessionId`. */
  purgeSessionOverlays?(ctx: RuntimeContext, sessionId: string, reason?: string): Promise<PurgeSessionOverlaysResult>;
}

export interface HarnessRefinementContractFixture {
  readonly harnessRefinement: HarnessRefinementPort;
  readonly ctx: RuntimeContext;
  readonly otherTenantCtx: RuntimeContext;
  readonly advanceMs: (ms: number) => void;
  readonly runPendingJobs: () => Promise<void>;
  readonly cleanup: () => Promise<void>;
}

export interface HarnessRefinementContractCase {
  readonly name: string;
  readonly run: () => Promise<void>;
}

/** Shared contract suite every `harness-refinement@1` provider must pass. */
export function buildHarnessRefinementContractCases(
  createFixture: () => Promise<HarnessRefinementContractFixture>
): readonly HarnessRefinementContractCase[] {
  return [
    {
      name: 'versions session-local prompt notes, respects TTL expiry, deactivates cleanly, and isolates tenants',
      async run() {
        const f = await createFixture();
        try {
          const n1 = await f.harnessRefinement.upsertPromptNote(f.ctx, {
            sessionId: 'sess-1',
            key: 'check-units',
            title: 'Verify units',
            content: 'Always verify metric units before finalizing totals.',
            ttlMs: 60_000,
          });
          assert.equal(n1.version, 1);
          assert.equal(n1.active, true);

          const n2 = await f.harnessRefinement.upsertPromptNote(f.ctx, {
            sessionId: 'sess-1',
            key: 'check-units',
            title: 'Verify units v2',
            content: 'Always verify SI units and quote precision.',
            ttlMs: 60_000,
          });
          assert.equal(n2.version, 2);
          assert.equal(n2.active, true);

          const activeNotes = await f.harnessRefinement.listPromptNotes(f.ctx, {
            sessionId: 'sess-1',
            activeOnly: true,
          });
          assert.equal(activeNotes.length, 1);
          assert.equal(activeNotes[0]!.id, n2.id);

          // Tenant isolation
          assert.deepEqual(
            await f.harnessRefinement.listPromptNotes(f.otherTenantCtx, { sessionId: 'sess-1' }),
            []
          );

          // Uniform component listing/get includes prompt_note
          const comps = await f.harnessRefinement.listComponents(f.ctx, {
            layer: 'prompt_note',
            sessionId: 'sess-1',
            activeOnly: true,
          });
          assert.equal(comps.length, 1);
          assert.equal(comps[0]!.id, n2.id);
          const detail = await f.harnessRefinement.getComponent(f.ctx, 'prompt_note', n2.id);
          assert.equal(detail?.id, n2.id);

          // TTL expiry filters out expired note by default
          f.advanceMs(65_000);
          assert.deepEqual(
            await f.harnessRefinement.listPromptNotes(f.ctx, { sessionId: 'sess-1', activeOnly: true }),
            []
          );
          const includingExpired = await f.harnessRefinement.listPromptNotes(f.ctx, {
            sessionId: 'sess-1',
            includeExpired: true,
          });
          assert.ok(includingExpired.length >= 2);
        } finally {
          await f.cleanup();
        }
      },
    },
    {
      name: 'records session refinement in ledger and rolls it back by refinementId',
      async run() {
        const f = await createFixture();
        try {
          const queued = await f.harnessRefinement.requestRefinement(f.ctx, {
            scope: 'session',
            sessionId: 'sess-rb',
            triggerKind: 'manual',
            reason: 'Avoid stale query parameters',
            proposedNote: {
              key: 'query-params',
              title: 'Validate query parameters',
              content: 'Double-check parameter names against the tool schema before calling.',
            },
          });
          await f.runPendingJobs();
          const applied = await f.harnessRefinement.getRefinement(f.ctx, queued.id);
          assert.ok(applied);
          assert.equal(applied.status, 'applied');
          assert.ok(applied.noteId);

          const beforeRb = await f.harnessRefinement.listPromptNotes(f.ctx, {
            sessionId: 'sess-rb',
            activeOnly: true,
          });
          assert.equal(beforeRb.length, 1);

          const reverted = await f.harnessRefinement.rollbackSessionRefinement(f.ctx, {
            refinementId: applied.id,
            reason: 'No longer needed',
          });
          assert.equal(reverted.status, 'reverted');

          const afterRb = await f.harnessRefinement.listPromptNotes(f.ctx, {
            sessionId: 'sess-rb',
            activeOnly: true,
          });
          assert.equal(afterRb.length, 0);

          // Host-only purge cleans up any active overlays for a session
          if (f.harnessRefinement.purgeSessionOverlays) {
            await f.harnessRefinement.upsertPromptNote(f.ctx, {
              sessionId: 'sess-purge',
              key: 'k1',
              title: 'Temp',
              content: 'Temp note.',
            });
            const purged = await f.harnessRefinement.purgeSessionOverlays(f.ctx, 'sess-purge', 'cleanup');
            assert.equal(purged.deactivatedNotes, 1);
            assert.deepEqual(
              await f.harnessRefinement.listPromptNotes(f.ctx, { sessionId: 'sess-purge', activeOnly: true }),
              []
            );
          }
        } finally {
          await f.cleanup();
        }
      },
    },
  ];
}
