import type { AgentDefRecord } from '@neusym/contract-executor';
import type { RunRecord, TaskRecord } from '@neusym/contract-tasks';
import { pinRunManifest as recordRunManifest } from '@neusym/lib-kit-helpers';
import { stableHash, type RuntimeContext } from '@neusym/sdk';
import { CLI_EXECUTOR_KIT } from './constants.js';
import type { CliExecutorRuntime } from './types.js';

/**
 * Records the manifest the run starts (or resumes) under and returns its id: the CLI adapter and
 * session image stand where the harness has its model driver and tools. The billing mode and
 * timeout set the id without being kept in the record.
 */
export const pinRunManifest = async (
  rt: CliExecutorRuntime,
  ctx: RuntimeContext,
  task: TaskRecord,
  run: RunRecord,
  agentDef?: AgentDefRecord,
  releaseId?: string
): Promise<string> => {
  const { handles, adapter, configuredImage, timeoutMs, billingMode } = rt;
  const setup = {
    deployment: handles.deployment,
    harnessVersion: CLI_EXECUTOR_KIT.version,
    modelDriver: `cli-harness:${adapter}`,
    config: { maxSteps: 1, loopRepeatThreshold: 1 },
    tools: [] as readonly { name: string; effect: string; specHash: string }[],
    adapter,
    ...(configuredImage !== undefined ? { image: configuredImage } : {}),
    ...(task.outputSchema !== undefined ? { outputSchemaHash: stableHash(task.outputSchema) } : {}),
    ...(agentDef !== undefined
      ? {
          agentDefId: agentDef.id,
          agentDefName: agentDef.name,
          agentDefVersion: agentDef.version,
          agentDefHash: agentDef.specHash,
        }
      : {}),
  };
  return recordRunManifest(handles.storeFor(ctx), ctx, {
    runId: run.id,
    taskId: task.id,
    setup,
    // Mounts change what the agent sees (the dependency versions it runs against), so they set the
    // id; left out when none, so a manifest without mounts keeps the id it always had.
    alsoHashed: { billingMode, timeoutMs, ...(rt.sessionMounts.length > 0 ? { sessionMounts: rt.sessionMounts } : {}) },
    ...(releaseId !== undefined ? { releaseId } : {}),
  });
};
