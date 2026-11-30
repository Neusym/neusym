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

export interface ConstraintsRuntime {
  readonly handles: RuntimeHandles;
  readonly staticSets: ConstraintSetVersionRecord[];
  readonly shadowOverrides: Map<string, string>;
}
