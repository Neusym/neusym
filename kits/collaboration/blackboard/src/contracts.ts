import { leasePathsOverlap, parseLeaseTarget, type PathLease } from '@neusym/contract-blackboard';
import type { RuntimeContext } from '@neusym/sdk';
import { CONTRACTS_COLLECTION, MAX_LIST_LIMIT } from './constants.js';
import { toPublicLease } from './helpers.js';
import { effectiveModeOf, holdsLease } from './lease-rules.js';
import type { BlackboardRuntime, StoredContractDoc } from './types.js';

/**
 * The live write leases (`exclusive` / `symbol-write`) held by runs other than the caller's that
 * touch any of `boundPaths`: the leases that would keep writing under a freeze of those paths.
 */
export function foreignWriteLeasesOn(
  ctx: RuntimeContext,
  leases: readonly PathLease[],
  boundPaths: readonly string[],
  nowMs: number
): PathLease[] {
  return leases
    .map(toPublicLease)
    .filter(
      (l) =>
        l.expiresAtMs > nowMs &&
        effectiveModeOf(l) !== 'shared-read' &&
        !holdsLease(ctx, l) &&
        l.paths.some((target) => boundPaths.some((bound) => leasePathsOverlap(parseLeaseTarget(target).path, bound)))
    );
}

export async function findFrozenContractConflicts(
  rt: BlackboardRuntime,
  ctx: RuntimeContext,
  resourceScope: string,
  requestedTargets: readonly string[]
): Promise<readonly string[]> {
  const { handles } = rt;
  const store = handles.storeFor(ctx);
  const docs = await store.query<StoredContractDoc>(CONTRACTS_COLLECTION, {
    index: 'by_scope',
    values: [resourceScope],
    limit: MAX_LIST_LIMIT,
  });
  const blockedKeys: string[] = [];
  for (const doc of docs) {
    const ctr = doc.data;
    if (ctr.status !== 'active' || !ctr.frozen) continue;
    let overlaps = false;
    for (const reqTarget of requestedTargets) {
      const reqPath = parseLeaseTarget(reqTarget).path;
      for (const boundPath of ctr.boundPaths) {
        if (leasePathsOverlap(reqPath, boundPath)) {
          overlaps = true;
          break;
        }
      }
      if (overlaps) break;
    }
    if (overlaps) {
      blockedKeys.push(ctr.contractKey);
    }
  }
  return blockedKeys.sort();
}
