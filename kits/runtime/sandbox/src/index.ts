import { BLOBS_CONTRACT, BLOBS_PORT, type BlobsKitPort } from '@nsym/contract-blobs';
import {
  RUNNER_CONTRACT,
  RUNNER_PORT,
  assertSafeImageRef,
  assertSafeRelativePath,
  assertSafeWorkspaceName,
  type RunnerEngine,
} from '@nsym/contract-runner';
import { SECRETS_CONTRACT, SECRETS_PORT, type SecretsPort } from '@nsym/contract-secrets';
import { TOOLS_CONTRACT, TOOLS_PORT, type ToolsPort } from '@nsym/contract-tools';
import type { KitDefinition, KitEnginePort, KitManifest } from '@nsym/sdk';
import kitJson from '../kit.json' with { type: 'json' };
import {
  assertZeroSecretSandboxInputs,
  isForbiddenSecretEnvName,
  type SandboxInputHygieneOptions,
} from './env-hygiene.js';

export { assertZeroSecretSandboxInputs, isForbiddenSecretEnvName, type SandboxInputHygieneOptions };

export const SANDBOX_KIT: KitManifest = kitJson as KitManifest;

function truncateUtf8(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const bytes = new TextEncoder().encode(text);
  if (bytes.byteLength <= maxBytes) return { text, truncated: false };
  const sliced = new TextDecoder().decode(bytes.subarray(0, maxBytes));
  return { text: sliced, truncated: true };
}

