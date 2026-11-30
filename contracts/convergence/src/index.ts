import assert from 'node:assert/strict';
import {
  compareText,
  sha256Hex,
  stableJson,
  type EventContract,
  type PortContract,
  type RuntimeContext,
} from '@neusym/sdk';
import contractJson from '../contract.json' with { type: 'json' };

export const CONVERGENCE_PORT = 'convergence@1' as const;

export const CONVERGENCE_CONTRACT: PortContract = {
  port: CONVERGENCE_PORT,
  kind: 'kit',
  capabilities: contractJson.capabilities,
  description: contractJson.description,
};

export const EVENT_CONVERGENCE_STALLED = 'convergence.stalled' as const;
export const CONVERGENCE_EVENTS: readonly EventContract[] = contractJson.events as readonly EventContract[];

export const HALT_SAME_SAW_REPEATED = 'HALT_SAME_SAW_REPEATED' as const;
export const CONVERGENCE_FEEDBACK_CONTEXT_KIND = 'convergence_feedback' as const;

export interface SawFingerprintInput {
  readonly stageReached: string;
  readonly notRunCount?: number;
  readonly failureSignatures: readonly string[];
  readonly haltCode?: string;
}

export function computeSawHash(input: SawFingerprintInput): string {
  const normalized = {
    stageReached: input.stageReached.trim(),
    notRunCount:
      typeof input.notRunCount === 'number' && Number.isFinite(input.notRunCount)
        ? Math.max(0, Math.floor(input.notRunCount))
        : 0,
    failureSignatures: [...new Set(input.failureSignatures.map((s) => s.trim()).filter(Boolean))].sort(compareText),
    haltCode: input.haltCode !== undefined && input.haltCode.trim().length > 0 ? input.haltCode.trim() : null,
  };
  return sha256Hex(stableJson(normalized));
}

export type ConvergenceStatus = 'active' | 'stalled' | 'converged';

export interface ConvergenceAttemptEntry {
  readonly attempt: number;
  readonly attemptKey?: string;
  readonly taskId?: string;
  readonly stepId?: string;
  readonly approach?: string;
  readonly stageReached: string;
  readonly notRunCount: number;
  readonly failureSignatures: readonly string[];
  readonly haltCode?: string;
  readonly saw: string;
  readonly sawHash: string;
  readonly recordedAt: string;
  /** Recorded with `provisional: true`: a later non-provisional record with the same `attemptKey` replaces it. */
  readonly provisional?: true;
}

