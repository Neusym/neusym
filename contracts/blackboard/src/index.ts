import assert from 'node:assert/strict';
import type { EventContract, PortContract, RuntimeContext } from '@neusym/sdk';
import contractJson from '../contract.json' with { type: 'json' };

export const BLACKBOARD_PORT = 'blackboard@1' as const;

export const BLACKBOARD_CONTRACT: PortContract = {
  port: BLACKBOARD_PORT,
  kind: 'kit',
  capabilities: contractJson.capabilities,
  description: contractJson.description,
};

export const EVENT_BLACKBOARD_CHANGED = 'blackboard.changed' as const;
export const EVENT_BLACKBOARD_CONTRACT_CHANGED = 'blackboard.contract_changed' as const;

export const BLACKBOARD_EVENTS: readonly EventContract[] =
  contractJson.events as readonly EventContract[];

export const CODE_RESOURCE_LOCK_CONFLICT = 'RESOURCE_LOCK_CONFLICT' as const;
export const CODE_DEADLOCK_YIELD = 'DEADLOCK_YIELD' as const;
export const CODE_INVALID_LEASE_PATH = 'INVALID_LEASE_PATH' as const;
export const CODE_CONTRACT_FROZEN = 'CONTRACT_FROZEN' as const;
export const CODE_BLACKBOARD_NOTE_LIMIT = 'BLACKBOARD_NOTE_LIMIT' as const;
export const BLACKBOARD_LIVE_SYNC_CONTEXT_KIND = 'blackboard.live_sync' as const;

export const BLACKBOARD_ACQUIRE_TOOL = 'blackboard.acquire' as const;
export const BLACKBOARD_RELEASE_TOOL = 'blackboard.release' as const;
export const BLACKBOARD_LIST_TOOL = 'blackboard.list' as const;
export const BLACKBOARD_CONTRACT_PUBLISH_TOOL = 'blackboard.contract_publish' as const;
export const BLACKBOARD_CONTRACT_LIST_TOOL = 'blackboard.contract_list' as const;
export const BLACKBOARD_NOTE_PUT_TOOL = 'blackboard.note_put' as const;
export const BLACKBOARD_NOTE_LIST_TOOL = 'blackboard.note_list' as const;

export type LeaseMode = 'exclusive' | 'shared-read' | 'symbol-write';
export type BlackboardChangedAction = 'acquired' | 'renewed' | 'released';
export type BlackboardContractAction = 'published' | 'revised' | 'invalidated';
export type BlackboardNoteKind = 'symbol_map' | 'constraint' | 'interface_spec' | 'discovery';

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

export interface BlackboardContractChangedPayload {
  readonly resourceScope: string;
  readonly contractKey: string;
  readonly version: number;
  readonly sha256: string;
  readonly action: BlackboardContractAction;
}

export interface PathLease {
  readonly id: string;
  readonly resourceScope: string;
  readonly holderRunId: string;
  readonly holderTaskId?: string;
  /** Normalized case-sensitive paths (or `<path>#<symbol>` for `symbol-write`). An empty string represents the whole scope. */
  readonly paths: readonly string[];
  /** Lock mode (defaults to `'exclusive'` when omitted). */
  readonly mode?: LeaseMode;
  readonly acquiredAtMs: number;
  readonly expiresAtMs: number;
  /**
   * Fencing token: a number the scope hands out in increasing order, one per acquisition (renewing
   * or extending a lease keeps it). Whatever acts on the leased paths can refuse work done under a
   * token lower than one it has already seen. 0 on a lease recorded before tokens existed.
   */
  readonly fencingToken: number;
}

export interface AcquireLeaseInput {
  readonly resourceScope: string;
  readonly paths: readonly string[];
  readonly mode?: LeaseMode;
  readonly allowFrozenContract?: boolean;
  readonly ttlMs?: number;
  /** Defaults to `ctx.runId`; a call with neither is refused. */
  readonly holderRunId?: string;
}

