import type { ArtifactsPort } from '@neusym/contract-artifacts';
import { validateSessionArchive, type RunnerArchiveEntry, type RunnerSessionArchive } from '@neusym/contract-runner';
import type { TaskRecord } from '@neusym/contract-tasks';
import type { CliRun } from './cli-run.js';
import { ARCHIVE_CONTENT_TYPE, CODE_ARCHIVE_ARTIFACT_NOT_FOUND, CODE_INVALID_ARCHIVE_ARTIFACT } from './constants.js';
import type { SessionSourceSpec } from './types.js';

/** The session archives a run starts from (`applyArchiveArtifactId(s)`), and what they leave in the tree. */
export interface PreAppliedArchives {
  readonly preApplyArchives: RunnerSessionArchive[];
  /** Each path the archives touch, as the last one leaves it. */
  readonly preAppliedEntries: Map<string, RunnerArchiveEntry>;
  /** Paths an archive deleted after an earlier one wrote them: the merged tree may or may not have them. */
  readonly preAppliedMayBeAbsent: Set<string>;
}

/**
 * Loads and checks the session archives the run starts from. An archive that is missing, of another
 * content type or not a valid `RunnerSessionArchive` fails the task, which comes back as `refused`.
 */
export const loadPreApplyArchives = async (
  cliRun: CliRun,
  artifacts: ArtifactsPort,
  sessionSource: SessionSourceSpec
): Promise<PreAppliedArchives | { readonly refused: TaskRecord }> => {
  const { ctx, task, tasks } = cliRun;
  const preApplyArchiveIds: readonly string[] =
    sessionSource.applyArchiveArtifactId !== undefined
      ? [sessionSource.applyArchiveArtifactId]
      : (sessionSource.applyArchiveArtifactIds ?? []);
  const preApplyArchives: RunnerSessionArchive[] = [];
  const preAppliedEntries = new Map<string, RunnerArchiveEntry>();
  const preAppliedMayBeAbsent = new Set<string>();
  for (const archiveArtifactId of preApplyArchiveIds) {
    const loaded = await artifacts.getArtifactContent(ctx, archiveArtifactId);
    if (!loaded) {
      return {
        refused: await tasks.transitionTask(ctx, task.id, 'failed', {
          haltCode: CODE_ARCHIVE_ARTIFACT_NOT_FOUND,
          haltReason: `Archive artifact "${archiveArtifactId}" was not found.`,
        }),
      };
    }
    const mime = loaded.artifact.contentType.split(';', 1)[0]!.trim().toLowerCase();
    if (mime !== ARCHIVE_CONTENT_TYPE) {
      return {
        refused: await tasks.transitionTask(ctx, task.id, 'failed', {
          haltCode: CODE_INVALID_ARCHIVE_ARTIFACT,
          haltReason: `Artifact "${archiveArtifactId}" has contentType "${loaded.artifact.contentType}", expected "${ARCHIVE_CONTENT_TYPE}".`,
        }),
      };
    }
    const rawText =
      loaded.text !== undefined
        ? loaded.text
        : new TextDecoder('utf-8', { fatal: false }).decode(loaded.content);
    let parsedArchive: RunnerSessionArchive;
    try {
      parsedArchive = JSON.parse(rawText) as RunnerSessionArchive;
      validateSessionArchive(parsedArchive);
    } catch (err) {
      return {
        refused: await tasks.transitionTask(ctx, task.id, 'failed', {
          haltCode: CODE_INVALID_ARCHIVE_ARTIFACT,
          haltReason: `Artifact "${archiveArtifactId}" is not a valid RunnerSessionArchive: ${err instanceof Error ? err.message : String(err)}`,
        }),
      };
    }
    preApplyArchives.push(parsedArchive);
    for (const entry of parsedArchive.entries) {
      const prev = preAppliedEntries.get(entry.path);
      if (prev !== undefined && prev.kind !== 'deleted' && entry.kind === 'deleted') {
        preAppliedMayBeAbsent.add(entry.path);
      } else {
        preAppliedMayBeAbsent.delete(entry.path);
      }
      preAppliedEntries.set(entry.path, entry);
    }
  }
  return { preApplyArchives, preAppliedEntries, preAppliedMayBeAbsent };
};
