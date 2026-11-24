import assert from 'node:assert/strict';
import type { EventContract, PortContract, RuntimeContext } from '@nsym/sdk';
import contractJson from '../contract.json' with { type: 'json' };

export const BLACKBOARD_PORT = 'blackboard@1' as const;

export const BLACKBOARD_CONTRACT: PortContract = {
  port: BLACKBOARD_PORT,
  kind: 'kit',
  capabilities: contractJson.capabilities,
  description: contractJson.description,
};

export const EVENT_BLACKBOARD_CHANGED = 'blackboard.changed' as const;

export const BLACKBOARD_EVENTS: readonly EventContract[] =
  contractJson.events as readonly EventContract[];

export const CODE_RESOURCE_LOCK_CONFLICT = 'RESOURCE_LOCK_CONFLICT' as const;
export const CODE_INVALID_LEASE_PATH = 'INVALID_LEASE_PATH' as const;

export const BLACKBOARD_ACQUIRE_TOOL = 'blackboard.acquire' as const;
export const BLACKBOARD_RELEASE_TOOL = 'blackboard.release' as const;
export const BLACKBOARD_LIST_TOOL = 'blackboard.list' as const;

export type BlackboardChangedAction = 'acquired' | 'renewed' | 'released';

/**
 * Payload for `blackboard.changed`. Carries the scope, holder and action — never leased paths.
 */
export interface BlackboardChangedPayload {
  readonly resourceScope: string;
  readonly holderRunId: string;
  readonly holderTaskId?: string;
  readonly leaseId: string;
  readonly action: BlackboardChangedAction;
}

export interface PathLease {
  readonly id: string;
  readonly resourceScope: string;
  readonly holderRunId: string;
  readonly holderTaskId?: string;
  /** Normalized case-sensitive paths. An empty string represents the whole scope. */
  readonly paths: readonly string[];
  readonly acquiredAtMs: number;
  readonly expiresAtMs: number;
}

export interface AcquireLeaseInput {
  readonly resourceScope: string;
  readonly paths: readonly string[];
  readonly ttlMs?: number;
  /** Defaults to `ctx.runId`; a call with neither is refused. */
  readonly holderRunId?: string;
}

export type AcquireLeaseResult =
  | { readonly ok: true; readonly lease: PathLease }
  | {
      readonly ok: false;
      readonly code: typeof CODE_RESOURCE_LOCK_CONFLICT;
      readonly conflictsWith: readonly PathLease[];
    };

export interface ListLeasesFilter {
  readonly resourceScope?: string;
  readonly holderTaskId?: string;
  readonly limit?: number;
}

export interface BlackboardPort {
  acquireLease(ctx: RuntimeContext, input: AcquireLeaseInput): Promise<AcquireLeaseResult>;
  renewLease(ctx: RuntimeContext, leaseId: string, ttlMs?: number): Promise<PathLease | undefined>;
  releaseLease(ctx: RuntimeContext, leaseId: string): Promise<boolean>;
  listLeases(ctx: RuntimeContext, filter: ListLeasesFilter): Promise<readonly PathLease[]>;
}

function invalidLeasePath(message: string): Error & { code: typeof CODE_INVALID_LEASE_PATH } {
  return Object.assign(new Error(message), { code: CODE_INVALID_LEASE_PATH });
}

/**
 * Pure path normalization shared by `blackboard@1` providers and callers.
 *
 * Rules:
 * - Paths are **case-sensitive** (`Domains/Billing` and `domains/billing` are distinct paths).
 * - Leading and trailing whitespace is trimmed.
 * - Backslashes (`\`), NUL bytes (`\0`), and `*` inside a longer path are rejected with
 *   `INVALID_LEASE_PATH`.
 * - The inputs `*`, `/`, `.`, and `''` represent the whole scope and normalize to `''`.
 * - Segments are split on `/`; empty and `.` segments are dropped; any `..` segment is rejected
 *   with `INVALID_LEASE_PATH` (while names containing `..` as part of a larger segment, such as
 *   `a..b`, are allowed).
 */
export function normalizeLeasePath(path: string): string {
  if (typeof path !== 'string') {
    throw invalidLeasePath('Lease path must be a string.');
  }
  const trimmed = path.trim();
  if (trimmed.includes('\\')) {
    throw invalidLeasePath(`Lease path "${path}" must not contain backslashes.`);
  }
  if (trimmed.includes('\0')) {
    throw invalidLeasePath('Lease path must not contain NUL bytes.');
  }
  if (trimmed === '' || trimmed === '*' || trimmed === '/' || trimmed === '.') {
    return '';
  }
  if (trimmed.includes('*')) {
    throw invalidLeasePath(`Lease path "${path}" may only use "*" as the whole scope.`);
  }
  const segments: string[] = [];
  for (const segment of trimmed.split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      throw invalidLeasePath(`Lease path "${path}" must not contain ".." segments.`);
    }
    segments.push(segment);
  }
  return segments.join('/');
}

