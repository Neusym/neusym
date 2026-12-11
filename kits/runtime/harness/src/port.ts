import type { ExecutorPort, ExecutorStreamEvent } from '@neusym/contract-executor';
import {
  getActiveAgentDef,
  getAgentDef,
  getRunManifest,
  listAgentDefs,
  registerAgentDef,
  setActiveAgentDef,
} from '@neusym/lib-kit-helpers';
import { executeTask } from './execute-task.js';
import { exportHarnessTrajectory } from './trajectory.js';
import type { HarnessRuntime } from './types.js';

export const subscribeStream = (rt: HarnessRuntime, listener: (event: ExecutorStreamEvent) => void): (() => void) => {
  const { streamListeners } = rt;
  streamListeners.add(listener);
  return () => {
    streamListeners.delete(listener);
  };
};

export function createExecutorPort(rt: HarnessRuntime): ExecutorPort {
  const { handles } = rt;
  const executorPort: ExecutorPort = {
    executeTask: (ctx, task, run) => executeTask(rt, ctx, task, run),
    registerAgentDef: (ctx, input) => registerAgentDef(handles.storeFor(ctx), ctx, input),
    getAgentDef: (ctx, agentDefId) => getAgentDef(handles.storeFor(ctx), agentDefId),
    listAgentDefs: (ctx, name) => listAgentDefs(handles.storeFor(ctx), name),
    setActiveAgentDef: (ctx, input) => setActiveAgentDef(handles.storeFor(ctx), ctx, input),
    getActiveAgentDef: (ctx, name) => getActiveAgentDef(handles.storeFor(ctx), name),
    getRunManifest: (ctx, runId) => getRunManifest(handles.storeFor(ctx), runId),
    exportRunTrajectory: (ctx, runId) => exportHarnessTrajectory(rt, ctx, runId, false),
    exportEvalRunTrajectory: (ctx, runId) => exportHarnessTrajectory(rt, ctx, runId, true),
    subscribeStream: (listener) => subscribeStream(rt, listener),
  };
  return executorPort;
}
