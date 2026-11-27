import { ARTIFACTS_CONTRACT, ARTIFACTS_PORT, type ArtifactsPort } from '@nsym/contract-artifacts';
import { BLOBS_CONTRACT, BLOBS_PORT, type BlobsKitPort } from '@nsym/contract-blobs';
import {
  CODE_SESSION_ARCHIVE_CONFLICT,
  RUNNER_CONTRACT,
  RUNNER_PORT,
  assertSafeImageRef,
  assertSafeMountTarget,
  assertSafeRelativePath,
  assertSafeWorkspaceName,
  diffExportedSymbols,
  validateSessionArchive,
  type ArchiveConflictStrategy,
  type RunnerEngine,
  type RunnerMountSpec,
  type RunnerMountStrategy,
  type RunnerSessionArchive,
} from '@nsym/contract-runner';
import { SECRETS_CONTRACT, SECRETS_PORT, type SecretsPort } from '@nsym/contract-secrets';
import { TOOLS_CONTRACT, TOOLS_PORT, type ToolsPort } from '@nsym/contract-tools';
import { captureAllows, type KitDefinition, type KitEnginePort, type KitManifest } from '@nsym/sdk';
import kitJson from '../kit.json' with { type: 'json' };
import {
  assertZeroSecretSandboxInputs,
  isForbiddenSecretEnvName,
  type SandboxInputHygieneOptions,
} from './env-hygiene.js';

export { assertZeroSecretSandboxInputs, isForbiddenSecretEnvName, type SandboxInputHygieneOptions };

export const SANDBOX_KIT: KitManifest = kitJson as KitManifest;

export const SANDBOX_VERIFY_ARCHIVE_TOOL = 'sandbox.verify_archive' as const;
export const SANDBOX_INTEGRATE_ARCHIVES_TOOL = 'sandbox.integrate_archives' as const;
export const CODE_SANDBOX_VERIFY_COMMAND_NOT_ALLOWED = 'SANDBOX_VERIFY_COMMAND_NOT_ALLOWED' as const;
export const CODE_ARCHIVE_ARTIFACT_NOT_FOUND = 'ARCHIVE_ARTIFACT_NOT_FOUND' as const;
export const CODE_INVALID_ARCHIVE_ARTIFACT = 'INVALID_ARCHIVE_ARTIFACT' as const;
const TREE_DELTA_CONTENT_TYPE = 'application/vnd.nsym.tree-delta+json';
const MERGE_CONFLICT_CONTENT_TYPE = 'application/vnd.nsym.merge-conflict+json';

export interface SymbolDriftFinding {
  readonly producerArtifactId: string;
  readonly consumerArtifactId: string;
  readonly modulePath: string;
  readonly symbolName: string;
  readonly change: 'removed' | 'signature_changed';
  readonly beforeSignature?: string;
  readonly afterSignature?: string;
  readonly consumerPath: string;
}

function decodeBase64Utf8(b64: string): string | undefined {
  try {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      const code = bin.charCodeAt(i);
      if (code === 0) return undefined;
      bytes[i] = code;
    }
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

function moduleBasenameStem(relPath: string): string {
  const slash = relPath.lastIndexOf('/');
  const base = slash >= 0 ? relPath.slice(slash + 1) : relPath;
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(0, dot) : base;
}

function consumerReferencesSymbol(content: string, symbolName: string, modulePath: string): boolean {
  const escaped = symbolName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const identRe = new RegExp(`\\b${escaped}\\b`);
  if (identRe.test(content)) return true;
  const stem = moduleBasenameStem(modulePath);
  if (stem.length > 0 && (content.includes(`/${stem}.`) || content.includes(`/${stem}'`) || content.includes(`/${stem}"`))) {
    return true;
  }
  return false;
}

/** One operator-allowlisted verification: exactly this command, argv and working directory. */
interface VerifyInvocation {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd?: string;
}

function parseVerifyInvocation(raw: unknown): VerifyInvocation {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('sandbox allowedVerifyCommands entries must be { command, args?, cwd? } objects.');
  }
  const obj = raw as { command?: unknown; args?: unknown; cwd?: unknown };
  if (typeof obj.command !== 'string' || obj.command.trim().length === 0) {
    throw new Error('sandbox allowedVerifyCommands entry needs a non-empty command.');
  }
  if (obj.args !== undefined && (!Array.isArray(obj.args) || obj.args.some((a) => typeof a !== 'string'))) {
    throw new Error(`sandbox allowedVerifyCommands entry "${obj.command}" args must be an array of strings.`);
  }
  if (obj.cwd !== undefined) {
    if (typeof obj.cwd !== 'string') throw new Error('sandbox allowedVerifyCommands entry cwd must be a string.');
    assertSafeRelativePath(obj.cwd);
  }
  return {
    command: obj.command.trim(),
    args: (obj.args as readonly string[] | undefined) ?? [],
    ...(obj.cwd !== undefined ? { cwd: obj.cwd as string } : {}),
  };
}

function sameInvocation(a: VerifyInvocation, b: VerifyInvocation): boolean {
  return (
    a.command === b.command &&
    a.cwd === b.cwd &&
    a.args.length === b.args.length &&
    a.args.every((arg, i) => arg === b.args[i])
  );
}

function truncateUtf8(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const bytes = new TextEncoder().encode(text);
  if (bytes.byteLength <= maxBytes) return { text, truncated: false };
  const sliced = new TextDecoder().decode(bytes.subarray(0, maxBytes));
  return { text: sliced, truncated: true };
}

