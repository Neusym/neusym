import type { AgentDefRecord } from '@neusym/contract-executor';
import type { ModelDriver } from '@neusym/contract-model';
import type { RunRecord, TaskRecord } from '@neusym/contract-tasks';
import type { ToolDescriptor } from '@neusym/contract-tools';
import { pinRunManifest as recordRunManifest } from '@neusym/lib-kit-helpers';
import { stableHash, type RuntimeContext } from '@neusym/sdk';
import { HARNESS_KIT } from './constants.js';
import type { HarnessRuntime } from './types.js';

/**
 * Records the manifest the run starts (or resumes) under and returns its id. The first manifest
 * stays the run's own (including pinned agentDef/release on resume); a resume under a different
 * setup is added to `resumedUnder`.
 */
export const pinRunManifest = async (
  rt: HarnessRuntime,
  ctx: RuntimeContext,
  model: ModelDriver,
  task: TaskRecord,
  run: RunRecord,
  tools: readonly ToolDescriptor[],
  effectiveMaxSteps: number,
  agentDef?: AgentDefRecord,
  releaseId?: string,
  routePolicyHash?: string
): Promise<string> => {
  const { handles, loopRepeatThreshold } = rt;
  const setup = {
    deployment: handles.deployment,
    harnessVersion: HARNESS_KIT.version,
    modelDriver: model.id,
    config: { maxSteps: effectiveMaxSteps, loopRepeatThreshold },
    // What the model is sent (context compaction, trimming, attachments) and how the loop ends.
    // Billing mode, watchdog cadence and requeue patience change neither, so they are left out.
    settings: {
      keepRecentTurns: rt.keepRecentTurns,
      maxAttachmentBytes: rt.maxAttachmentBytes,
      maxCompletionRetries: rt.maxCompletionRetries,
      maxContextTokens: rt.configuredMaxContextTokens,
      maxParallelToolCalls: rt.maxParallelToolCalls,
      maxSeenToolChars: rt.maxSeenToolChars,
      synthesizeOnMaxSteps: rt.synthesizeOnMaxSteps,
    },
    tools: tools
      .map((t) => ({
        name: t.name,
        effect: t.effect,
        specHash: stableHash({
          description: t.description,
          inputSchema: t.inputSchema,
          ...(t.dataContract?.evidenceFields ? { evidenceFields: t.dataContract.evidenceFields } : {}),
          ...(t.declassifies ? { declassifies: t.declassifies } : {}),
        }),
      }))
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)),
    ...(task.outputSchema !== undefined ? { outputSchemaHash: stableHash(task.outputSchema) } : {}),
    ...(agentDef !== undefined
      ? {
          agentDefId: agentDef.id,
          agentDefName: agentDef.name,
          agentDefVersion: agentDef.version,
          agentDefHash: agentDef.specHash,
        }
      : {}),
    ...(routePolicyHash !== undefined ? { routePolicyHash } : {}),
  };
  return recordRunManifest(handles.storeFor(ctx), ctx, {
    runId: run.id,
    taskId: task.id,
    setup,
    ...(releaseId !== undefined ? { releaseId } : {}),
  });
};