export const sandboxKit: KitDefinition = {
  manifest: SANDBOX_KIT,
  contracts: {
    ports: [RUNNER_CONTRACT, BLOBS_CONTRACT, SECRETS_CONTRACT, TOOLS_CONTRACT],
  },
  create(handles, config) {
    const runner = handles.requirePort<KitEnginePort<RunnerEngine>>(RUNNER_PORT);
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

    return {
      start() {
        const tools = handles.getPort<ToolsPort>(TOOLS_PORT);
        if (!tools || tools.getTool('sandbox.exec')) return;

        tools.registerTool({
          name: 'sandbox.exec',
          description:
            'Run a command inside the isolated offline sandbox runner with bounded inline output and content-addressed blob overflow / patch storage.',
          effect: 'draft',
          inputSchema: {
            type: 'object',
            required: ['command'],
            additionalProperties: false,
            properties: {
              command: { type: 'string', minLength: 1 },
              args: { type: 'array' },
              files: { type: 'object' },
              env: { type: 'object' },
              timeoutMs: { type: 'integer', minimum: 1, maximum: maxTimeoutMs },
              extractPatch: { type: 'boolean' },
              workspace: { type: 'string', minLength: 1 },
              cwd: { type: 'string', minLength: 1 },
              image: { type: 'string', minLength: 1 },
            },
          },
          async execute(args, env) {
            const command = args.command as string;
            if (allowedCommands && !allowedCommands.has(command)) {
              throw new Error(`Command "${command}" is not on the sandbox allowedCommands list.`);
            }
            const workspace =
              typeof args.workspace === 'string' ? args.workspace : defaultWorkspace;
            if (workspace !== undefined) {
              assertSafeWorkspaceName(workspace);
              if (allowedWorkspaces && !allowedWorkspaces.has(workspace)) {
                throw new Error(`Workspace "${workspace}" is not on the sandbox allowedWorkspaces list.`);
              }
            }
            const cwd = typeof args.cwd === 'string' ? args.cwd : undefined;
            if (cwd !== undefined) {
              assertSafeRelativePath(cwd);
            }
            const image = typeof args.image === 'string' ? args.image : undefined;
            if (image !== undefined) {
              assertSafeImageRef(image);
              if (!allowedImages || !allowedImages.has(image)) {
                throw new Error(`Image "${image}" is not on the sandbox allowedImages list.`);
              }
            }
            const cmdArgs: string[] = [];
            if (Array.isArray(args.args)) {
              for (const item of args.args as unknown[]) {
                if (typeof item !== 'string') {
                  throw new Error('Sandbox args must be an array of strings.');
                }
                cmdArgs.push(item);
              }
            }
            let files: Record<string, string> | undefined;
            if (args.files && typeof args.files === 'object' && !Array.isArray(args.files)) {
              files = {};
              for (const [k, v] of Object.entries(args.files as Record<string, unknown>)) {
                if (typeof v !== 'string') {
                  throw new Error(`Sandbox file "${k}" content must be a string.`);
                }
                files[k] = v;
              }
            }
            let execEnv: Record<string, string> | undefined;
            if (args.env && typeof args.env === 'object' && !Array.isArray(args.env)) {
              execEnv = {};
              for (const [k, v] of Object.entries(args.env as Record<string, unknown>)) {
                if (typeof v !== 'string') {
                  throw new Error(`Sandbox env "${k}" value must be a string.`);
                }
                execEnv[k] = v;
              }
            }
            const timeoutMs = typeof args.timeoutMs === 'number' ? args.timeoutMs : defaultTimeoutMs;
            if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > maxTimeoutMs) {
              throw new Error(`Sandbox timeoutMs (${timeoutMs}) exceeds configured maxTimeoutMs (${maxTimeoutMs}).`);
            }
            const extractPatch = args.extractPatch === true;
            const secrets = handles.getPort<SecretsPort>(SECRETS_PORT);

            // contract review #17: the command, arguments and staged files too (the default).
            assertZeroSecretSandboxInputs({
              command,
              args: cmdArgs,
              ...(execEnv !== undefined ? { env: execEnv } : {}),
              ...(files !== undefined ? { files } : {}),
              ...(secrets ? { redactText: (t: string) => secrets.redactText(env.ctx, t) } : {}),
            });

            const result = await runner.exec(env.ctx, {
              command,
              args: cmdArgs,
              ...(workspace !== undefined ? { workspace } : {}),
              ...(cwd !== undefined ? { cwd } : {}),
              ...(image !== undefined ? { image } : {}),
              ...(files !== undefined ? { files } : {}),
              ...(execEnv !== undefined ? { env: execEnv } : {}),
              timeoutMs,
              extractPatch,
            });

            // Scrub leased secrets before storing blobs or returning inline text
            const safeStdout = secrets ? secrets.redactText(env.ctx, result.stdout) : result.stdout;
            const safeStderr = secrets ? secrets.redactText(env.ctx, result.stderr) : result.stderr;

            const inlineOut = truncateUtf8(safeStdout, maxExecInlineBytes);
            const inlineErr = truncateUtf8(safeStderr, maxExecInlineBytes);

            let stdoutBlobSha256: string | undefined;
            if (inlineOut.truncated || result.stdoutTruncated) {
              stdoutBlobSha256 = (
                await blobs.put(env.ctx, env.ctx.tenantId, safeStdout, { contentType: 'text/plain; charset=utf-8' })
              ).sha256;
            }
            let stderrBlobSha256: string | undefined;
            if (inlineErr.truncated || result.stderrTruncated) {
              stderrBlobSha256 = (
                await blobs.put(env.ctx, env.ctx.tenantId, safeStderr, { contentType: 'text/plain; charset=utf-8' })
              ).sha256;
            }

            let patchBlobSha256: string | undefined;
            let patchPaths: readonly string[] | undefined;
            if (result.patches && result.patches.length > 0) {
              const safePatches = result.patches.map((p) => ({
                ...p,
                ...(p.content !== undefined && secrets ? { content: secrets.redactText(env.ctx, p.content) } : {}),
              }));
              patchBlobSha256 = (
                await blobs.put(env.ctx, env.ctx.tenantId, JSON.stringify(safePatches), { contentType: 'application/json' })
              ).sha256;
              patchPaths = safePatches.map((p) => p.path);
            }

            return {
              untrusted: true,
              data: {
                exitCode: result.exitCode,
                timedOut: result.timedOut,
                durationMs: result.durationMs,
                stdout: inlineOut.text,
                stderr: inlineErr.text,
                stdoutTruncated: inlineOut.truncated || result.stdoutTruncated,
                stderrTruncated: inlineErr.truncated || result.stderrTruncated,
                ...(stdoutBlobSha256 !== undefined ? { stdoutBlobSha256 } : {}),
                ...(stderrBlobSha256 !== undefined ? { stderrBlobSha256 } : {}),
                ...(patchBlobSha256 !== undefined ? { patchBlobSha256, patchPaths } : {}),
                ...(result.patchesTruncated ? { patchesTruncated: true } : {}),
              },
            };
          },
        });
      },
    };
  },
};

export function createSandboxKit(): KitDefinition {
  return sandboxKit;
}

export default sandboxKit;
