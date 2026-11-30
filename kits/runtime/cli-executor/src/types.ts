import type { AgentDefRecord } from '@neusym/contract-executor';
import type { ArchiveConflictStrategy } from '@neusym/contract-runner';
import type { RuntimeHandles } from '@neusym/sdk';
import type { STATE_FORMAT } from './constants.js';

export interface SessionRefusal {
  readonly code: string;
  readonly message: string;
}

export interface StoredAgentDefHead {
  readonly kind: 'head';
  readonly latestVersion: number;
}

export interface StoredAgentDefDoc extends AgentDefRecord {
  readonly kind: 'def';
}

export interface StoredActiveAgentDefPointer {
  readonly kind: 'active';
  readonly pointerName: string;
  readonly agentDefId: string;
  readonly version: number;
  readonly releaseId?: string;
  readonly activatedAt: string;
  readonly activatedBy?: string;
}

export interface CliExecutorState {
  readonly format: typeof STATE_FORMAT;
  readonly baseDigestSha256?: string;
  readonly tokenRequeues?: { readonly step: number; readonly count: number };
  readonly leaseRequeues?: { readonly step: number; readonly count: number };
}

export interface SessionSourceSpec {
  readonly workspace?: string;
  readonly baseDir?: string;
  readonly excludeDirs?: readonly string[];
  readonly replaceDefaultExcludes?: boolean;
  readonly excludePatterns?: readonly string[];
  readonly exportIgnoreDirs?: readonly string[];
  readonly applyArchiveArtifactId?: string;
  readonly applyArchiveArtifactIds?: readonly string[];
  readonly archiveConflictStrategy?: ArchiveConflictStrategy;
}

export interface LeaseSpec {
  readonly resourceScope: string;
  readonly paths: readonly string[];
  readonly mode?: 'exclusive' | 'symbol-write';
  readonly ttlMs?: number;
}

export interface WatchdogAbortReason {
  readonly kind: 'kill_switch' | 'budget' | 'lease_lost' | 'blackboard_lease';
  readonly code: string;
  readonly reason: string;
}

export interface CliExecutorRuntime {
  readonly handles: RuntimeHandles;
  readonly adapter: string;
  readonly configuredImage: string | undefined;
  readonly timeoutMs: number;
  readonly watchdogIntervalMs: number;
  readonly sessionTtlMs: number;
  readonly defaultSession: SessionSourceSpec | undefined;
  readonly billingMode: "local" | "external-proxy";
  readonly externalProxyBilling: boolean;
  readonly relaySocketPath: string | undefined;
  readonly maxRawStreamBytes: number;
  readonly maxTokenRequeues: number;
  readonly requireBlackboardLease: boolean;
  readonly enforceLeasePaths: boolean;
  readonly leaseConflictBehavior: "fail" | "requeue";
  readonly maxLeaseRequeues: number;
  readonly leaseTtlMs: number;
}