export type AcquireLeaseResult =
  | { readonly ok: true; readonly lease: PathLease }
  | {
      readonly ok: false;
      readonly code:
        | typeof CODE_RESOURCE_LOCK_CONFLICT
        | typeof CODE_CONTRACT_FROZEN
        | typeof CODE_DEADLOCK_YIELD;
      readonly conflictsWith: readonly PathLease[];
      readonly frozenContractKeys?: readonly string[];
      readonly deadlockCycleRunIds?: readonly string[];
    };

export interface ListLeasesFilter {
  readonly resourceScope?: string;
  readonly holderTaskId?: string;
  readonly limit?: number;
}

export interface BlackboardContractRecord {
  readonly id: string;
  readonly resourceScope: string;
  readonly contractKey: string;
  readonly boundPaths: readonly string[];
  readonly summary: string;
  readonly schemaOrSignature: Readonly<Record<string, unknown>>;
  readonly frozen: boolean;
  readonly status: 'active' | 'invalidated';
  readonly version: number;
  readonly sha256: string;
  readonly authorKind: 'system' | 'agent';
  readonly authorActorId?: string;
  /**
   * True when the version was published from tainted context (`PublishContractInput.tainted`): its
   * text may come from untrusted data, so it is never handed to an agent as trusted, whoever its
   * author. Absent on records written before the field existed and on clean publishes.
   */
  readonly tainted?: boolean;
  readonly invalidationReason?: string;
  readonly updatedAtMs: number;
}

export interface PublishContractInput {
  readonly resourceScope: string;
  readonly contractKey: string;
  readonly boundPaths: readonly string[];
  readonly summary: string;
  readonly schemaOrSignature: Readonly<Record<string, unknown>>;
  readonly freeze?: boolean;
  readonly allowRevision?: boolean;
  readonly authorKind?: 'system' | 'agent';
  /** The publisher's context is tainted (a tool call's `ToolInvokeEnv.tainted`); stored on the record. */
  readonly tainted?: boolean;
}

export interface ListContractsFilter {
  readonly resourceScope?: string;
  readonly contractKey?: string;
  readonly frozenOnly?: boolean;
  readonly includeInvalidated?: boolean;
  readonly limit?: number;
}

export interface BlackboardNoteRecord {
  readonly id: string;
  readonly resourceScope: string;
  readonly key: string;
  readonly kind: BlackboardNoteKind;
  readonly data: Readonly<Record<string, unknown>>;
  readonly authorRunId?: string;
  readonly authorTaskId?: string;
  readonly authorActorId?: string;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
  readonly expiresAtMs?: number;
}

export interface PutNoteInput {
  readonly resourceScope: string;
  readonly key: string;
  readonly kind: BlackboardNoteKind;
  readonly data: Readonly<Record<string, unknown>>;
  readonly ttlMs?: number;
}

export interface ListNotesFilter {
  readonly resourceScope?: string;
  readonly kind?: BlackboardNoteKind;
  readonly limit?: number;
}

