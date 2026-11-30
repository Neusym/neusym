import { isValidSha256 } from '@neusym/contract-blobs';
import { CONTEXT_KIND_ATTACHMENT, type ActiveAgentDefPointer, type AgentDefRecord } from '@neusym/contract-executor';
import { modelErrorCodeOf } from '@neusym/contract-model';
import {
  TASK_PROMPT_CONTEXT_KIND,
  TASK_PROMPT_ITEM_ID_PREFIX,
  type RunCheckpoint,
  type TaskRecord,
  type ToolObservation,
} from '@neusym/contract-tasks';
import type { ContextItem } from '@neusym/sdk';
import { STATE_FORMAT } from './constants.js';
import type {
  HarnessState,
  ParsedBlobAttachment,
  PendingTurn,
  StoredActiveAgentDefPointer,
  StoredAgentDefDoc,
} from './types.js';

export const activeDocIdFor = (name: string): string => `__active__:${name}`;
export const headDocIdFor = (name: string): string => `__head__:${name}`;

/** A context item that claims to be the task prompt, which only the harness itself adds. */
export const posesAsPrompt = (item: ContextItem): boolean =>
  item.kind === TASK_PROMPT_CONTEXT_KIND || (typeof item.id === 'string' && item.id.startsWith(TASK_PROMPT_ITEM_ID_PREFIX));

export function toAgentDefRecord(doc: StoredAgentDefDoc): AgentDefRecord {
  const { kind: _kind, ...record } = doc;
  return record;
}

export function toActivePointer(doc: StoredActiveAgentDefPointer): ActiveAgentDefPointer {
  return {
    name: doc.pointerName,
    agentDefId: doc.agentDefId,
    version: doc.version,
    ...(doc.releaseId !== undefined ? { releaseId: doc.releaseId } : {}),
    activatedAt: doc.activatedAt,
    ...(doc.activatedBy !== undefined ? { activatedBy: doc.activatedBy } : {}),
  };
}

export const isPendingTurn = (value: unknown): value is PendingTurn => {
  const turn = value as Partial<PendingTurn> | null;
  return (
    turn !== null &&
    typeof turn === 'object' &&
    Array.isArray(turn.calls) &&
    typeof turn.next === 'number' &&
    Number.isInteger(turn.next) &&
    turn.next >= 0 &&
    turn.next < turn.calls.length &&
    typeof turn.wait?.kind === 'string' &&
    typeof turn.wait.ref === 'string' &&
    (turn.precomputed === undefined ||
      (turn.precomputed !== null && typeof turn.precomputed === 'object' && !Array.isArray(turn.precomputed)))
  );
};

/**
 * The harness state in a checkpoint, a fresh one for a run that has not started, or `undefined` when
 * the run was checkpointed by something else (another executor, an older format): resuming from
 * state it cannot read would replay the run without its history.
 */
export function readState(checkpoint: RunCheckpoint): HarnessState | undefined {
  const state = checkpoint.executorState;
  if (state === undefined) {
    return checkpoint.step === 0 ? { format: STATE_FORMAT, messages: [], toolCallSignatures: [] } : undefined;
  }
  if (state.format !== STATE_FORMAT || !Array.isArray(state.messages) || !Array.isArray(state.toolCallSignatures)) {
    return undefined;
  }
  if (state.pendingTurn !== undefined && !isPendingTurn(state.pendingTurn)) return undefined;
  return state as unknown as HarnessState;
}

/** Names one signal resolution, so each is delivered into a run once. */
export function signalKeyOf(signal: NonNullable<TaskRecord['signal']>): string {
  // A resolution id tells a second resolution of the same kind and ref (even with the same outcome
  // and resolver) from the first.
  return signal.resolutionId !== undefined
    ? `resolution:${signal.resolutionId}`
    : `${signal.kind}:${signal.ref}:${signal.outcome ?? ''}:${signal.resolvedBy ?? ''}`;
}

/**
 * Retain only explicitly declared scalar facts. A declared field the result leaves out is simply not
 * recorded: tools omit fields that do not apply to a given result (sandbox.verify_archive has no
 * `archiveTaskId` for a multi-archive run, no `logArtifactId` when there was no output), and dropping
 * the whole record then hid the facts that were there, such as which archive was verified. A
 * declared field holding a non-scalar value still leaves the observation unverified, since the
 * result is not the shape the tool promised. No declared field present means no evidence.
 */
