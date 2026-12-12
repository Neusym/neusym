import type {
  ExecutorStreamEvent,
  HarnessArtifactRef,
  RunManifestRecord,
  StepTraceBlobRef,
} from '@neusym/contract-executor';
import type { ModelMessage, ModelPrices } from '@neusym/contract-model';
import type { ToolInvocationResult } from '@neusym/contract-tools';
import type { RuntimeHandles } from '@neusym/sdk';
import type { STATE_FORMAT } from './constants.js';

/** What a step's model costs: its prices when known, and whether a model it may call has none (§7 #13). */
export interface StepPricing {
  readonly prices?: ModelPrices;
  readonly unpriced: boolean;
}

/**
 * What a run is pinned to: everything the harness controls that changes how a run behaves.
 * Runs with the same `manifestId` ran the same setup, so outcomes can be compared and grouped by it.
 */
export type RunManifest = RunManifestRecord;

/** One tool call of a model turn, as the model proposed it. */
export interface TurnCall {
  readonly id: string;
  readonly toolName: string;
  readonly args: Record<string, unknown>;
  readonly argsParseError?: string;
}

/**
 * A model turn whose tool calls stopped at one that waits on a signal (a commit action's approval).
 * Calls before `next` are answered in the conversation; the call at `next` and those after it are not.
 */
export interface PendingTurn {
  readonly calls: readonly TurnCall[];
  readonly next: number;
  readonly wait: { readonly kind: string; readonly ref: string };
  /** Results already produced by parallel batch siblings after `next` before `next` parked. */
  readonly precomputed?: Readonly<Record<string, ToolInvocationResult>>;
}

/** What the harness needs to resume a run: the conversation so far and the steps' tool-call signatures. */
export interface HarnessState {
  readonly format: typeof STATE_FORMAT;
  readonly traceId?: string;
  readonly messages: readonly ModelMessage[];
  readonly toolCallSignatures: readonly string[];
  readonly activeHarnessRefs?: readonly HarnessArtifactRef[];
  readonly stepTraceBlobs?: readonly StepTraceBlobRef[];
  /** Incremental context delta IDs already applied to this run (KV-cache-safe append tracking). */
  readonly seenDeltaIds?: readonly string[];
  readonly appliedSignalKey?: string;
  /** Consecutive `TOKENS_RESERVED` requeues at `step` (cleared once a step's guards pass). */
  readonly tokenRequeues?: { readonly step: number; readonly count: number };
  /** How many times the run was put back in the queue for a model provider's limit (`maxLimitRequeues`). */
  readonly limitRequeues?: number;
  /** Number of non-terminal completion refusals fed back to the model in this run. */
  readonly completionRetries?: number;
  /** The turn the run parked in, waiting on one of its calls; the run resumes it before anything else. */
  readonly pendingTurn?: PendingTurn;
}

export interface ParsedBlobAttachment {
  readonly sha256: string;
  readonly mediaType: string;
  readonly filename?: string;
  readonly caption?: string;
  readonly sizeBytes?: number;
}

export interface HarnessRuntime {
  readonly handles: RuntimeHandles;
  readonly maxSteps: number;
  readonly loopRepeatThreshold: number;
  readonly maxTokenRequeues: number;
  /** Provider-limit requeues a run may take before it halts (`maxLimitRequeues`). */
  readonly maxLimitRequeues: number;
  /** How long runs wait for a provider limit that came without a reset time (`limitWaitMs`). */
  readonly limitWaitMs: number;
  /** The longest wait for a provider limit (`maxLimitWaitMs`). */
  readonly maxLimitWaitMs: number;
  readonly maxSeenToolChars: number;
  readonly synthesizeOnMaxSteps: boolean;
  readonly externalProxyBilling: boolean;
  readonly maxParallelToolCalls: number;
  readonly maxAttachmentBytes: number;
  readonly configuredMaxContextTokens: number;
  readonly keepRecentTurns: number;
  readonly watchdogIntervalMs: number;
  readonly maxCompletionRetries: number;
  readonly recordStepBlobs: boolean;
  readonly enableContextDelta: boolean;
  readonly allowSessionOverlayRoles: readonly string[];
  readonly streamListeners: Set<(event: ExecutorStreamEvent) => void>;
}
