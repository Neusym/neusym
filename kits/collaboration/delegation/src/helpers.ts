import type { DelegationBarrierOutcome, DelegationRecord } from '@neusym/contract-delegation';
import { findUnsafeDeclassificationSchema } from '@neusym/contract-tools';
import { stableHash, StoreError, type JsonSchema } from '@neusym/sdk';
import type { BatchItem, ExtractorSpec } from './types.js';

export async function casRetryDelay(attempt: number, seed: string): Promise<void> {
  const capMs = Math.min(150, 25 * Math.pow(1.5, Math.min(attempt, 6)));
  const bucket = parseInt(stableHash([seed, attempt]).slice(0, 8), 16) / 0x1_0000_0000;
  const delayMs = 2 + Math.floor(bucket * Math.max(1, capMs - 1));
  await new Promise<void>((resolve) => {
    setTimeout(resolve, delayMs);
  });
}

export function codedError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}

export function isCasConflict(err: unknown): boolean {
  if (err instanceof StoreError && err.code === 'CAS_CONFLICT') return true;
  return (err as { code?: unknown } | null)?.code === 'CAS_CONFLICT';
}

export function requireNonEmptyString(value: unknown, field: string, code = 'INVALID_DELEGATION_INPUT'): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw codedError(code, `Field "${field}" must be a non-empty string.`);
  }
  return value.trim();
}

export function stripEphemeralForHash(item: BatchItem): Record<string, unknown> {
  const { callId: _c, parentRunId: _r, ...stableFields } = item;
  return stableFields;
}

export function evaluateBarrier(
  mode: 'all' | 'any',
  delegations: readonly DelegationRecord[]
): DelegationBarrierOutcome | undefined {
  if (mode === 'all') {
    return delegations.every((d) => d.status !== 'active') ? 'all_settled' : undefined;
  }
  if (delegations.some((d) => d.status === 'completed')) {
    return 'first_completed';
  }
  if (delegations.every((d) => d.status !== 'active')) {
    return 'none_completed';
  }
  return undefined;
}

export function validateBatchItem(raw: unknown, index: number): BatchItem {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw codedError('INVALID_DELEGATION_BATCH', `Batch item at index ${index} must be an object.`);
  }
  const obj = raw as Record<string, unknown>;
  const prompt = requireNonEmptyString(obj.prompt, `items[${index}].prompt`, 'INVALID_DELEGATION_BATCH');
  if (obj.assignee !== undefined && (typeof obj.assignee !== 'string' || obj.assignee.trim().length === 0)) {
    throw codedError('INVALID_DELEGATION_BATCH', `items[${index}].assignee must be a non-empty string.`);
  }
  if (obj.arbiterId !== undefined && (typeof obj.arbiterId !== 'string' || obj.arbiterId.trim().length === 0)) {
    throw codedError('INVALID_DELEGATION_BATCH', `items[${index}].arbiterId must be a non-empty string.`);
  }
  if (obj.agentDefId !== undefined && (typeof obj.agentDefId !== 'string' || obj.agentDefId.trim().length === 0)) {
    throw codedError('INVALID_DELEGATION_BATCH', `items[${index}].agentDefId must be a non-empty string.`);
  }
  if (obj.workerRole !== undefined && (typeof obj.workerRole !== 'string' || obj.workerRole.trim().length === 0)) {
    throw codedError('INVALID_DELEGATION_BATCH', `items[${index}].workerRole must be a non-empty string.`);
  }
  if (
    obj.contextItems !== undefined &&
    (!Array.isArray(obj.contextItems) ||
      obj.contextItems.some(
        (c) =>
          c === null ||
          typeof c !== 'object' ||
          Array.isArray(c) ||
          typeof (c as { id?: unknown }).id !== 'string' ||
          typeof (c as { kind?: unknown }).kind !== 'string'
      ))
  ) {
    throw codedError(
      'INVALID_DELEGATION_BATCH',
      `items[${index}].contextItems must be an array of context items with string "id" and "kind".`
    );
  }
  if (
    obj.procedureInput !== undefined &&
    (obj.procedureInput === null || typeof obj.procedureInput !== 'object' || Array.isArray(obj.procedureInput))
  ) {
    throw codedError('INVALID_DELEGATION_BATCH', `items[${index}].procedureInput must be a plain object.`);
  }
  return {
    prompt,
    ...(obj.contextItems !== undefined ? { contextItems: obj.contextItems as BatchItem['contextItems'] } : {}),
    ...(typeof obj.assignee === 'string' ? { assignee: obj.assignee.trim() } : {}),
    ...(typeof obj.arbiterId === 'string' ? { arbiterId: obj.arbiterId.trim() } : {}),
    ...(obj.outputSchema !== undefined ? { outputSchema: obj.outputSchema as BatchItem['outputSchema'] } : {}),
    ...(typeof obj.parentRunId === 'string' ? { parentRunId: obj.parentRunId } : {}),
    ...(typeof obj.callId === 'string' ? { callId: obj.callId } : {}),
    ...(typeof obj.agentDefId === 'string' ? { agentDefId: obj.agentDefId.trim() } : {}),
    ...(typeof obj.workerRole === 'string' ? { workerRole: obj.workerRole.trim() } : {}),
    ...(obj.procedureInput !== undefined
      ? { procedureInput: obj.procedureInput as Readonly<Record<string, unknown>> }
      : {}),
    // Only ever narrows what the child may do, so any caller may ask for it.
    ...(obj.isolatedReader === true ? { isolatedReader: true } : {}),
  };
}