export function selectEvidence(fields: readonly string[] | undefined, data: unknown): ToolObservation['evidence'] {
  if (!fields?.length || !data || typeof data !== 'object' || Array.isArray(data)) return undefined;
  const entries: [string, string | number | boolean | null][] = [];
  for (const field of fields) {
    if (!Object.hasOwn(data, field)) continue;
    const value = (data as Record<string, unknown>)[field];
    if (value !== null && typeof value !== 'string' && typeof value !== 'boolean' &&
        !(typeof value === 'number' && Number.isFinite(value))) return undefined;
    entries.push([field, value]);
  }
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

/** How many times in a row the last entry of `signatures` equals `signature`. */
export function countTrailing(signatures: readonly string[], signature: string): number {
  let count = 0;
  for (let i = signatures.length - 1; i >= 0 && signatures[i] === signature; i--) count++;
  return count;
}

/** Preserves driver-provided `MODEL_*` codes while recognizing timeout/abort errors. */
export function modelErrorCode(err: unknown): string {
  return modelErrorCodeOf(err);
}

export function errorField(err: unknown, key: 'modelId' | 'provider'): string | undefined {
  if (err === null || typeof err !== 'object') return undefined;
  const v = (err as Record<string, unknown>)[key];
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

export function extractBlobAttachment(item: ContextItem): ParsedBlobAttachment | undefined {
  const fromContent =
    item.content !== null && typeof item.content === 'object' && !Array.isArray(item.content)
      ? (item.content as Record<string, unknown>)
      : undefined;
  const fromMeta = item.meta;
  const isDeclaredAttachment =
    item.kind === CONTEXT_KIND_ATTACHMENT ||
    typeof fromMeta?.blobSha256 === 'string' ||
    typeof fromContent?.blobSha256 === 'string';
  if (!isDeclaredAttachment) return undefined;

  const rawSha =
    typeof fromContent?.blobSha256 === 'string'
      ? fromContent.blobSha256
      : typeof fromMeta?.blobSha256 === 'string'
        ? fromMeta.blobSha256
        : undefined;
  const rawMedia =
    typeof fromContent?.mediaType === 'string'
      ? fromContent.mediaType
      : typeof fromMeta?.mediaType === 'string'
        ? fromMeta.mediaType
        : undefined;
  if (!rawSha || !isValidSha256(rawSha) || !rawMedia || rawMedia.trim().length === 0) return undefined;

  const filename =
    typeof fromContent?.filename === 'string' && fromContent.filename.trim().length > 0
      ? fromContent.filename.trim()
      : typeof fromMeta?.filename === 'string' && fromMeta.filename.trim().length > 0
        ? fromMeta.filename.trim()
        : undefined;
  const caption =
    typeof fromContent?.caption === 'string' && fromContent.caption.trim().length > 0
      ? fromContent.caption.trim()
      : typeof item.content === 'string' && item.content.trim().length > 0
        ? item.content.trim()
        : undefined;
  const rawSize = fromContent?.sizeBytes ?? fromMeta?.sizeBytes;
  const sizeBytes =
    typeof rawSize === 'number' && Number.isInteger(rawSize) && rawSize >= 0 ? rawSize : undefined;

  return {
    sha256: rawSha,
    mediaType: rawMedia.trim(),
    ...(filename !== undefined ? { filename } : {}),
    ...(caption !== undefined ? { caption } : {}),
    ...(sizeBytes !== undefined ? { sizeBytes } : {}),
  };
}

export function hasUnmetCriteriaWithoutTools(task: TaskRecord, observations: readonly ToolObservation[]): boolean {
  if (!task.acceptanceCriteria || task.acceptanceCriteria.length === 0) return false;
  const okObs = observations.filter((o) => o.status === 'ok');
  for (const criterion of task.acceptanceCriteria) {
    if (criterion.requiredEvidenceKinds && criterion.requiredEvidenceKinds.length > 0) return true;
    if (criterion.requiredEvidenceFields && criterion.requiredEvidenceFields.length > 0) return true;
    if (criterion.minEvidenceCount !== undefined && okObs.length < criterion.minEvidenceCount) return true;
    if (criterion.requiredToolObservations && criterion.requiredToolObservations.length > 0) {
      for (const req of criterion.requiredToolObservations) {
        let lastMutIdx = -1;
        if (req.afterLastMutatingTool === true) {
          const explicitMutators = req.mutatingToolNames ? new Set(req.mutatingToolNames) : undefined;
          for (let i = 0; i < observations.length; i++) {
            const o = observations[i]!;
            if (o.status !== 'ok' || o.toolName === req.toolName) continue;
            const isMutating = explicitMutators
              ? explicitMutators.has(o.toolName)
              : o.effect !== undefined && o.effect !== 'read';
            if (isMutating) lastMutIdx = i;
          }
        }
        const matching = observations.filter((o, idx) => {
          if (o.status !== 'ok' || o.toolName !== req.toolName) return false;
          if (req.trustedOnly === true && o.untrusted !== false) return false;
          if (req.afterLastMutatingTool === true && idx <= lastMutIdx) return false;
          return true;
        });
        if (matching.length < (req.minCount ?? 1)) return true;
      }
    }
  }
  return false;
}
