import type { ArtifactsPort } from '@neusym/contract-artifacts';
import {
  assertSafeImageRef,
  assertSafeRelativePath,
  assertSafeWorkspaceName,
  CODE_SESSION_ARCHIVE_CONFLICT,
  validateSessionArchive,
  type ArchiveConflictStrategy,
  type RunnerSessionArchive,
} from '@neusym/contract-runner';
import { REDACTOR_PORT, type RedactorPort } from '@neusym/contract-redactor';
import type { ToolsPort } from '@neusym/contract-tools';
import { diffExportedSymbols } from '@neusym/lib-workspace-merge';
import { captureAllows } from '@neusym/sdk';
import {
  CODE_ARCHIVE_ARTIFACT_NOT_FOUND,
  CODE_INVALID_ARCHIVE_ARTIFACT,
  CODE_SANDBOX_VERIFY_COMMAND_NOT_ALLOWED,
  MERGE_CONFLICT_CONTENT_TYPE,
  SANDBOX_INTEGRATE_ARCHIVES_TOOL,
  TREE_DELTA_CONTENT_TYPE,
} from '../constants.js';
import { assertZeroSecretSandboxInputs } from '../env-hygiene.js';
import { boundVerifyLogUtf8, consumerReferencesSymbol, decodeBase64Utf8, sameInvocation } from '../helpers.js';
import type { SandboxRuntime, SymbolDriftCheck, SymbolDriftFinding, VerifyInvocation } from '../types.js';

/** How many conflicting paths a result lists (the conflict artifact keeps every one). */
const MAX_REPORTED_CONFLICT_PATHS = 50;

export function registerIntegrateArchivesTool(rt: SandboxRuntime, tools: ToolsPort, artifacts: ArtifactsPort | undefined): void {
  const { handles, runner, blobs, maxTimeoutMs, defaultTimeoutMs, allowedImages, allowedWorkspaces, defaultWorkspace, enableArchiveVerify, allowBaseDir, maxVerifyLogBytes, verifyMounts, allowedVerifications } = rt;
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
          'symbolDriftCheck',
          'failOnSymbolDrift',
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

        // Cross-archive exported symbol drift detection before merge. Whether it ran is evidence of
        // its own: a merge nobody checked for drift must not read like a clean one.
        const symbolDriftCheck: SymbolDriftCheck =
          loadedArchives.length < 2
            ? 'not_needed'
            : !checkSymbolDrift
              ? 'off'
              : runner.readSessionFiles
                ? 'checked'
                : 'unsupported';
        const driftKnown = symbolDriftCheck === 'checked' || symbolDriftCheck === 'not_needed';
        const symbolDriftFindings: SymbolDriftFinding[] = [];
        if (symbolDriftCheck === 'checked' && runner.readSessionFiles) {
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
            const archiveEntryMaps = loadedArchives.map(
              (item) => new Map(item.archive.entries.map((entry) => [entry.path, entry] as const))
            );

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
                  // A consumer whose own archive leaves the module exactly as the producer's does was
                  // written against the changed module: parallel builders that start from a shared
                  // earlier archive all carry its changes, so none of them drifts from it.
                  const consumerEntry = archiveEntryMaps[j]!.get(entry.path);
                  if (consumerEntry !== undefined && consumerEntry.kind === entry.kind && consumerEntry.sha256 === entry.sha256) {
                    continue;
                  }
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
            conflictPaths?: unknown;
            conflictFiles?: unknown;
            conflicts?: unknown;
            strategy?: unknown;
            message?: unknown;
          } | null;
          if (errObj?.code === CODE_SESSION_ARCHIVE_CONFLICT) {
            const conflictPath = typeof errObj.conflictPath === 'string' ? errObj.conflictPath : undefined;
            // Every conflicting path, so a fixer is told all of them at once (a runner that reports
            // only one gives a one-item list).
            const conflictPaths = Array.isArray(errObj.conflictPaths)
              ? errObj.conflictPaths.filter((p): p is string => typeof p === 'string')
              : conflictPath !== undefined
                ? [conflictPath]
                : [];
            const bundlePayload = {
              conflictPath,
              conflictPaths,
              ...(Array.isArray(errObj.conflictFiles) ? { conflictFiles: errObj.conflictFiles } : {}),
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
                ...(conflictPaths.length > 0 ? { conflictPaths: conflictPaths.slice(0, MAX_REPORTED_CONFLICT_PATHS) } : {}),
                archiveArtifactIds: archiveIds,
              },
            });
            return {
              // The conflict path and drift findings name files, symbols and signatures from
              // agent-written code: only a result without them is trusted.
              untrusted: conflictPaths.length > 0 || symbolDriftFindings.length > 0,
              data: {
                passed: false,
                status: 'conflict',
                conflictStrategy,
                ...(conflictPath !== undefined ? { conflictPath } : {}),
                ...(conflictPaths.length > 0
                  ? {
                      conflictPaths: conflictPaths.slice(0, MAX_REPORTED_CONFLICT_PATHS),
                      conflictPathCount: conflictPaths.length,
                    }
                  : {}),
                conflictArtifactId: savedConflict.artifact.id,
                symbolDriftDetected,
                symbolDriftCheck,
                failOnSymbolDrift,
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
                symbolDriftCheck,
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
              symbolDriftCheck,
            },
          });

          const cmdPassed = result.exitCode === 0 && !result.timedOut;
          // Failing on drift fails closed when drift was not looked for.
          const passed = cmdPassed && !(failOnSymbolDrift && (symbolDriftDetected || !driftKnown));
          const status = cmdPassed
            ? symbolDriftDetected
              ? 'passed_with_drift'
              : driftKnown
                ? 'integrated'
                : 'integrated_unchecked'
            : 'verify_failed';

          return {
            // Drift findings quote module paths, symbol names and signatures from agent-written code.
            untrusted: symbolDriftFindings.length > 0,
            data: {
              passed,
              status,
              conflictStrategy,
              mergedArchiveArtifactId: savedMerged.artifact.id,
              symbolDriftDetected,
              symbolDriftCheck,
              failOnSymbolDrift,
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
}
