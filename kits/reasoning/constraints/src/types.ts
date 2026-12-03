import type { ActiveConstraintSetPointer, ConstraintSetVersionRecord } from '@neusym/contract-constraints';
import type { RuntimeHandles } from '@neusym/sdk';

export interface StoredHead {
  readonly kind: 'head';
  readonly name: string;
  readonly latestVersion: number;
}

export interface StoredConstraintSet extends ConstraintSetVersionRecord {
  readonly kind: 'constraint_set';
}

export interface StoredActivePointer extends ActiveConstraintSetPointer {
  readonly kind: 'active';
}

/**
 * The candidate versions bound for one shadow trace (`setShadowConstraintSetOverride`), at most one
 * per set name, so a bundle with several sets replays all of them.
 */
export interface StoredShadowOverrides {
  readonly kind: 'shadow';
  readonly traceId: string;
  readonly candidates: readonly { readonly name: string; readonly versionId: string }[];
  readonly updatedAtMs: number;
}

export interface ConstraintsRuntime {
  readonly handles: RuntimeHandles;
  readonly staticSets: ConstraintSetVersionRecord[];
}
