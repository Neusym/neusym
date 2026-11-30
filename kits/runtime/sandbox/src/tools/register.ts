import { ARTIFACTS_PORT, type ArtifactsPort } from '@neusym/contract-artifacts';
import { TOOLS_PORT, type ToolsPort } from '@neusym/contract-tools';
import type { SandboxRuntime } from '../types.js';
import { registerSandboxExecTool } from './exec.js';
import { registerIntegrateArchivesTool } from './integrate-archives.js';
import { registerVerifyArchiveTool } from './verify-archive.js';

export function registerSandboxTools(rt: SandboxRuntime): void {
  const { handles, runner, enableArchiveVerify } = rt;
  const tools = handles.getPort<ToolsPort>(TOOLS_PORT);
  if (enableArchiveVerify) {
    // Turned on but unable to register would leave verifier tasks failing on an unknown tool:
    // refuse the workspace instead, naming what is missing.
    const missing = [
      ...(tools ? [] : [TOOLS_PORT]),
      ...(handles.getPort<ArtifactsPort>(ARTIFACTS_PORT) ? [] : [ARTIFACTS_PORT]),
      ...(runner.openSession && runner.execInSession && runner.closeSession ? [] : ['runner sessions']),
    ];
    if (missing.length > 0) {
      throw new Error(`sandbox enableArchiveVerify: true requires ${missing.join(', ')}.`);
    }
  }
  if (!tools) return;

  registerSandboxExecTool(rt, tools);

  const artifacts = handles.getPort<ArtifactsPort>(ARTIFACTS_PORT);
  registerVerifyArchiveTool(rt, tools, artifacts);

  registerIntegrateArchivesTool(rt, tools, artifacts);
}
