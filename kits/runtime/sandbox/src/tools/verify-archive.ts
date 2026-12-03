import type { ArtifactsPort } from '@neusym/contract-artifacts';
import {
  assertSafeImageRef,
  assertSafeRelativePath,
  assertSafeWorkspaceName,
  validateSessionArchive,
  type ArchiveConflictStrategy,
  type RunnerSessionArchive,
} from '@neusym/contract-runner';
import { REDACTOR_PORT, type RedactorPort } from '@neusym/contract-redactor';
import type { ToolsPort } from '@neusym/contract-tools';
import { captureAllows } from '@neusym/sdk';
import {
  CODE_ARCHIVE_ARTIFACT_NOT_FOUND,
  CODE_INVALID_ARCHIVE_ARTIFACT,
  CODE_SANDBOX_VERIFY_COMMAND_NOT_ALLOWED,
  SANDBOX_VERIFY_ARCHIVE_TOOL,
  TREE_DELTA_CONTENT_TYPE,
} from '../constants.js';
import { assertZeroSecretSandboxInputs } from '../env-hygiene.js';
import { boundVerifyLogUtf8, sameInvocation } from '../helpers.js';
import type { SandboxRuntime, VerifyInvocation } from '../types.js';

export function registerVerifyArchiveTool(rt: SandboxRuntime, tools: ToolsPort, artifacts: ArtifactsPort | undefined): void {
  const { handles, runner, blobs, maxTimeoutMs, defaultTimeoutMs, allowedImages, allowedWorkspaces, defaultWorkspace, enableArchiveVerify, allowBaseDir, maxVerifyLogBytes, verifyMounts, allowedVerifications } = rt;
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

        const secrets = handles.getPort<RedactorPort>(REDACTOR_PORT);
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
}
