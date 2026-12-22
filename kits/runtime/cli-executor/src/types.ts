import type {
  HarnessArtifactRef,
  RedactedCliLiveUpdate,
  RedactedCliReplyFollowUp,
  RedactedCliToolCall,
} from '@neusym/contract-executor';
import type { ArchiveConflictStrategy, RunnerMountSpec } from '@neusym/contract-runner';
import type { RuntimeHandles } from '@neusym/sdk';
import type { STATE_FORMAT } from './constants.js';

export interface SessionRefusal {
  readonly code: string;
  readonly message: string;
}

export interface CliExecutorState {
  readonly format: typeof STATE_FORMAT;
  readonly traceId?: string;
  readonly baseDigestSha256?: string;
  readonly activeHarnessRefs?: readonly HarnessArtifactRef[];
  readonly cliToolCalls?: readonly RedactedCliToolCall[];
  /** What live updates sent into the agent's running turn (`liveUpdateIntervalMs`). */
  readonly liveUpdates?: readonly RedactedCliLiveUpdate[];
  /** Follow-up prompts sent because the agent's final reply did not fit (`replyFollowUps`). */
  readonly replyFollowUps?: readonly RedactedCliReplyFollowUp[];
  readonly streamBlobSha256?: string;
  readonly tokenRequeues?: { readonly step: number; readonly count: number };
  readonly leaseRequeues?: { readonly step: number; readonly count: number };
  /** How many times the run was put back in the queue for a provider limit (`maxLimitRequeues`). */
  readonly limitRequeues?: number;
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
  /** `tools@1` tools offered to the CLI agent during a run (`runTools` config); empty: none. */
  readonly runTools: readonly string[];
  /** How often new context is sent into the running turn (`liveUpdateIntervalMs`); 0: never. */
  readonly liveUpdateIntervalMs: number;
  /** Read-only host folders mounted into every session (`sessionMounts` config); empty: none. */
  readonly sessionMounts: readonly RunnerMountSpec[];
  /** Provider-limit requeues a run may take before it halts (`maxLimitRequeues`). */
  readonly maxLimitRequeues: number;
  /** How long runs wait for a provider limit that came without a reset time (`limitWaitMs`). */
  readonly limitWaitMs: number;
  /** The longest wait for a provider limit, whatever reset time it gave (`maxLimitWaitMs`). */
  readonly maxLimitWaitMs: number;
  /** Follow-up prompts a run sends when the final reply does not fit the task's outputSchema (`replyFollowUps`); 0: none. */
  readonly replyFollowUps: number;
}
