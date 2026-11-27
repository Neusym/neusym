import { leasePathsOverlap, parseLeaseTarget } from '@nsym/contract-blackboard';
import type { RuntimeContext } from '@nsym/sdk';
import { CONTRACTS_COLLECTION, MAX_LIST_LIMIT } from './constants.js';
import type { BlackboardRuntime, StoredContractDoc } from './types.js';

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
