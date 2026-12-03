import { ARTIFACTS_CONTRACT } from '@neusym/contract-artifacts';
import { BLOBS_CONTRACT, BLOBS_PORT, type BlobsKitPort } from '@neusym/contract-blobs';
import {
  assertSafeMountTarget,
  RUNNER_CONTRACT,
  RUNNER_PORT,
  type RunnerDriver,
  type RunnerMountSpec,
  type RunnerMountStrategy,
} from '@neusym/contract-runner';
import { REDACTOR_CONTRACT } from '@neusym/contract-redactor';
import { TOOLS_CONTRACT } from '@neusym/contract-tools';
import type { KitDefinition, KitDriverPort } from '@neusym/sdk';
import { SANDBOX_KIT } from './constants.js';
import {
  assertZeroSecretSandboxInputs,
  isForbiddenSecretEnvName,
  type SandboxInputHygieneOptions,
} from './env-hygiene.js';
import { parseVerifyInvocation } from './helpers.js';
import { registerSandboxExecTool } from './tools/exec.js';
import { registerIntegrateArchivesTool } from './tools/integrate-archives.js';
import { registerSandboxTools } from './tools/register.js';
import { registerVerifyArchiveTool } from './tools/verify-archive.js';
import type { SandboxRuntime, VerifyInvocation } from './types.js';

export type { SymbolDriftFinding } from './types.js';
export {
  CODE_ARCHIVE_ARTIFACT_NOT_FOUND,
  CODE_INVALID_ARCHIVE_ARTIFACT,
  CODE_SANDBOX_VERIFY_COMMAND_NOT_ALLOWED,
  SANDBOX_INTEGRATE_ARCHIVES_TOOL,
  SANDBOX_KIT,
  SANDBOX_VERIFY_ARCHIVE_TOOL,
} from './constants.js';

export { assertZeroSecretSandboxInputs, isForbiddenSecretEnvName, type SandboxInputHygieneOptions };

export const sandboxKit: KitDefinition = {
  manifest: SANDBOX_KIT,
  contracts: {
    ports: [RUNNER_CONTRACT, BLOBS_CONTRACT, ARTIFACTS_CONTRACT, REDACTOR_CONTRACT, TOOLS_CONTRACT],
  },
  create(handles, config) {
    const runner = handles.requirePort<KitDriverPort<RunnerDriver>>(RUNNER_PORT);
    const blobs = handles.requirePort<BlobsKitPort>(BLOBS_PORT);
    const maxExecInlineBytes = config.maxExecInlineBytes as number;
    const maxTimeoutMs = config.maxTimeoutMs as number;
    const defaultTimeoutMs = Math.min(config.defaultTimeoutMs as number, maxTimeoutMs);
    const allowedCommands = Array.isArray(config.allowedCommands)
      ? new Set(config.allowedCommands as readonly string[])
      : undefined;
    const allowedImages = Array.isArray(config.allowedImages)
      ? new Set(config.allowedImages as readonly string[])
      : undefined;
    const allowedWorkspaces = Array.isArray(config.allowedWorkspaces)
      ? new Set(config.allowedWorkspaces as readonly string[])
      : undefined;
    const defaultWorkspace =
      typeof config.defaultWorkspace === 'string' ? config.defaultWorkspace : undefined;
    const enableArchiveVerify = config.enableArchiveVerify === true;
    const allowBaseDir = config.allowBaseDir === true;
    const maxVerifyLogBytes =
      typeof config.maxVerifyLogBytes === 'number' ? config.maxVerifyLogBytes : 65_536;
    const verifyMounts: readonly RunnerMountSpec[] = Array.isArray(config.verifyMounts)
      ? (config.verifyMounts as readonly { hostPath: string; target: string; strategy?: RunnerMountStrategy }[]).map((m) => {
          assertSafeMountTarget(m.target);
          return {
            hostPath: m.hostPath,
            target: m.target,
            readOnly: true as const,
            ...(m.strategy !== undefined ? { strategy: m.strategy } : {}),
          };
        })
      : [];
    // Each allowed verification is an exact invocation (command, argv, cwd): a command alone would let
    // a model pass free arguments (`node -e 0`) and mint a trusted `passed: true`.
    const allowedVerifications: readonly VerifyInvocation[] = Array.isArray(config.allowedVerifyCommands)
      ? (config.allowedVerifyCommands as readonly unknown[]).map(parseVerifyInvocation)
      : [];
    if (enableArchiveVerify && allowedVerifications.length === 0) {
      throw new Error('sandbox enableArchiveVerify: true requires a non-empty allowedVerifyCommands list.');
    }

    const rt: SandboxRuntime = {
      handles,
      runner,
      blobs,
      maxExecInlineBytes,
      maxTimeoutMs,
      defaultTimeoutMs,
      allowedCommands,
      allowedImages,
      allowedWorkspaces,
      defaultWorkspace,
      enableArchiveVerify,
      allowBaseDir,
      maxVerifyLogBytes,
      verifyMounts,
      allowedVerifications,
    };
    return {
      start() {
        return registerSandboxTools(rt);
      },
    };
  },
};

export function createSandboxKit(): KitDefinition {
  return sandboxKit;
}

export default sandboxKit;
