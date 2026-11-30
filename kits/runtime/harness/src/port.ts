import type { ExecutorPort, ExecutorStreamEvent } from '@neusym/contract-executor';
import {
  getActiveAgentDef,
  getAgentDef,
  getRunManifest,
  listAgentDefs,
  registerAgentDef,
  setActiveAgentDef,
} from './agent-defs.js';
import { executeTask } from './execute-task.js';
import type { HarnessRuntime } from './types.js';

export const subscribeStream = (rt: HarnessRuntime, listener: (event: ExecutorStreamEvent) => void): (() => void) => {
  const { streamListeners } = rt;
  streamListeners.add(listener);
  return () => {
    streamListeners.delete(listener);
  };
};

export function createExecutorPort(rt: HarnessRuntime): ExecutorPort {
  const executorPort: ExecutorPort = {
    executeTask: (ctx, task, run) => executeTask(rt, ctx, task, run),
    registerAgentDef: (ctx, input) => registerAgentDef(rt, ctx, input),
    getAgentDef: (ctx, agentDefId) => getAgentDef(rt, ctx, agentDefId),
    listAgentDefs: (ctx, name) => listAgentDefs(rt, ctx, name),
    setActiveAgentDef: (ctx, input) => setActiveAgentDef(rt, ctx, input),
    getActiveAgentDef: (ctx, name) => getActiveAgentDef(rt, ctx, name),
    getRunManifest: (ctx, runId) => getRunManifest(rt, ctx, runId),
    subscribeStream: (listener) => subscribeStream(rt, listener),
  };
  return executorPort;
}
