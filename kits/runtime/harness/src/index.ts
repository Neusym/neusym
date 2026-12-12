import { BLOBS_CONTRACT } from '@neusym/contract-blobs';
import { BUDGET_CONTRACT } from '@neusym/contract-budget';
import {
  EXECUTOR_CONTRACT,
  EXECUTOR_EVENTS,
  EXECUTOR_POINTS,
  EXECUTOR_PORT,
  type ExecutorStreamEvent,
} from '@neusym/contract-executor';
import { MODEL_CONTRACT } from '@neusym/contract-model';
import { MODEL_ROUTER_CONTRACT } from '@neusym/contract-model-router';
import { RELEASES_CONTRACT } from '@neusym/contract-releases';
import { REDACTOR_CONTRACT } from '@neusym/contract-redactor';
import { TASKS_CONTRACT } from '@neusym/contract-tasks';
import { TOOLS_CONTRACT } from '@neusym/contract-tools';
import type { KitDefinition } from '@neusym/sdk';
import { HARNESS_KIT } from './constants.js';
import { estimateInputTokens } from './estimate.js';
import { createExecutorPort } from './port.js';
import { buildSynthesisMessages, MAX_STEPS_SYNTHESIS_NOTE } from './synthesis.js';
import {
  compactMessagesForBudget,
  compactToolContent,
  DEFAULT_KEEP_RECENT_TURNS,
  DEFAULT_MAX_SEEN_TOOL_CHARS,
  trimSeenToolMessages,
  type ContextCompactionOptions,
} from './trim.js';
import type { HarnessRuntime } from './types.js';

export type { RunManifest } from './types.js';
export { HALT_REQUEUE_LIMIT_EXCEEDED, HARNESS_KIT } from './constants.js';

export {
  buildSynthesisMessages,
  compactMessagesForBudget,
  compactToolContent,
  DEFAULT_KEEP_RECENT_TURNS,
  DEFAULT_MAX_SEEN_TOOL_CHARS,
  estimateInputTokens,
  MAX_STEPS_SYNTHESIS_NOTE,
  trimSeenToolMessages,
  type ContextCompactionOptions,
};

export const harnessKit: KitDefinition = {
  manifest: HARNESS_KIT,
  contracts: {
    ports: [
      MODEL_CONTRACT,
      MODEL_ROUTER_CONTRACT,
      TOOLS_CONTRACT,
      TASKS_CONTRACT,
      BUDGET_CONTRACT,
      EXECUTOR_CONTRACT,
      REDACTOR_CONTRACT,
      BLOBS_CONTRACT,
      RELEASES_CONTRACT,
    ],
    points: EXECUTOR_POINTS,
    events: EXECUTOR_EVENTS,
  },
  create(handles, config) {
    const maxSteps = config.maxSteps as number;
    const loopRepeatThreshold = config.loopRepeatThreshold as number;
    const maxTokenRequeues = config.maxTokenRequeues as number;
    const maxLimitRequeues = (config.maxLimitRequeues as number | undefined) ?? 10;
    const limitWaitMs = (config.limitWaitMs as number | undefined) ?? 60_000;
    const maxLimitWaitMs = (config.maxLimitWaitMs as number | undefined) ?? 86_400_000;
    if (limitWaitMs > maxLimitWaitMs) {
      throw new Error(`harness limitWaitMs (${limitWaitMs}) must not exceed maxLimitWaitMs (${maxLimitWaitMs}).`);
    }
    const maxSeenToolChars = config.maxSeenToolChars as number;
    const synthesizeOnMaxSteps = config.synthesizeOnMaxSteps as boolean;
    const billingMode = (config.billingMode as 'local' | 'external-proxy' | undefined) ?? 'local';
    const externalProxyBilling = billingMode === 'external-proxy';
    const maxParallelToolCalls = Math.min(4, Math.max(1, (config.maxParallelToolCalls as number | undefined) ?? 1));
    const maxAttachmentBytes = Math.max(1024, (config.maxAttachmentBytes as number | undefined) ?? 10_485_760);
    const configuredMaxContextTokens = Math.max(0, (config.maxContextTokens as number | undefined) ?? 0);
    const keepRecentTurns = Math.max(1, (config.keepRecentTurns as number | undefined) ?? DEFAULT_KEEP_RECENT_TURNS);
    const watchdogIntervalMs = Math.max(0, (config.watchdogIntervalMs as number | undefined) ?? 5_000);
    const maxCompletionRetries = Math.max(0, (config.maxCompletionRetries as number | undefined) ?? 0);
    const recordStepBlobs = (config.recordStepBlobs as boolean | undefined) ?? false;
    const enableContextDelta = (config.enableContextDelta as boolean | undefined) ?? false;
    const allowSessionOverlayRoles = Array.isArray(config.allowSessionOverlayRoles)
      ? (config.allowSessionOverlayRoles as string[])
      : [];
    const streamListeners = new Set<(event: ExecutorStreamEvent) => void>();

    const rt: HarnessRuntime = {
      handles,
      maxSteps,
      loopRepeatThreshold,
      maxTokenRequeues,
      maxLimitRequeues,
      limitWaitMs,
      maxLimitWaitMs,
      maxSeenToolChars,
      synthesizeOnMaxSteps,
      externalProxyBilling,
      maxParallelToolCalls,
      maxAttachmentBytes,
      configuredMaxContextTokens,
      keepRecentTurns,
      watchdogIntervalMs,
      maxCompletionRetries,
      recordStepBlobs,
      enableContextDelta,
      allowSessionOverlayRoles,
      streamListeners,
    };
    const executorPort = createExecutorPort(rt);

    return {
      ports: { [EXECUTOR_PORT]: executorPort },
    };
  },
};

export function createHarnessKit(): KitDefinition {
  return harnessKit;
}

export default harnessKit;