export interface ConvergenceLedger {
  readonly scopeId: string;
  readonly tenantId: string;
  readonly status: ConvergenceStatus;
  readonly expected?: string;
  readonly fence?: readonly string[];
  readonly attempts: readonly ConvergenceAttemptEntry[];
  readonly sawCounts: Readonly<Record<string, number>>;
  readonly latestSawHash?: string;
  readonly stalledAt?: string;
  readonly stalledReason?: string;
  readonly convergedAt?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface RecordConvergenceAttemptInput {
  readonly scopeId: string;
  readonly attemptKey?: string;
  readonly taskId?: string;
  readonly stepId?: string;
  readonly approach?: string;
  readonly expected?: string;
  readonly fence?: readonly string[];
  readonly saw: string;
  readonly stageReached: string;
  readonly notRunCount?: number;
  readonly failureSignatures: readonly string[];
  readonly haltCode?: string;
  /**
   * A generic record that a richer recorder of the same attempt may supersede (convergence's own
   * `autoTrackTaskFailures` record of a failed task, which the planner records again per step).
   * A later record with the same `attemptKey` that is not provisional replaces it in place: the
   * provisional fingerprint stops counting, the new one counts, and the status follows the new one.
   * A provisional record never replaces or duplicates an entry that already has its `attemptKey`,
   * so the richer record wins whichever of the two lands first.
   */
  readonly provisional?: boolean;
}

/** Ids, hashes, and counts only — never raw error prose. */
export interface ConvergenceStalledPayload {
  readonly scopeId: string;
  readonly sawHash: string;
  readonly repeatCount: number;
  readonly attempts: number;
  readonly stageReached: string;
  readonly haltCode?: string;
}

export interface ConvergencePort {
  recordAttempt(ctx: RuntimeContext, input: RecordConvergenceAttemptInput): Promise<ConvergenceLedger>;
  markConverged(ctx: RuntimeContext, scopeId: string): Promise<ConvergenceLedger | undefined>;
  resetScope(ctx: RuntimeContext, scopeId: string): Promise<ConvergenceLedger | undefined>;
  getLedger(ctx: RuntimeContext, scopeId: string): Promise<ConvergenceLedger | undefined>;
  listLedgers(ctx: RuntimeContext, filter?: { readonly status?: ConvergenceStatus }): Promise<readonly ConvergenceLedger[]>;
}

export interface ConvergenceContractFixture {
  convergence: ConvergencePort;
  ctx: RuntimeContext;
  otherTenantCtx: RuntimeContext;
  cleanup?: () => Promise<void> | void;
}

export type ConvergenceContractFixtureBuilder = () =>
  | Promise<ConvergenceContractFixture>
  | ConvergenceContractFixture;

export interface ConvergenceContractCase {
  name: string;
  run(): Promise<void>;
}

export function buildConvergenceContractCases(
  createFixture: ConvergenceContractFixtureBuilder
): readonly ConvergenceContractCase[] {
  const withFixture = async (body: (f: ConvergenceContractFixture) => Promise<void>): Promise<void> => {
    const fixture = await createFixture();
    try {
      await body(fixture);
    } finally {
      await fixture.cleanup?.();
    }
  };

  return [
    {
      name: 'advances across stages without stalling, stalls on identical SAW repeat, preserves dead-ends, and resets cleanly',
      run: () =>
        withFixture(async ({ convergence, ctx, otherTenantCtx }) => {
          // Stage 1: syntax check fails with 1 error (3 checks not run)
          const a1 = await convergence.recordAttempt(ctx, {
            scopeId: 'conv-1',
            attemptKey: 'att-1',
            expected: 'All checks pass',
            fence: ['src/module.ts'],
            stageReached: 'parse',
            notRunCount: 3,
            failureSignatures: ['SYNTAX_ERR:line10'],
            saw: 'Parse error at line 10',
          });
          assert.equal(a1.status, 'active');
          assert.equal(a1.attempts.length, 1);

          // Stage 2: progresses to unit check with 3 failures -> different SAW hash -> does NOT stall
          const a2 = await convergence.recordAttempt(ctx, {
            scopeId: 'conv-1',
            attemptKey: 'att-2',
            stageReached: 'verify',
            notRunCount: 0,
            failureSignatures: ['ASSERT_A', 'ASSERT_B', 'ASSERT_C'],
            saw: '3 assertions failed',
          });
          assert.equal(a2.status, 'active');
          assert.equal(a2.attempts.length, 2);
          assert.notEqual(a1.latestSawHash, a2.latestSawHash);
          // Cumulative dead-ends never overwrite attempt 1
          assert.equal(a2.attempts[0]!.stageReached, 'parse');

          // Duplicate attemptKey is idempotent and never double-increments sawCounts
          const dup = await convergence.recordAttempt(ctx, {
            scopeId: 'conv-1',
            attemptKey: 'att-2',
            stageReached: 'verify',
            notRunCount: 0,
            failureSignatures: ['ASSERT_A', 'ASSERT_B', 'ASSERT_C'],
            saw: '3 assertions failed',
          });
          assert.equal(dup.status, 'active');
          assert.equal(dup.attempts.length, 2);

          // Identical SAW fingerprint repeated -> stalls!
          const a3 = await convergence.recordAttempt(ctx, {
            scopeId: 'conv-1',
            attemptKey: 'att-3',
            stageReached: 'verify',
            notRunCount: 0,
            failureSignatures: ['ASSERT_C', 'ASSERT_A', 'ASSERT_B'],
            saw: 'Same 3 assertions failed again',
          });
          assert.equal(a3.status, 'stalled');
          assert.equal(a3.attempts.length, 3);
          assert.ok(a3.stalledAt);

          // Tenant isolation
          assert.equal(await convergence.getLedger(otherTenantCtx, 'conv-1'), undefined);
          assert.deepEqual(await convergence.listLedgers(otherTenantCtx), []);

          // Reset clears stall so work can resume
          const reset = await convergence.resetScope(ctx, 'conv-1');
          assert.equal(reset?.status, 'active');
          assert.deepEqual(reset?.sawCounts, {});
        }),
    },
    {
      name: 'a non-provisional record replaces a provisional one with the same attemptKey, never the reverse',
      run: () =>
        withFixture(async ({ convergence, ctx }) => {
          const generic = { stageReached: 'task', failureSignatures: ['RED'], haltCode: 'RED', saw: 'Task ended failed.' };
          // Two generic records of different attempts share a fingerprint: on their own they stall.
          const p1 = await convergence.recordAttempt(ctx, { scopeId: 'conv-p', attemptKey: 'k1', provisional: true, ...generic });
          assert.equal(p1.status, 'active');
          assert.equal(p1.attempts[0]!.provisional, true);

          // The richer record of attempt k1 replaces the generic one in place.
          const r1 = await convergence.recordAttempt(ctx, {
            scopeId: 'conv-p',
            attemptKey: 'k1',
            stepId: 'build',
            stageReached: 'build',
            failureSignatures: ['RED'],
            haltCode: 'RED',
            saw: 'Build assertion failed.',
          });
          assert.equal(r1.attempts.length, 1);
          assert.equal(r1.attempts[0]!.attempt, 1);
          assert.equal(r1.attempts[0]!.stageReached, 'build');
          assert.equal(r1.attempts[0]!.provisional, undefined);
          assert.equal(r1.sawCounts[p1.attempts[0]!.sawHash], undefined);
          assert.equal(r1.sawCounts[r1.attempts[0]!.sawHash], 1);

          // A generic record arriving after the richer one is a no-op.
          const late = await convergence.recordAttempt(ctx, { scopeId: 'conv-p', attemptKey: 'k1', provisional: true, ...generic });
          assert.deepEqual(late, r1);

          // So the next generic record (another attempt) does not meet a stale twin and stall.
          const p2 = await convergence.recordAttempt(ctx, { scopeId: 'conv-p', attemptKey: 'k2', provisional: true, ...generic });
          assert.equal(p2.status, 'active');
          assert.equal(p2.attempts.length, 2);
          // A second provisional record of k2 is a no-op too.
          const p2again = await convergence.recordAttempt(ctx, { scopeId: 'conv-p', attemptKey: 'k2', provisional: true, ...generic });
          assert.deepEqual(p2again, p2);
        }),
    },
  ];
}