export interface BlackboardPort {
  acquireLease(ctx: RuntimeContext, input: AcquireLeaseInput): Promise<AcquireLeaseResult>;
  renewLease(ctx: RuntimeContext, leaseId: string, ttlMs?: number): Promise<PathLease | undefined>;
  releaseLease(ctx: RuntimeContext, leaseId: string): Promise<boolean>;
  listLeases(ctx: RuntimeContext, filter: ListLeasesFilter): Promise<readonly PathLease[]>;
  publishContract(ctx: RuntimeContext, input: PublishContractInput): Promise<BlackboardContractRecord>;
  listContracts(ctx: RuntimeContext, filter?: ListContractsFilter): Promise<readonly BlackboardContractRecord[]>;
  invalidateContract(
    ctx: RuntimeContext,
    resourceScope: string,
    contractKey: string,
    reason: string
  ): Promise<BlackboardContractRecord | undefined>;
  putNote(ctx: RuntimeContext, input: PutNoteInput): Promise<BlackboardNoteRecord>;
  listNotes(ctx: RuntimeContext, filter?: ListNotesFilter): Promise<readonly BlackboardNoteRecord[]>;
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

const SYMBOL_NAME_RE = /^[A-Za-z_$][A-Za-z0-9_$.-]{0,127}$/;

export interface ParsedLeaseTarget {
  readonly path: string;
  readonly symbol?: string;
}

/**
 * Parses a lease target in `<normalizedPath>` or `<normalizedPath>#<symbolName>` format.
 * Rejects `#symbolName` on whole-scope `''` (`*`) or malformed symbol names with `INVALID_LEASE_PATH`.
 */
export function parseLeaseTarget(raw: string): ParsedLeaseTarget {
  if (typeof raw !== 'string') {
    throw invalidLeasePath('Lease target must be a string.');
  }
  const hashIdx = raw.indexOf('#');
  if (hashIdx === -1) {
    return { path: normalizeLeasePath(raw) };
  }
  if (raw.indexOf('#', hashIdx + 1) !== -1) {
    throw invalidLeasePath(`Lease target "${raw}" may contain at most one "#" symbol separator.`);
  }
  const rawPath = raw.slice(0, hashIdx);
  const symbol = raw.slice(hashIdx + 1).trim();
  const path = normalizeLeasePath(rawPath);
  if (path === '') {
    throw invalidLeasePath(`Symbol-scoped lease target "${raw}" cannot target the whole scope.`);
  }
  if (!SYMBOL_NAME_RE.test(symbol)) {
    throw invalidLeasePath(`Invalid lease symbol name "${symbol}" in "${raw}".`);
  }
  return { path, symbol };
}

/**
 * Validates and normalizes a lease target according to the requested `LeaseMode`.
 * - `exclusive`: rejects `#symbolName`.
 * - `symbol-write`: requires `#symbolName` on a non-empty file path.
 * - `shared-read`: accepts either plain path or `path#symbolName`.
 */
export function normalizeLeaseTarget(raw: string, mode: LeaseMode = 'exclusive'): string {
  const parsed = parseLeaseTarget(raw);
  if (mode === 'exclusive' && parsed.symbol !== undefined) {
    throw invalidLeasePath(`Exclusive lease "${raw}" cannot specify a "#symbol" suffix.`);
  }
  if (mode === 'symbol-write' && (parsed.symbol === undefined || parsed.path === '')) {
    throw invalidLeasePath(`symbol-write lease "${raw}" must specify "<filePath>#<symbolName>".`);
  }
  return parsed.symbol !== undefined ? `${parsed.path}#${parsed.symbol}` : parsed.path;
}

/**
 * Pure conflict matrix between two lease targets held by different runs.
 */
export function leaseTargetsConflict(
  aTarget: string,
  aMode: LeaseMode,
  bTarget: string,
  bMode: LeaseMode
): boolean {
  const a = parseLeaseTarget(aTarget);
  const b = parseLeaseTarget(bTarget);
  if (!leasePathsOverlap(a.path, b.path)) return false;

  if (aMode === 'shared-read' && bMode === 'shared-read') {
    return false;
  }
  if (aMode === 'symbol-write' && bMode === 'symbol-write') {
    // Different symbols on the exact same file are compatible!
    if (a.path === b.path && a.symbol !== undefined && b.symbol !== undefined && a.symbol !== b.symbol) {
      return false;
    }
    return true;
  }
  return true;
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
      name: 'hands out fencing tokens in increasing order per scope; renewing a lease keeps its token',
      async run() {
        const f = await setup();
        try {
          const take = async (ctx: RuntimeContext, paths: string[]) => {
            const acq = await f.blackboard.acquireLease(ctx, { resourceScope: 'scope:fence', paths, ttlMs: 10_000 });
            assert.equal(acq.ok, true);
            if (!acq.ok) throw new Error('unreachable');
            return acq.lease;
          };
          const a = await take(f.ctxRunA, ['a']);
          const b = await take(f.ctxRunB, ['b']);
          assert.ok(Number.isInteger(a.fencingToken) && a.fencingToken > 0);
          assert.ok(b.fencingToken > a.fencingToken);
          assert.equal((await f.blackboard.renewLease(f.ctxRunA, a.id, 20_000))?.fencingToken, a.fencingToken);
          assert.equal(await f.blackboard.releaseLease(f.ctxRunA, a.id), true);
          // Taken again after a release, the path gets a newer token than any before.
          const again = await take(f.ctxRunB, ['a']);
          assert.ok(again.fencingToken > b.fencingToken);
        } finally {
          await f.cleanup();
        }
      },
    },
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
    {
      name: 'supports shared-read concurrency, symbol-write non-overlapping symbols in the same file, and exclusive blocking',
      async run() {
        const f = await setup();
        try {
          // shared-read + shared-read -> compatible
          const rA = await f.blackboard.acquireLease(f.ctxRunA, {
            resourceScope: 'scope:modes',
            paths: ['src/checkout.js'],
            mode: 'shared-read',
            ttlMs: 10_000,
          });
          assert.equal(rA.ok, true);
          const rB = await f.blackboard.acquireLease(f.ctxRunB, {
            resourceScope: 'scope:modes',
            paths: ['src/checkout.js'],
            mode: 'shared-read',
            ttlMs: 10_000,
          });
          assert.equal(rB.ok, true);

          // symbol-write conflicts with shared-read on same file
          const swBlocked = await f.blackboard.acquireLease(f.ctxRunB, {
            resourceScope: 'scope:modes',
            paths: ['src/checkout.js#estimateCheckout'],
            mode: 'symbol-write',
            ttlMs: 10_000,
          });
          assert.equal(swBlocked.ok, false);
          assert.equal(swBlocked.code, CODE_RESOURCE_LOCK_CONFLICT);

          await f.blackboard.releaseLease(f.ctxRunA, rA.lease.id);
          await f.blackboard.releaseLease(f.ctxRunB, rB.lease.id);

          // symbol-write on disjoint symbols in the SAME file -> compatible!
          const symA = await f.blackboard.acquireLease(f.ctxRunA, {
            resourceScope: 'scope:modes',
            paths: ['src/checkout.js#estimateCheckout'],
            mode: 'symbol-write',
            ttlMs: 10_000,
          });
          assert.equal(symA.ok, true);
          assert.equal(symA.lease.mode, 'symbol-write');

          const symB = await f.blackboard.acquireLease(f.ctxRunB, {
            resourceScope: 'scope:modes',
            paths: ['src/checkout.js#summarizeOrder'],
            mode: 'symbol-write',
            ttlMs: 10_000,
          });
          assert.equal(symB.ok, true);

          // Same symbol in same file -> conflicts!
          const symSameConflict = await f.blackboard.acquireLease(f.ctxRunB, {
            resourceScope: 'scope:modes',
            paths: ['src/checkout.js#estimateCheckout'],
            mode: 'symbol-write',
            ttlMs: 10_000,
          });
          assert.equal(symSameConflict.ok, false);
          assert.equal(symSameConflict.code, CODE_RESOURCE_LOCK_CONFLICT);

          // exclusive blocks symbol-write
          const exclConflict = await f.blackboard.acquireLease(f.ctxRunB, {
            resourceScope: 'scope:modes',
            paths: ['src/checkout.js'],
            mode: 'exclusive',
            ttlMs: 10_000,
          });
          assert.equal(exclConflict.ok, false);

          // Invalid symbol syntax rejected
          await assert.rejects(
            f.blackboard.acquireLease(f.ctxRunA, {
              resourceScope: 'scope:modes',
              paths: ['src/checkout.js'],
              mode: 'symbol-write',
            }),
            (err: unknown) => (err as { code?: string }).code === CODE_INVALID_LEASE_PATH
          );
          await assert.rejects(
            f.blackboard.acquireLease(f.ctxRunA, {
              resourceScope: 'scope:modes',
              paths: ['src/checkout.js#foo'],
              mode: 'exclusive',
            }),
            (err: unknown) => (err as { code?: string }).code === CODE_INVALID_LEASE_PATH
          );
        } finally {
          await f.cleanup();
        }
      },
    },
    {
      name: 'enforces frozen contracts against write leases and manages revision, invalidation, and shared discovery notes',
      async run() {
        const f = await setup();
        try {
          const published = await f.blackboard.publishContract(f.ctxRunA, {
            resourceScope: 'scope:contracts',
            contractKey: 'discount-api',
            boundPaths: ['src/domain/discount.js'],
            summary: 'calculateDiscount returns { effectivePct, discountAmount, discountedSubtotal }',
            schemaOrSignature: { calculateDiscount: '(subtotal, opts) => {discountAmount,discountedSubtotal,effectivePct}' },
            freeze: true,
          });
          assert.equal(published.frozen, true);
          assert.equal(published.version, 1);

          // Write lease on bound path refused with CODE_CONTRACT_FROZEN
          const blocked = await f.blackboard.acquireLease(f.ctxRunB, {
            resourceScope: 'scope:contracts',
            paths: ['src/domain/discount.js'],
            mode: 'exclusive',
          });
          assert.equal(blocked.ok, false);
          assert.equal(blocked.code, CODE_CONTRACT_FROZEN);

          // shared-read is still allowed on frozen contract path
          const readOk = await f.blackboard.acquireLease(f.ctxRunB, {
            resourceScope: 'scope:contracts',
            paths: ['src/domain/discount.js'],
            mode: 'shared-read',
          });
          assert.equal(readOk.ok, true);

          // allowFrozenContract overrides the freeze guard
          const overrideOk = await f.blackboard.acquireLease(f.ctxRunA, {
            resourceScope: 'scope:contracts',
            paths: ['src/domain/discount.js#calculateDiscount'],
            mode: 'symbol-write',
            allowFrozenContract: true,
          });
          assert.equal(overrideOk.ok, false); // blocked by runB shared-read, not contract freeze
          assert.equal(overrideOk.code, CODE_RESOURCE_LOCK_CONFLICT);
          await f.blackboard.releaseLease(f.ctxRunB, readOk.lease.id);
          const overrideAfterRead = await f.blackboard.acquireLease(f.ctxRunA, {
            resourceScope: 'scope:contracts',
            paths: ['src/domain/discount.js#calculateDiscount'],
            mode: 'symbol-write',
            allowFrozenContract: true,
          });
          assert.equal(overrideAfterRead.ok, true);

          // Revision bumps version; invalidation lifts freeze
          const revised = await f.blackboard.publishContract(f.ctxRunA, {
            resourceScope: 'scope:contracts',
            contractKey: 'discount-api',
            boundPaths: ['src/domain/discount.js'],
            summary: 'v2 discount signature',
            schemaOrSignature: { calculateDiscount: '(subtotal, opts) => {discountTotal}' },
            freeze: true,
            allowRevision: true,
          });
          assert.equal(revised.version, 2);

          const invalidated = await f.blackboard.invalidateContract(
            f.ctxRunA,
            'scope:contracts',
            'discount-api',
            'superseded'
          );
          assert.equal(invalidated?.status, 'invalidated');
          assert.equal(invalidated?.version, 3);

          const activeContracts = await f.blackboard.listContracts(f.ctxRunA, {
            resourceScope: 'scope:contracts',
            frozenOnly: true,
          });
          assert.equal(activeContracts.length, 0);

          // Shared discovery notes: put, list, expiry, tenant isolation
          const note = await f.blackboard.putNote(f.ctxRunA, {
            resourceScope: 'scope:notes',
            key: 'symbol-map-checkout',
            kind: 'symbol_map',
            data: { exports: ['processCheckout'] },
            ttlMs: 5_000,
          });
          assert.equal(note.key, 'symbol-map-checkout');

          const listed = await f.blackboard.listNotes(f.ctxRunB, {
            resourceScope: 'scope:notes',
            kind: 'symbol_map',
          });
          assert.equal(listed.length, 1);
          assert.deepEqual(listed[0]?.data, { exports: ['processCheckout'] });

          // Tenant isolation
          const otherTenantNotes = await f.blackboard.listNotes(f.otherTenantCtx, {
            resourceScope: 'scope:notes',
          });
          assert.equal(otherTenantNotes.length, 0);

          // Expiry
          f.advanceMs(6_000);
          const expiredNotes = await f.blackboard.listNotes(f.ctxRunA, { resourceScope: 'scope:notes' });
          assert.equal(expiredNotes.length, 0);
        } finally {
          await f.cleanup();
        }
      },
    },
  ];
}