/**
 * Pure overlap check for two lease paths. Both inputs are normalized via `normalizeLeasePath`.
 *
 * Paths are **case-sensitive**. Two paths overlap when either normalizes to `''` (whole scope),
 * when they are equal, or when one followed by `/` is a prefix of the other.
 */
export function leasePathsOverlap(a: string, b: string): boolean {
  const na = normalizeLeasePath(a);
  const nb = normalizeLeasePath(b);
  if (na === '' || nb === '') return true;
  if (na === nb) return true;
  return na.startsWith(`${nb}/`) || nb.startsWith(`${na}/`);
}

// ---------------------------------------------------------------------------
// Reusable contract test suite — every `blackboard@1` provider must pass it.
// ---------------------------------------------------------------------------

export interface BlackboardContractFixture {
  readonly blackboard: BlackboardPort;
  readonly ctxRunA: RuntimeContext;
  readonly ctxRunB: RuntimeContext;
  /** A context with neither a run id nor a task id (a host). */
  readonly ctxNoRun: RuntimeContext;
  readonly otherTenantCtx: RuntimeContext;
  advanceMs(ms: number): void;
  cleanup(): Promise<void>;
}

export interface BlackboardContractCase {
  readonly name: string;
  run(): Promise<void>;
}

export function buildBlackboardContractCases(
  setup: () => Promise<BlackboardContractFixture>
): readonly BlackboardContractCase[] {
  return [
    {
      name: 'acquires, extends for same run, detects conflicts for other runs, and releases cleanly',
      async run() {
        const f = await setup();
        try {
          const first = await f.blackboard.acquireLease(f.ctxRunA, {
            resourceScope: 'scope:main',
            paths: ['domains/billing'],
            ttlMs: 10_000,
          });
          assert.equal(first.ok, true);
          assert.deepEqual(first.lease.paths, ['domains/billing']);

          // Overlapping path from another run conflicts
          const conflict = await f.blackboard.acquireLease(f.ctxRunB, {
            resourceScope: 'scope:main',
            paths: ['domains/billing/invoice.json'],
            ttlMs: 10_000,
          });
          assert.equal(conflict.ok, false);
          assert.equal(conflict.code, CODE_RESOURCE_LOCK_CONFLICT);
          assert.equal(conflict.conflictsWith.length, 1);
          assert.equal(conflict.conflictsWith[0]?.id, first.lease.id);

          // Non-overlapping path from another run succeeds
          const disjoint = await f.blackboard.acquireLease(f.ctxRunB, {
            resourceScope: 'scope:main',
            paths: ['domains/billing-extra'],
            ttlMs: 10_000,
          });
          assert.equal(disjoint.ok, true);

          // Same run re-acquiring overlapping path extends its own lease
          f.advanceMs(2_000);
          const extended = await f.blackboard.acquireLease(f.ctxRunA, {
            resourceScope: 'scope:main',
            paths: ['domains/billing/invoice.json'],
            ttlMs: 15_000,
          });
          assert.equal(extended.ok, true);
          assert.equal(extended.lease.id, first.lease.id);
          assert.ok(extended.lease.expiresAtMs > first.lease.expiresAtMs);

          // Releasing allows run B to acquire
          const released = await f.blackboard.releaseLease(f.ctxRunA, first.lease.id);
          assert.equal(released, true);
          const afterRelease = await f.blackboard.acquireLease(f.ctxRunB, {
            resourceScope: 'scope:main',
            paths: ['domains/billing/invoice.json'],
            ttlMs: 10_000,
          });
          assert.equal(afterRelease.ok, true);
        } finally {
          await f.cleanup();
        }
      },
    },
    {
      name: 'normalizes paths, rejects invalid paths, and treats whole scope as overlapping everything',
      async run() {
        const f = await setup();
        try {
          const base = await f.blackboard.acquireLease(f.ctxRunA, {
            resourceScope: 'scope:norm',
            paths: ['a/b'],
            ttlMs: 10_000,
          });
          assert.equal(base.ok, true);

          for (const variant of ['a//b', './a/b', 'a/./b']) {
            const c = await f.blackboard.acquireLease(f.ctxRunB, {
              resourceScope: 'scope:norm',
              paths: [variant],
              ttlMs: 10_000,
            });
            assert.equal(c.ok, false, `expected conflict for ${variant}`);
            assert.equal(c.code, CODE_RESOURCE_LOCK_CONFLICT);
          }

          // Case-sensitive: A/b does not conflict with a/b
          const upper = await f.blackboard.acquireLease(f.ctxRunB, {
            resourceScope: 'scope:norm',
            paths: ['A/b'],
            ttlMs: 10_000,
          });
          assert.equal(upper.ok, true);

          // Whole scope conflicts with existing leases and vice versa
          const wholeConflict = await f.blackboard.acquireLease(f.ctxRunB, {
            resourceScope: 'scope:norm',
            paths: ['*'],
            ttlMs: 10_000,
          });
          assert.equal(wholeConflict.ok, false);

          const wholeClean = await f.blackboard.acquireLease(f.ctxRunA, {
            resourceScope: 'scope:whole',
            paths: ['*'],
            ttlMs: 10_000,
          });
          assert.equal(wholeClean.ok, true);
          assert.deepEqual(wholeClean.lease.paths, ['']);
          const blockedByWhole = await f.blackboard.acquireLease(f.ctxRunB, {
            resourceScope: 'scope:whole',
            paths: ['deep/nested/item.json'],
            ttlMs: 10_000,
          });
          assert.equal(blockedByWhole.ok, false);

          // Invalid paths rejected with INVALID_LEASE_PATH
          for (const bad of ['../a', 'a/../b', 'a\\b', 'domains/*', 'a\0b']) {
            await assert.rejects(
              f.blackboard.acquireLease(f.ctxRunA, { resourceScope: 'scope:bad', paths: [bad], ttlMs: 10_000 }),
              (err: unknown) => (err as { code?: string }).code === CODE_INVALID_LEASE_PATH
            );
          }

          // Missing both holderRunId and ctx.runId is refused
          await assert.rejects(
            f.blackboard.acquireLease(f.ctxNoRun, { resourceScope: 'scope:norun', paths: ['a'], ttlMs: 10_000 })
          );
        } finally {
          await f.cleanup();
        }
      },
    },
    {
      name: 'only the holder renews or releases a lease: another run, or a caller with no run or task id, cannot',
      async run() {
        const f = await setup();
        try {
          const acq = await f.blackboard.acquireLease(f.ctxRunA, {
            resourceScope: 'scope:owner',
            paths: ['docs'],
            ttlMs: 10_000,
          });
          assert.equal(acq.ok, true);
          for (const intruder of [f.ctxNoRun, f.ctxRunB]) {
            assert.equal(await f.blackboard.renewLease(intruder, acq.lease.id, 20_000), undefined);
            assert.equal(await f.blackboard.releaseLease(intruder, acq.lease.id), false);
          }
          const held = await f.blackboard.listLeases(f.ctxRunA, { resourceScope: 'scope:owner' });
          assert.deepEqual(
            held.map((l) => [l.id, l.expiresAtMs]),
            [[acq.lease.id, acq.lease.expiresAtMs]]
          );
          // The lease still blocks another run, and its holder can still release it.
          const blocked = await f.blackboard.acquireLease(f.ctxRunB, { resourceScope: 'scope:owner', paths: ['docs/a.md'] });
          assert.equal(blocked.ok, false);
          assert.equal(await f.blackboard.releaseLease(f.ctxRunA, acq.lease.id), true);
        } finally {
          await f.cleanup();
        }
      },
    },
    {
      name: 'handles renewal, expiry, listLeases filtering, and tenant isolation',
      async run() {
        const f = await setup();
        try {
          const acq = await f.blackboard.acquireLease(f.ctxRunA, {
            resourceScope: 'scope:ttl',
            paths: ['docs/summary.md'],
            ttlMs: 5_000,
          });
          assert.equal(acq.ok, true);

          // Tenant isolation: another tenant can acquire the same scope/path and does not see tenant 1's leases
          const other = await f.blackboard.acquireLease(f.otherTenantCtx, {
            resourceScope: 'scope:ttl',
            paths: ['docs/summary.md'],
            ttlMs: 5_000,
          });
          assert.equal(other.ok, true);
          const otherListed = await f.blackboard.listLeases(f.otherTenantCtx, { resourceScope: 'scope:ttl' });
          assert.equal(otherListed.length, 1);
          assert.equal(otherListed[0]?.id, other.lease.id);

          // Renew extends TTL
          f.advanceMs(3_000);
          const renewed = await f.blackboard.renewLease(f.ctxRunA, acq.lease.id, 10_000);
          assert.ok(renewed);
          assert.equal(renewed!.expiresAtMs, acq.lease.acquiredAtMs + 13_000);

          // Advance past expiry: listLeases omits expired lease and run B can now acquire
          f.advanceMs(10_001);
          const listedExpired = await f.blackboard.listLeases(f.ctxRunA, { resourceScope: 'scope:ttl' });
          assert.equal(listedExpired.length, 0);
          const renewedExpired = await f.blackboard.renewLease(f.ctxRunA, acq.lease.id, 5_000);
          assert.equal(renewedExpired, undefined);

          const reacquired = await f.blackboard.acquireLease(f.ctxRunB, {
            resourceScope: 'scope:ttl',
            paths: ['docs/summary.md'],
            ttlMs: 5_000,
          });
          assert.equal(reacquired.ok, true);
        } finally {
          await f.cleanup();
        }
      },
    },
  ];
}