/** Keeps head and tail of bounded diagnostic output so both early errors and final summaries survive truncation. */
function boundVerifyLogUtf8(text: string, maxBytes: number): string {
  const bytes = new TextEncoder().encode(text);
  if (bytes.byteLength <= maxBytes) return text;
  const marker = '\n... [truncated] ...\n';
  const markerBytes = new TextEncoder().encode(marker).byteLength;
  if (maxBytes <= markerBytes + 16) {
    return new TextDecoder('utf-8', { fatal: false }).decode(bytes.subarray(bytes.byteLength - maxBytes));
  }
  const keep = maxBytes - markerBytes;
  const headBytes = Math.floor(keep * 0.25);
  const tailBytes = keep - headBytes;
  const dec = new TextDecoder('utf-8', { fatal: false });
  return `${dec.decode(bytes.subarray(0, headBytes))}${marker}${dec.decode(bytes.subarray(bytes.byteLength - tailBytes))}`;
}

export const sandboxKit: KitDefinition = {
  manifest: SANDBOX_KIT,
  contracts: {
    ports: [RUNNER_CONTRACT, BLOBS_CONTRACT, ARTIFACTS_CONTRACT, SECRETS_CONTRACT, TOOLS_CONTRACT],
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

    return {
      start() {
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

        if (!tools.getTool('sandbox.exec')) {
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
        }

        const artifacts = handles.getPort<ArtifactsPort>(ARTIFACTS_PORT);
        if (
          enableArchiveVerify &&
          artifacts &&
          runner.openSession &&
          runner.execInSession &&
          runner.closeSession &&
          !tools.getTool(SANDBOX_VERIFY_ARCHIVE_TOOL)
        ) {
          tools.registerTool({
            name: SANDBOX_VERIFY_ARCHIVE_TOOL,
            description:
              'Apply one or more exported tree-delta archives inside a fresh isolated runner session, execute an operator-allowlisted verification command, spill diagnostic logs to blobs@1 and an untrusted data artifact, and return trusted scalar verification metadata.',
            effect: 'draft',
            dataContract: {
              evidenceFields: [
                'passed',
                'baseFailed',
                'retryVisible',
                'exitCode',
                'timedOut',
                'archiveArtifactId',
                'archiveTaskId',
                'baseDigestSha256',
                'resultDigestSha256',
                'command',
                'logArtifactId',
              ],
            },
            inputSchema: {
              type: 'object',
              required: ['command'],
              additionalProperties: false,
              properties: {
                archiveArtifactId: { type: 'string', minLength: 1 },
                archiveArtifactIds: { type: 'array' },
                conflictStrategy: { type: 'string', enum: ['fail', 'text-merge-3way', 'ast-merge-3way'] },
                command: { type: 'string', minLength: 1 },
                args: { type: 'array' },
                workspace: { type: 'string', minLength: 1 },
                baseDir: { type: 'string', minLength: 1 },
                cwd: { type: 'string', minLength: 1 },
                image: { type: 'string', minLength: 1 },
                timeoutMs: { type: 'integer', minimum: 1, maximum: maxTimeoutMs },
                expectBaseFail: { type: 'boolean' },
                retryVisible: { type: 'boolean' },
              },
            },
            async execute(args, env) {
              const singleId = typeof args.archiveArtifactId === 'string' ? args.archiveArtifactId.trim() : undefined;
              const multiRaw = args.archiveArtifactIds;
              if (singleId !== undefined && multiRaw !== undefined) {
                throw Object.assign(
                  new Error('sandbox.verify_archive cannot specify both archiveArtifactId and archiveArtifactIds.'),
                  { code: CODE_INVALID_ARCHIVE_ARTIFACT }
                );
              }
              let archiveIds: string[];
              if (singleId !== undefined) {
                if (singleId.length === 0) {
                  throw Object.assign(new Error('sandbox.verify_archive archiveArtifactId must be non-empty.'), {
                    code: CODE_INVALID_ARCHIVE_ARTIFACT,
                  });
                }
                archiveIds = [singleId];
              } else if (Array.isArray(multiRaw) && multiRaw.length > 0 && multiRaw.every((x) => typeof x === 'string' && x.trim().length > 0)) {
                archiveIds = (multiRaw as readonly string[]).map((x) => x.trim());
              } else {
                throw Object.assign(
                  new Error('sandbox.verify_archive requires archiveArtifactId or a non-empty archiveArtifactIds array.'),
                  { code: CODE_INVALID_ARCHIVE_ARTIFACT }
                );
              }

              let conflictStrategy: ArchiveConflictStrategy | undefined;
              if (args.conflictStrategy !== undefined) {
                if (
                  args.conflictStrategy !== 'fail' &&
                  args.conflictStrategy !== 'text-merge-3way' &&
                  args.conflictStrategy !== 'ast-merge-3way'
                ) {
                  throw Object.assign(
                    new Error('sandbox.verify_archive conflictStrategy must be "fail", "text-merge-3way", or "ast-merge-3way".'),
                    { code: CODE_INVALID_ARCHIVE_ARTIFACT }
                  );
                }
                conflictStrategy = args.conflictStrategy;
              }
              const command = args.command as string;
              const baseDir = typeof args.baseDir === 'string' ? args.baseDir.trim() : undefined;
              if (baseDir !== undefined && args.workspace !== undefined) {
                throw new Error('sandbox.verify_archive cannot specify both "workspace" and "baseDir".');
              }
              if (baseDir !== undefined && !allowBaseDir) {
                throw new Error('sandbox.verify_archive baseDir is disabled (configure allowBaseDir: true).');
              }
              const workspace =
                baseDir !== undefined
                  ? undefined
                  : typeof args.workspace === 'string'
                    ? args.workspace
                    : defaultWorkspace;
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
                    throw new Error('Sandbox verify_archive args must be an array of strings.');
                  }
                  cmdArgs.push(item);
                }
              }
              const requested: VerifyInvocation = { command, args: cmdArgs, ...(cwd !== undefined ? { cwd } : {}) };
              if (!allowedVerifications.some((allowed) => sameInvocation(allowed, requested))) {
                throw Object.assign(
                  new Error(
                    `Verification ${JSON.stringify([command, ...cmdArgs])}${cwd !== undefined ? ` in "${cwd}"` : ''} is not on the sandbox allowedVerifyCommands list.`
                  ),
                  { code: CODE_SANDBOX_VERIFY_COMMAND_NOT_ALLOWED }
                );
              }
              const timeoutMs = typeof args.timeoutMs === 'number' ? args.timeoutMs : defaultTimeoutMs;
              if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > maxTimeoutMs) {
                throw new Error(`Sandbox timeoutMs (${timeoutMs}) exceeds configured maxTimeoutMs (${maxTimeoutMs}).`);
              }

              const secrets = handles.getPort<SecretsPort>(SECRETS_PORT);
              assertZeroSecretSandboxInputs({
                command,
                args: cmdArgs,
                ...(secrets ? { redactText: (t: string) => secrets.redactText(env.ctx, t) } : {}),
              });

              const loadedArchives: Array<{
                readonly artifactId: string;
                readonly taskId?: string;
                readonly runId?: string;
                readonly archive: RunnerSessionArchive;
              }> = [];
              for (const id of archiveIds) {
                const loaded = await artifacts.getArtifactContent(env.ctx, id);
                if (!loaded) {
                  throw Object.assign(
                    new Error(`Archive artifact "${id}" was not found.`),
                    { code: CODE_ARCHIVE_ARTIFACT_NOT_FOUND }
                  );
                }
                const mime = loaded.artifact.contentType.split(';', 1)[0]!.trim().toLowerCase();
                if (mime !== TREE_DELTA_CONTENT_TYPE) {
                  throw Object.assign(
                    new Error(
                      `Artifact "${id}" has contentType "${loaded.artifact.contentType}", expected "${TREE_DELTA_CONTENT_TYPE}".`
                    ),
                    { code: CODE_INVALID_ARCHIVE_ARTIFACT }
                  );
                }
                const rawText =
                  loaded.text !== undefined
                    ? loaded.text
                    : new TextDecoder('utf-8', { fatal: false }).decode(loaded.content);
                let archive: RunnerSessionArchive;
                try {
                  archive = JSON.parse(rawText) as RunnerSessionArchive;
                  validateSessionArchive(archive);
                } catch (err) {
                  throw Object.assign(
                    new Error(
                      `Artifact "${id}" is not a valid RunnerSessionArchive: ${err instanceof Error ? err.message : String(err)}`
                    ),
                    { code: CODE_INVALID_ARCHIVE_ARTIFACT }
                  );
                }
                loadedArchives.push({
                  artifactId: id,
                  ...(loaded.artifact.taskId !== undefined ? { taskId: loaded.artifact.taskId } : {}),
                  ...(loaded.artifact.runId !== undefined ? { runId: loaded.artifact.runId } : {}),
                  archive,
                });
              }

              const expectBaseFail = args.expectBaseFail === true;
              const retryVisible = args.retryVisible !== false;
              let baseExitCode: number | null | undefined;
              if (expectBaseFail) {
                const baseSessionKey = `verify-base:${env.ctx.nextId('sbxb')}`;
                const baseHandle = await runner.openSession!(env.ctx, {
                  sessionKey: baseSessionKey,
                  claimEpoch: 1,
                  ...(workspace !== undefined ? { workspace } : {}),
                  ...(baseDir !== undefined ? { baseDir } : {}),
                  ...(verifyMounts.length > 0 ? { mounts: verifyMounts } : {}),
                  ...(image !== undefined ? { image } : {}),
                  ttlMs: Math.max(timeoutMs + 5_000, 10_000),
                  ...(env.ctx.runId !== undefined ? { runId: env.ctx.runId } : {}),
                  ...(env.ctx.taskId !== undefined ? { taskId: env.ctx.taskId } : {}),
                  traceId: env.ctx.traceId,
                });
                let baseResult: Awaited<ReturnType<NonNullable<typeof runner.execInSession>>>;
                try {
                  baseResult = await runner.execInSession!(env.ctx, {
                    sessionId: baseHandle.sessionId,
                    claimEpoch: 1,
                    command,
                    args: cmdArgs,
                    ...(cwd !== undefined ? { cwd } : {}),
                    timeoutMs,
                  });
                } finally {
                  await runner
                    .closeSession!(env.ctx, { sessionId: baseHandle.sessionId, claimEpoch: 1 })
                    .catch(() => undefined);
                }
                baseExitCode = baseResult.exitCode;
                const baseTimedOut = baseResult.timedOut;
                const baseFailed = baseResult.exitCode !== 0 && !baseTimedOut;
                if (!baseFailed) {
                  const safeBaseStdout = secrets ? secrets.redactText(env.ctx, baseResult.stdout) : baseResult.stdout;
                  const safeBaseStderr = secrets ? secrets.redactText(env.ctx, baseResult.stderr) : baseResult.stderr;
                  const baseStdoutBlobSha256 = (
                    await blobs.put(env.ctx, env.ctx.tenantId, safeBaseStdout, {
                      contentType: 'text/plain; charset=utf-8',
                    })
                  ).sha256;
                  const baseStderrBlobSha256 = (
                    await blobs.put(env.ctx, env.ctx.tenantId, safeBaseStderr, {
                      contentType: 'text/plain; charset=utf-8',
                    })
                  ).sha256;
                  let baseLogArtifactId: string | undefined;
                  if (
                    maxVerifyLogBytes > 0 &&
                    captureAllows(env.ctx.capture, 'content') &&
                    (safeBaseStdout.trim().length > 0 || safeBaseStderr.trim().length > 0)
                  ) {
                    const sections: string[] = [];
                    if (safeBaseStdout.trim().length > 0) sections.push(`--- stdout ---\n${safeBaseStdout.trimEnd()}`);
                    if (safeBaseStderr.trim().length > 0) sections.push(`--- stderr ---\n${safeBaseStderr.trimEnd()}`);
                    const combinedLog = boundVerifyLogUtf8(sections.join('\n\n'), maxVerifyLogBytes);
                    const savedLog = await artifacts.saveArtifact(env.ctx, {
                      key: `verify-base-log/${env.ctx.runId ?? env.ctx.taskId ?? baseSessionKey}`,
                      kind: 'data',
                      content: combinedLog,
                      contentType: 'text/plain; charset=utf-8',
                      ...(env.ctx.taskId !== undefined ? { taskId: env.ctx.taskId } : {}),
                      ...(env.ctx.runId !== undefined ? { runId: env.ctx.runId } : {}),
                      metadata: {
                        command,
                        exitCode: baseResult.exitCode,
                        timedOut: baseTimedOut,
                        stdoutBlobSha256: baseStdoutBlobSha256,
                        stderrBlobSha256: baseStderrBlobSha256,
                        retryVisible,
                        baseFailed: false,
                        baseExitCode,
                      },
                    });
                    baseLogArtifactId = savedLog.artifact.id;
                  }
                  const primary = loadedArchives[0]!;
                  return {
                    untrusted: false,
                    data: {
                      passed: false,
                      baseFailed: false,
                      baseExitCode,
                      baseTimedOut,
                      exitCode: baseExitCode,
                      timedOut: baseTimedOut,
                      durationMs: baseResult.durationMs,
                      archiveArtifactId: primary.artifactId,
                      ...(loadedArchives.length > 1
                        ? { archiveArtifactIds: loadedArchives.map((x) => x.artifactId) }
                        : {}),
                      ...(loadedArchives.length === 1 && primary.taskId !== undefined
                        ? { archiveTaskId: primary.taskId }
                        : {}),
                      ...(loadedArchives.length === 1 && primary.runId !== undefined
                        ? { archiveRunId: primary.runId }
                        : {}),
                      baseDigestSha256: baseHandle.baseDigestSha256,
                      command,
                      args: cmdArgs,
                      ...(cwd !== undefined ? { cwd } : {}),
                      stdoutBlobSha256: baseStdoutBlobSha256,
                      stderrBlobSha256: baseStderrBlobSha256,
                      retryVisible,
                      ...(baseLogArtifactId !== undefined ? { logArtifactId: baseLogArtifactId } : {}),
                    },
                  };
                }
              }

              const sessionKey = `verify:${env.ctx.nextId('sbxv')}`;
              const handle = await runner.openSession!(env.ctx, {
                sessionKey,
                claimEpoch: 1,
                ...(workspace !== undefined ? { workspace } : {}),
                ...(baseDir !== undefined ? { baseDir } : {}),
                ...(verifyMounts.length > 0 ? { mounts: verifyMounts } : {}),
                ...(image !== undefined ? { image } : {}),
                ...(loadedArchives.length === 1
                  ? { applyArchive: loadedArchives[0]!.archive }
                  : { applyArchives: loadedArchives.map((x) => x.archive) }),
                ...(conflictStrategy !== undefined ? { archiveConflictStrategy: conflictStrategy } : {}),
                ttlMs: Math.max(timeoutMs + 5_000, 10_000),
                ...(env.ctx.runId !== undefined ? { runId: env.ctx.runId } : {}),
                ...(env.ctx.taskId !== undefined ? { taskId: env.ctx.taskId } : {}),
                traceId: env.ctx.traceId,
              });

              try {
                const result = await runner.execInSession!(env.ctx, {
                  sessionId: handle.sessionId,
                  claimEpoch: 1,
                  command,
                  args: cmdArgs,
                  ...(cwd !== undefined ? { cwd } : {}),
                  timeoutMs,
                });

                const safeStdout = secrets ? secrets.redactText(env.ctx, result.stdout) : result.stdout;
                const safeStderr = secrets ? secrets.redactText(env.ctx, result.stderr) : result.stderr;
                const stdoutBlobSha256 = (
                  await blobs.put(env.ctx, env.ctx.tenantId, safeStdout, {
                    contentType: 'text/plain; charset=utf-8',
                  })
                ).sha256;
                const stderrBlobSha256 = (
                  await blobs.put(env.ctx, env.ctx.tenantId, safeStderr, {
                    contentType: 'text/plain; charset=utf-8',
                  })
                ).sha256;

                let logArtifactId: string | undefined;
                if (
                  maxVerifyLogBytes > 0 &&
                  captureAllows(env.ctx.capture, 'content') &&
                  (safeStdout.trim().length > 0 || safeStderr.trim().length > 0)
                ) {
                  const sections: string[] = [];
                  if (safeStdout.trim().length > 0) sections.push(`--- stdout ---\n${safeStdout.trimEnd()}`);
                  if (safeStderr.trim().length > 0) sections.push(`--- stderr ---\n${safeStderr.trimEnd()}`);
                  const combinedLog = boundVerifyLogUtf8(sections.join('\n\n'), maxVerifyLogBytes);
                  const savedLog = await artifacts.saveArtifact(env.ctx, {
                    key: `verify-log/${env.ctx.runId ?? env.ctx.taskId ?? sessionKey}`,
                    kind: 'data',
                    content: combinedLog,
                    contentType: 'text/plain; charset=utf-8',
                    ...(env.ctx.taskId !== undefined ? { taskId: env.ctx.taskId } : {}),
                    ...(env.ctx.runId !== undefined ? { runId: env.ctx.runId } : {}),
                    metadata: {
                      command,
                      exitCode: result.exitCode,
                      timedOut: result.timedOut,
                      stdoutBlobSha256,
                      stderrBlobSha256,
                      retryVisible,
                      ...(expectBaseFail ? { baseFailed: true, baseExitCode } : {}),
                    },
                  });
                  logArtifactId = savedLog.artifact.id;
                }

                const passed = result.exitCode === 0 && !result.timedOut;
                const primary = loadedArchives[0]!;
                return {
                  untrusted: false,
                  data: {
                    passed,
                    ...(expectBaseFail ? { baseFailed: true, baseExitCode } : {}),
                    retryVisible,
                    exitCode: result.exitCode,
                    timedOut: result.timedOut,
                    durationMs: result.durationMs,
                    archiveArtifactId: primary.artifactId,
                    ...(loadedArchives.length > 1
                      ? { archiveArtifactIds: loadedArchives.map((x) => x.artifactId) }
                      : {}),
                    // Which task produced the verified change, so a gate can tie the verdict to it.
                    ...(loadedArchives.length === 1 && primary.taskId !== undefined
                      ? { archiveTaskId: primary.taskId }
                      : {}),
                    ...(loadedArchives.length === 1 && primary.runId !== undefined
                      ? { archiveRunId: primary.runId }
                      : {}),
                    baseDigestSha256: handle.baseDigestSha256,
                    ...((handle.appliedResultDigestSha256 ?? (loadedArchives.length === 1 ? primary.archive.resultDigestSha256 : undefined)) !== undefined
                      ? { resultDigestSha256: handle.appliedResultDigestSha256 ?? primary.archive.resultDigestSha256 }
                      : {}),
                    // The operator-allowlisted invocation that produced the verdict.
                    command,
                    args: cmdArgs,
                    ...(cwd !== undefined ? { cwd } : {}),
                    stdoutBlobSha256,
                    stderrBlobSha256,
                    ...(logArtifactId !== undefined ? { logArtifactId } : {}),
                  },
                };
              } finally {
                await runner
                  .closeSession!(env.ctx, { sessionId: handle.sessionId, claimEpoch: 1 })
                  .catch(() => undefined);
              }
            },
          });
        }

        if (
          enableArchiveVerify &&
          artifacts &&
          runner.openSession &&
          runner.execInSession &&
          runner.exportSessionArchive &&
          runner.closeSession &&
          !tools.getTool(SANDBOX_INTEGRATE_ARCHIVES_TOOL)
        ) {
          tools.registerTool({
            name: SANDBOX_INTEGRATE_ARCHIVES_TOOL,
            description:
              'Speculatively merge parallel tree-delta archives (defaulting to ast-merge-3way), detect cross-archive exported symbol drift, execute an operator-allowlisted verification command, export a consolidated merged archive, and emit structured conflict bundles on merge failure.',
            effect: 'draft',
            dataContract: {
              evidenceFields: [
                'passed',
                'status',
                'conflictStrategy',
                'mergedArchiveArtifactId',
                'conflictArtifactId',
                'symbolDriftDetected',
                'exitCode',
                'timedOut',
                'baseDigestSha256',
                'resultDigestSha256',
                'command',
                'logArtifactId',
              ],
            },
            inputSchema: {
              type: 'object',
              required: ['archiveArtifactIds', 'command'],
              additionalProperties: false,
              properties: {
                archiveArtifactIds: { type: 'array' },
                command: { type: 'string', minLength: 1 },
                args: { type: 'array' },
                conflictStrategy: { type: 'string', enum: ['fail', 'text-merge-3way', 'ast-merge-3way'] },
                workspace: { type: 'string', minLength: 1 },
                baseDir: { type: 'string', minLength: 1 },
                cwd: { type: 'string', minLength: 1 },
                image: { type: 'string', minLength: 1 },
                timeoutMs: { type: 'integer', minimum: 1, maximum: maxTimeoutMs },
                checkSymbolDrift: { type: 'boolean' },
                failOnSymbolDrift: { type: 'boolean' },
              },
            },
            async execute(args, env) {
              const multiRaw = args.archiveArtifactIds;
              if (
                !Array.isArray(multiRaw) ||
                multiRaw.length === 0 ||
                !multiRaw.every((x) => typeof x === 'string' && x.trim().length > 0)
              ) {
                throw Object.assign(
                  new Error('sandbox.integrate_archives requires a non-empty archiveArtifactIds array of strings.'),
                  { code: CODE_INVALID_ARCHIVE_ARTIFACT }
                );
              }
              const archiveIds = (multiRaw as readonly string[]).map((x) => x.trim());

              let conflictStrategy: ArchiveConflictStrategy = 'ast-merge-3way';
              if (args.conflictStrategy !== undefined) {
                if (
                  args.conflictStrategy !== 'fail' &&
                  args.conflictStrategy !== 'text-merge-3way' &&
                  args.conflictStrategy !== 'ast-merge-3way'
                ) {
                  throw Object.assign(
                    new Error(
                      'sandbox.integrate_archives conflictStrategy must be "fail", "text-merge-3way", or "ast-merge-3way".'
                    ),
                    { code: CODE_INVALID_ARCHIVE_ARTIFACT }
                  );
                }
                conflictStrategy = args.conflictStrategy;
              }

              const command = args.command as string;
              const baseDir = typeof args.baseDir === 'string' ? args.baseDir.trim() : undefined;
              if (baseDir !== undefined && args.workspace !== undefined) {
                throw new Error('sandbox.integrate_archives cannot specify both "workspace" and "baseDir".');
              }
              if (baseDir !== undefined && !allowBaseDir) {
                throw new Error('sandbox.integrate_archives baseDir is disabled (configure allowBaseDir: true).');
              }
              const workspace =
                baseDir !== undefined
                  ? undefined
                  : typeof args.workspace === 'string'
                    ? args.workspace
                    : defaultWorkspace;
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
                    throw new Error('Sandbox integrate_archives args must be an array of strings.');
                  }
                  cmdArgs.push(item);
                }
              }
              const requested: VerifyInvocation = { command, args: cmdArgs, ...(cwd !== undefined ? { cwd } : {}) };
              if (!allowedVerifications.some((allowed) => sameInvocation(allowed, requested))) {
                throw Object.assign(
                  new Error(
                    `Verification ${JSON.stringify([command, ...cmdArgs])}${cwd !== undefined ? ` in "${cwd}"` : ''} is not on the sandbox allowedVerifyCommands list.`
                  ),
                  { code: CODE_SANDBOX_VERIFY_COMMAND_NOT_ALLOWED }
                );
              }
              const timeoutMs = typeof args.timeoutMs === 'number' ? args.timeoutMs : defaultTimeoutMs;
              if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > maxTimeoutMs) {
                throw new Error(`Sandbox timeoutMs (${timeoutMs}) exceeds configured maxTimeoutMs (${maxTimeoutMs}).`);
              }

              const checkSymbolDrift = args.checkSymbolDrift !== false;
              const failOnSymbolDrift = args.failOnSymbolDrift === true;
              const secrets = handles.getPort<SecretsPort>(SECRETS_PORT);
              assertZeroSecretSandboxInputs({
                command,
                args: cmdArgs,
                ...(secrets ? { redactText: (t: string) => secrets.redactText(env.ctx, t) } : {}),
              });

              const loadedArchives: Array<{
                readonly artifactId: string;
                readonly taskId?: string;
                readonly runId?: string;
                readonly archive: RunnerSessionArchive;
              }> = [];
              for (const id of archiveIds) {
                const loaded = await artifacts.getArtifactContent(env.ctx, id);
                if (!loaded) {
                  throw Object.assign(new Error(`Archive artifact "${id}" was not found.`), {
                    code: CODE_ARCHIVE_ARTIFACT_NOT_FOUND,
                  });
                }
                const mime = loaded.artifact.contentType.split(';', 1)[0]!.trim().toLowerCase();
                if (mime !== TREE_DELTA_CONTENT_TYPE) {
                  throw Object.assign(
                    new Error(
                      `Artifact "${id}" has contentType "${loaded.artifact.contentType}", expected "${TREE_DELTA_CONTENT_TYPE}".`
                    ),
                    { code: CODE_INVALID_ARCHIVE_ARTIFACT }
                  );
                }
                const rawText =
                  loaded.text !== undefined
                    ? loaded.text
                    : new TextDecoder('utf-8', { fatal: false }).decode(loaded.content);
                let archive: RunnerSessionArchive;
                try {
                  archive = JSON.parse(rawText) as RunnerSessionArchive;
                  validateSessionArchive(archive);
                } catch (err) {
                  throw Object.assign(
                    new Error(
                      `Artifact "${id}" is not a valid RunnerSessionArchive: ${err instanceof Error ? err.message : String(err)}`
                    ),
                    { code: CODE_INVALID_ARCHIVE_ARTIFACT }
                  );
                }
                loadedArchives.push({
                  artifactId: id,
                  ...(loaded.artifact.taskId !== undefined ? { taskId: loaded.artifact.taskId } : {}),
                  ...(loaded.artifact.runId !== undefined ? { runId: loaded.artifact.runId } : {}),
                  archive,
                });
              }

              // Cross-archive exported symbol drift detection before merge
              const symbolDriftFindings: SymbolDriftFinding[] = [];
              if (checkSymbolDrift && loadedArchives.length > 1 && runner.readSessionFiles) {
                const candidatePaths = new Set<string>();
                for (const item of loadedArchives) {
                  for (const entry of item.archive.entries) {
                    if (entry.kind === 'file' || entry.kind === 'deleted') {
                      candidatePaths.add(entry.path);
                    }
                  }
                }
                if (candidatePaths.size > 0) {
                  const probeKey = `integrate-base:${env.ctx.nextId('sbxi')}`;
                  let baseFiles: Readonly<Record<string, string>> = {};
                  const probeHandle = await runner.openSession!(env.ctx, {
                    sessionKey: probeKey,
                    claimEpoch: 1,
                    ...(workspace !== undefined ? { workspace } : {}),
                    ...(baseDir !== undefined ? { baseDir } : {}),
                    ...(verifyMounts.length > 0 ? { mounts: verifyMounts } : {}),
                    ...(image !== undefined ? { image } : {}),
                    ttlMs: Math.max(timeoutMs + 5_000, 10_000),
                    ...(env.ctx.runId !== undefined ? { runId: env.ctx.runId } : {}),
                    ...(env.ctx.taskId !== undefined ? { taskId: env.ctx.taskId } : {}),
                    traceId: env.ctx.traceId,
                  });
                  try {
                    baseFiles = await runner.readSessionFiles(env.ctx, {
                      sessionId: probeHandle.sessionId,
                      claimEpoch: 1,
                      paths: [...candidatePaths],
                    });
                  } finally {
                    await runner
                      .closeSession!(env.ctx, { sessionId: probeHandle.sessionId, claimEpoch: 1 })
                      .catch(() => undefined);
                  }

                  // Decode text entries for each archive once
                  const archiveTextMaps = loadedArchives.map((item) => {
                    const textMap = new Map<string, string>();
                    for (const entry of item.archive.entries) {
                      if (entry.kind === 'file' && entry.contentBase64 !== undefined) {
                        const txt = decodeBase64Utf8(entry.contentBase64);
                        if (txt !== undefined) textMap.set(entry.path, txt);
                      }
                    }
                    return textMap;
                  });

                  for (let i = 0; i < loadedArchives.length; i++) {
                    const producer = loadedArchives[i]!;
                    const producerTexts = archiveTextMaps[i]!;
                    for (const entry of producer.archive.entries) {
                      if (entry.kind !== 'file' && entry.kind !== 'deleted') continue;
                      const baseText = baseFiles[entry.path];
                      if (baseText === undefined) continue;
                      const nextText = entry.kind === 'deleted' ? '' : (producerTexts.get(entry.path) ?? baseText);
                      const diffs = diffExportedSymbols(entry.path, baseText, nextText).filter(
                        (d) => d.change === 'removed' || d.change === 'signature_changed'
                      );
                      if (diffs.length === 0) continue;

                      for (let j = 0; j < loadedArchives.length; j++) {
                        if (j === i) continue;
                        const consumer = loadedArchives[j]!;
                        const consumerTexts = archiveTextMaps[j]!;
                        for (const [consumerPath, consumerContent] of consumerTexts) {
                          if (consumerPath === entry.path) continue;
                          for (const diff of diffs) {
                            if (consumerReferencesSymbol(consumerContent, diff.name, entry.path)) {
                              symbolDriftFindings.push({
                                producerArtifactId: producer.artifactId,
                                consumerArtifactId: consumer.artifactId,
                                modulePath: entry.path,
                                symbolName: diff.name,
                                change: diff.change as 'removed' | 'signature_changed',
                                ...(diff.beforeSignature !== undefined ? { beforeSignature: diff.beforeSignature } : {}),
                                ...(diff.afterSignature !== undefined ? { afterSignature: diff.afterSignature } : {}),
                                consumerPath,
                              });
                            }
                          }
                        }
                      }
                    }
                  }
                }
              }

              const symbolDriftDetected = symbolDriftFindings.length > 0;
              const sessionKey = `integrate:${env.ctx.nextId('sbxm')}`;
              let handle: Awaited<ReturnType<NonNullable<typeof runner.openSession>>>;
              try {
                handle = await runner.openSession!(env.ctx, {
                  sessionKey,
                  claimEpoch: 1,
                  ...(workspace !== undefined ? { workspace } : {}),
                  ...(baseDir !== undefined ? { baseDir } : {}),
                  ...(verifyMounts.length > 0 ? { mounts: verifyMounts } : {}),
                  ...(image !== undefined ? { image } : {}),
                  ...(loadedArchives.length === 1
                    ? { applyArchive: loadedArchives[0]!.archive }
                    : { applyArchives: loadedArchives.map((x) => x.archive) }),
                  archiveConflictStrategy: conflictStrategy,
                  ttlMs: Math.max(timeoutMs + 5_000, 10_000),
                  ...(env.ctx.runId !== undefined ? { runId: env.ctx.runId } : {}),
                  ...(env.ctx.taskId !== undefined ? { taskId: env.ctx.taskId } : {}),
                  traceId: env.ctx.traceId,
                });
              } catch (err) {
                const errObj = err as {
                  code?: unknown;
                  conflictPath?: unknown;
                  conflicts?: unknown;
                  strategy?: unknown;
                  message?: unknown;
                } | null;
                if (errObj?.code === CODE_SESSION_ARCHIVE_CONFLICT) {
                  const conflictPath = typeof errObj.conflictPath === 'string' ? errObj.conflictPath : undefined;
                  const bundlePayload = {
                    conflictPath,
                    strategy: typeof errObj.strategy === 'string' ? errObj.strategy : conflictStrategy,
                    message: typeof errObj.message === 'string' ? errObj.message : String(err),
                    conflicts: Array.isArray(errObj.conflicts) ? errObj.conflicts : [],
                    archiveArtifactIds: archiveIds,
                    symbolDriftFindings: symbolDriftFindings.slice(0, 20),
                  };
                  const rawBundle = JSON.stringify(bundlePayload, null, 2);
                  const safeBundle = secrets ? secrets.redactText(env.ctx, rawBundle) : rawBundle;
                  const savedConflict = await artifacts.saveArtifact(env.ctx, {
                    key: `merge-conflict/${env.ctx.runId ?? env.ctx.taskId ?? sessionKey}`,
                    kind: 'data',
                    content: safeBundle,
                    contentType: MERGE_CONFLICT_CONTENT_TYPE,
                    ...(env.ctx.taskId !== undefined ? { taskId: env.ctx.taskId } : {}),
                    ...(env.ctx.runId !== undefined ? { runId: env.ctx.runId } : {}),
                    metadata: {
                      conflictStrategy,
                      ...(conflictPath !== undefined ? { conflictPath } : {}),
                      archiveArtifactIds: archiveIds,
                    },
                  });
                  return {
                    untrusted: false,
                    data: {
                      passed: false,
                      status: 'conflict',
                      conflictStrategy,
                      ...(conflictPath !== undefined ? { conflictPath } : {}),
                      conflictArtifactId: savedConflict.artifact.id,
                      symbolDriftDetected,
                      symbolDriftCount: symbolDriftFindings.length,
                      symbolDriftFindings: symbolDriftFindings.slice(0, 20),
                      archiveArtifactIds: archiveIds,
                      command,
                      args: cmdArgs,
                    },
                  };
                }
                throw err;
              }

              try {
                const result = await runner.execInSession!(env.ctx, {
                  sessionId: handle.sessionId,
                  claimEpoch: 1,
                  command,
                  args: cmdArgs,
                  ...(cwd !== undefined ? { cwd } : {}),
                  timeoutMs,
                });

                const safeStdout = secrets ? secrets.redactText(env.ctx, result.stdout) : result.stdout;
                const safeStderr = secrets ? secrets.redactText(env.ctx, result.stderr) : result.stderr;
                const stdoutBlobSha256 = (
                  await blobs.put(env.ctx, env.ctx.tenantId, safeStdout, {
                    contentType: 'text/plain; charset=utf-8',
                  })
                ).sha256;
                const stderrBlobSha256 = (
                  await blobs.put(env.ctx, env.ctx.tenantId, safeStderr, {
                    contentType: 'text/plain; charset=utf-8',
                  })
                ).sha256;

                let logArtifactId: string | undefined;
                if (
                  maxVerifyLogBytes > 0 &&
                  captureAllows(env.ctx.capture, 'content') &&
                  (safeStdout.trim().length > 0 || safeStderr.trim().length > 0)
                ) {
                  const sections: string[] = [];
                  if (safeStdout.trim().length > 0) sections.push(`--- stdout ---\n${safeStdout.trimEnd()}`);
                  if (safeStderr.trim().length > 0) sections.push(`--- stderr ---\n${safeStderr.trimEnd()}`);
                  const combinedLog = boundVerifyLogUtf8(sections.join('\n\n'), maxVerifyLogBytes);
                  const savedLog = await artifacts.saveArtifact(env.ctx, {
                    key: `integrate-log/${env.ctx.runId ?? env.ctx.taskId ?? sessionKey}`,
                    kind: 'data',
                    content: combinedLog,
                    contentType: 'text/plain; charset=utf-8',
                    ...(env.ctx.taskId !== undefined ? { taskId: env.ctx.taskId } : {}),
                    ...(env.ctx.runId !== undefined ? { runId: env.ctx.runId } : {}),
                    metadata: {
                      command,
                      exitCode: result.exitCode,
                      timedOut: result.timedOut,
                      stdoutBlobSha256,
                      stderrBlobSha256,
                      conflictStrategy,
                      symbolDriftDetected,
                    },
                  });
                  logArtifactId = savedLog.artifact.id;
                }

                // Export consolidated merged archive relative to base
                const mergedArchive = await runner.exportSessionArchive!(env.ctx, {
                  sessionId: handle.sessionId,
                  claimEpoch: 1,
                });
                const savedMerged = await artifacts.saveArtifact(env.ctx, {
                  key: `integrated-archive/${env.ctx.runId ?? env.ctx.taskId ?? sessionKey}`,
                  kind: 'data',
                  content: JSON.stringify(mergedArchive),
                  contentType: TREE_DELTA_CONTENT_TYPE,
                  ...(env.ctx.taskId !== undefined ? { taskId: env.ctx.taskId } : {}),
                  ...(env.ctx.runId !== undefined ? { runId: env.ctx.runId } : {}),
                  metadata: {
                    conflictStrategy,
                    archiveArtifactIds: archiveIds,
                    baseDigestSha256: mergedArchive.baseDigestSha256,
                    resultDigestSha256: mergedArchive.resultDigestSha256,
                    symbolDriftDetected,
                  },
                });

                const cmdPassed = result.exitCode === 0 && !result.timedOut;
                const passed = cmdPassed && !(failOnSymbolDrift && symbolDriftDetected);
                const status = cmdPassed
                  ? symbolDriftDetected
                    ? 'passed_with_drift'
                    : 'integrated'
                  : 'verify_failed';

                return {
                  untrusted: false,
                  data: {
                    passed,
                    status,
                    conflictStrategy,
                    mergedArchiveArtifactId: savedMerged.artifact.id,
                    symbolDriftDetected,
                    symbolDriftCount: symbolDriftFindings.length,
                    symbolDriftFindings: symbolDriftFindings.slice(0, 20),
                    exitCode: result.exitCode,
                    timedOut: result.timedOut,
                    durationMs: result.durationMs,
                    baseDigestSha256: handle.baseDigestSha256,
                    resultDigestSha256: mergedArchive.resultDigestSha256,
                    archiveArtifactIds: archiveIds,
                    command,
                    args: cmdArgs,
                    ...(cwd !== undefined ? { cwd } : {}),
                    stdoutBlobSha256,
                    stderrBlobSha256,
                    ...(logArtifactId !== undefined ? { logArtifactId } : {}),
                  },
                };
              } finally {
                await runner
                  .closeSession!(env.ctx, { sessionId: handle.sessionId, claimEpoch: 1 })
                  .catch(() => undefined);
              }
            },
          });
        }
      },
    };
  },
};

export function createSandboxKit(): KitDefinition {
  return sandboxKit;
}

export default sandboxKit;
