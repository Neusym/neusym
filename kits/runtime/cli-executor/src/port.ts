import type { ExecutorPort } from '@neusym/contract-executor';
import {
  getActiveAgentDef,
  getAgentDef,
  getRunManifest,
  listAgentDefs,
  registerAgentDef,
  setActiveAgentDef,
} from './agent-defs.js';
import { executeTask } from './execute-task.js';
import type { CliExecutorRuntime } from './types.js';

export function createExecutorPort(rt: CliExecutorRuntime): ExecutorPort {
  const executorPort: ExecutorPort = {
    executeTask: (ctx, task, run) => executeTask(rt, ctx, task, run),
    registerAgentDef: (ctx, input) => registerAgentDef(rt, ctx, input),
    getAgentDef: (ctx, agentDefId) => getAgentDef(rt, ctx, agentDefId),
    listAgentDefs: (ctx, name) => listAgentDefs(rt, ctx, name),
    setActiveAgentDef: (ctx, input) => setActiveAgentDef(rt, ctx, input),
    getActiveAgentDef: (ctx, name) => getActiveAgentDef(rt, ctx, name),
    getRunManifest: (ctx, runId) => getRunManifest(rt, ctx, runId),
  };
  return executorPort;
}
