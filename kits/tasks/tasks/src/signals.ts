import {
  CODE_EXTERNAL_SIGNAL_HOST_ONLY,
  CODE_INVALID_SIGNAL,
  CODE_SIGNAL_KIND_RESERVED,
  CODE_SIGNAL_RESOLUTION_MISMATCH,
  EVENT_SIGNAL_RESOLVED,
  EXTERNAL_SIGNAL_KIND_PREFIX,
  type ResolveExternalSignalInput,
  type ResolveExternalSignalResult,
  type SignalResolvedPayload,
} from '@neusym/contract-tasks';
import type { RuntimeContext } from '@neusym/sdk';
import { EXTERNAL_SIGNALS, TASKS_KIT } from './constants.js';
import { isCasConflict } from './helpers.js';
import type { ExternalSignalResolution, TasksRuntime } from './types.js';

/** `external.<name>`: a lowercase name, so a kind reads the same in a plan, a tool and a route. */
const EXTERNAL_KIND_RE = /^external\.[a-z0-9][a-z0-9._-]{0,63}$/;
/** Printable ASCII without spaces: a ref names a thing (`owner/repo@<sha>`), it is not text. */
const REF_RE = /^[\x21-\x7e]{1,256}$/;
const RESOLUTION_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const TASK_ID_RE = /^[\x21-\x7e]{1,128}$/;

const coded = (code: string, message: string): Error => Object.assign(new Error(message), { code });

function checkedInput(input: ResolveExternalSignalInput): ResolveExternalSignalInput {
  const raw = (input ?? {}) as Partial<Record<keyof ResolveExternalSignalInput, unknown>>;
  if (typeof raw.kind !== 'string' || !raw.kind.startsWith(EXTERNAL_SIGNAL_KIND_PREFIX)) {
    throw coded(
      CODE_SIGNAL_KIND_RESERVED,
      `Signal kind ${JSON.stringify(raw.kind)} is not an external one ("${EXTERNAL_SIGNAL_KIND_PREFIX}<name>"): the kit that owns it resolves it.`
    );
  }
  if (!EXTERNAL_KIND_RE.test(raw.kind)) {
    throw coded(CODE_INVALID_SIGNAL, `Signal kind "${raw.kind}" must match ${EXTERNAL_KIND_RE}.`);
  }
  if (typeof raw.ref !== 'string' || !REF_RE.test(raw.ref)) {
    throw coded(CODE_INVALID_SIGNAL, 'Signal ref must be 1-256 printable ASCII characters without spaces.');
  }
  if (typeof raw.resolutionId !== 'string' || !RESOLUTION_ID_RE.test(raw.resolutionId)) {
    throw coded(CODE_INVALID_SIGNAL, `Signal resolutionId must match ${RESOLUTION_ID_RE}.`);
  }
  if (raw.taskId !== undefined && (typeof raw.taskId !== 'string' || !TASK_ID_RE.test(raw.taskId))) {
    throw coded(CODE_INVALID_SIGNAL, 'Signal taskId must be 1-128 printable ASCII characters without spaces.');
  }
  return {
    kind: raw.kind,
    ref: raw.ref,
    resolutionId: raw.resolutionId,
    ...(raw.taskId !== undefined ? { taskId: raw.taskId as string } : {}),
  };
}

const sameSignal = (a: ExternalSignalResolution, b: ResolveExternalSignalInput): boolean =>
  a.kind === b.kind && a.ref === b.ref && a.taskId === b.taskId;

/**
 * `tasks@1` `resolveExternalSignal`. The resolution record and its `signal.resolved` event are
 * committed together, under the resolution id, so a repeated call (a webhook delivered twice)
 * finds the record and publishes nothing; this kit's own `signal.resolved` handler then wakes the
 * waiting tasks as it does for any other resolver. `caller` is the kit the kernel named for the
 * call (`handles.callerKitId()`, read when the call started): any kit at all is refused.
 */
export async function resolveExternalSignal(
  runtime: TasksRuntime,
  ctx: RuntimeContext,
  input: ResolveExternalSignalInput,
  caller: string | undefined
): Promise<ResolveExternalSignalResult> {
  if (caller !== undefined) {
    throw coded(CODE_EXTERNAL_SIGNAL_HOST_ONLY, `Kit "${caller}" may not resolve signals from outside: only the host does.`);
  }
  const signal = checkedInput(input);
  const store = runtime.handles.storeFor(ctx);
  const result = (duplicate: boolean): ResolveExternalSignalResult => ({ ...signal, duplicate });
  const settled = (existing: ExternalSignalResolution): ResolveExternalSignalResult => {
    if (!sameSignal(existing, signal)) {
      throw coded(
        CODE_SIGNAL_RESOLUTION_MISMATCH,
        `Resolution "${signal.resolutionId}" was already used for ${existing.kind} "${existing.ref}"${existing.taskId !== undefined ? ` (task ${existing.taskId})` : ''}.`
      );
    }
    return result(true);
  };

  const existing = await store.get<ExternalSignalResolution>(EXTERNAL_SIGNALS, signal.resolutionId);
  if (existing) return settled(existing.data);

  const record: ExternalSignalResolution = {
    ...signal,
    ...(ctx.actorId !== undefined ? { resolvedBy: ctx.actorId } : {}),
    createdAt: ctx.nowIso(),
  };
  const payload: SignalResolvedPayload = {
    kind: signal.kind,
    ref: signal.ref,
    ...(signal.taskId !== undefined ? { taskId: signal.taskId } : {}),
  };
  try {
    await store.commit({
      writes: [
        {
          kind: 'put',
          collection: EXTERNAL_SIGNALS,
          id: signal.resolutionId,
          data: record as unknown as Record<string, unknown>,
          expectedVersion: 0,
        },
      ],
      events: [{ type: EVENT_SIGNAL_RESOLVED, source: TASKS_KIT.id, traceId: ctx.traceId, payload }],
    });
  } catch (err) {
    if (!isCasConflict(err)) throw err;
    // A concurrent call with the same resolution id committed first.
    const raced = await store.get<ExternalSignalResolution>(EXTERNAL_SIGNALS, signal.resolutionId);
    if (!raced) throw err;
    return settled(raced.data);
  }
  return result(false);
}
