import type { BlackboardContractRecord, BlackboardNoteRecord, PathLease } from '@neusym/contract-blackboard';
import type { TasksPort } from '@neusym/contract-tasks';
import type { RuntimeHandles } from '@neusym/sdk';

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
  /** The last fencing token this scope handed out; it only ever grows. */
  readonly fencingCounter?: number;
}

export interface BlackboardKitConfig {
  maxLeaseTtlMs?: number;
  defaultLeaseTtlMs?: number;
  maxCasRetries?: number;
  contractToolAuthor?: 'agent' | 'system';
}

export interface BlackboardRuntime {
  readonly handles: RuntimeHandles;
  readonly maxLeaseTtlMs: number;
  readonly defaultLeaseTtlMs: number;
  readonly maxCasRetries: number;
  /** Who a contract published through `blackboard.contract_publish` is recorded as. */
  readonly contractToolAuthor: 'agent' | 'system';
  readonly tasks: TasksPort;
}