export const formatFinishedDelegation = (rec: DelegationRecord) => ({
  untrusted: rec.childTainted !== false,
  data: {
    status: rec.status,
    delegationId: rec.id,
    childTaskId: rec.childTaskId,
    ...(rec.output !== undefined ? { output: rec.output } : {}),
    ...(rec.structuredOutput !== undefined ? { structuredOutput: rec.structuredOutput } : {}),
    ...(rec.haltCode !== undefined ? { haltCode: rec.haltCode } : {}),
    ...(rec.haltReason !== undefined ? { haltReason: rec.haltReason } : {}),
  },
});

/**
 * The `extractors` config, checked at boot: every name unique, and every `outputSchema` one
 * tool-gateway would accept as a declassification policy (bounded strings and arrays, no free-form
 * objects). An unsafe schema stops the workspace instead of shipping a reader that leaks text.
 */
export function parseExtractors(raw: unknown): ExtractorSpec[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw codedError('INVALID_KIT_CONFIG', 'delegation: extractors must be an array.');
  const seen = new Set<string>();
  return raw.map((entry, idx) => {
    const e = entry as Record<string, unknown>;
    const name = requireNonEmptyString(e.name, `extractors[${idx}].name`, 'INVALID_KIT_CONFIG');
    if (seen.has(name)) throw codedError('INVALID_KIT_CONFIG', `delegation: extractor "${name}" is defined twice.`);
    seen.add(name);
    const outputSchema = e.outputSchema as JsonSchema;
    const issues = findUnsafeDeclassificationSchema(outputSchema);
    if (issues.length > 0) {
      throw codedError('INVALID_KIT_CONFIG', `delegation: extractor "${name}" outputSchema is not a safe declassification schema: ${issues.join(' ')}`);
    }
    return {
      name,
      description: requireNonEmptyString(e.description, `extractors[${idx}].description`, 'INVALID_KIT_CONFIG'),
      prompt: requireNonEmptyString(e.prompt, `extractors[${idx}].prompt`, 'INVALID_KIT_CONFIG'),
      inputSchema: (e.inputSchema as JsonSchema | undefined) ?? { type: 'object' },
      outputSchema,
      ...(typeof e.agentDefId === 'string' && e.agentDefId.trim().length > 0 ? { agentDefId: e.agentDefId.trim() } : {}),
    };
  });
}

/** An extractor's prompt with each `{{field}}` replaced by the call's scalar argument (else nothing). */
export function renderExtractorPrompt(template: string, args: Readonly<Record<string, unknown>>): string {
  return template.replace(/\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g, (_m, field: string) => {
    const value = Object.hasOwn(args, field) ? args[field] : undefined;
    return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' ? String(value) : '';
  });
}
