import type { BlackboardContractRecord, BlackboardNoteRecord, PathLease } from '@nsym/contract-blackboard';
import type { TasksPort } from '@nsym/contract-tasks';
import type { RuntimeHandles } from '@nsym/sdk';

export interface StoredLeaseDoc extends PathLease {
  readonly tenantId: string;
}

export interface StoredContractDoc extends BlackboardContractRecord {
  readonly tenantId: string;
}

export interface StoredNoteDoc extends BlackboardNoteRecord {
  readonly tenantId: string;
}

export interface StoredWaitEdgeDoc {
  readonly id: string;
  readonly tenantId: string;
  readonly waiterRunId: string;
  readonly holderRunIds: readonly string[];
  readonly resourceScope: string;
  readonly waiterAgeMs: number;
  readonly expiresAtMs: number;
}

export interface LockDoc {
  readonly resourceScope: string;
  readonly leases: readonly PathLease[];
}

export interface BlackboardKitConfig {
  maxLeaseTtlMs?: number;
  defaultLeaseTtlMs?: number;
  maxCasRetries?: number;
}

export interface BlackboardRuntime {
  readonly handles: RuntimeHandles;
  readonly maxLeaseTtlMs: number;
  readonly defaultLeaseTtlMs: number;
  readonly maxCasRetries: number;
  readonly tasks: TasksPort;
}
