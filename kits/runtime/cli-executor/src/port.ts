import type { ExecutorPort } from '@neusym/contract-executor';
import {
  getActiveAgentDef,
  getAgentDef,
  getRunManifest,
  listAgentDefs,
  registerAgentDef,
  setActiveAgentDef,
} from '@neusym/lib-kit-helpers';
import { executeTask } from './execute-task.js';
import { exportCliTrajectory } from './trajectory.js';
import type { CliExecutorRuntime } from './types.js';

export function createExecutorPort(rt: CliExecutorRuntime): ExecutorPort {
  const { handles } = rt;
  const executorPort: ExecutorPort = {
    executeTask: (ctx, task, run) => executeTask(rt, ctx, task, run),
    registerAgentDef: (ctx, input) => registerAgentDef(handles.storeFor(ctx), ctx, input),
    getAgentDef: (ctx, agentDefId) => getAgentDef(handles.storeFor(ctx), agentDefId),
    listAgentDefs: (ctx, name) => listAgentDefs(handles.storeFor(ctx), name),
    setActiveAgentDef: (ctx, input) => setActiveAgentDef(handles.storeFor(ctx), ctx, input),
    getActiveAgentDef: (ctx, name) => getActiveAgentDef(handles.storeFor(ctx), name),
    getRunManifest: (ctx, runId) => getRunManifest(handles.storeFor(ctx), runId),
    exportRunTrajectory: (ctx, runId) => exportCliTrajectory(rt, ctx, runId, false),
    exportEvalRunTrajectory: (ctx, runId) => exportCliTrajectory(rt, ctx, runId, true),
  };
  return executorPort;
}
