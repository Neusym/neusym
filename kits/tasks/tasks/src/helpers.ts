import { CODE_INVALID_PROCEDURE_INPUT, MAX_PROCEDURE_INPUT_BYTES, type PruneTasksOptions } from '@neusym/contract-tasks';
import { stableJson, type RuntimeContext } from '@neusym/sdk';
import { DAY_MS, SIGNAL_WAIT_RETRIES } from './constants.js';
import type { SignalResolution } from './types.js';

export function resolvePruneCutoff(ctx: RuntimeContext, options: PruneTasksOptions): string {
  if (options.beforeIso !== undefined && options.olderThanDays !== undefined) {
    throw new Error('pruneTasks accepts either olderThanDays or beforeIso, not both.');
  }
  if (options.beforeIso !== undefined) {
    const parsed = Date.parse(options.beforeIso);
    if (!Number.isFinite(parsed)) {
      throw new Error(`Invalid beforeIso timestamp: "${options.beforeIso}".`);
    }
    return new Date(parsed).toISOString();
  }
  if (options.olderThanDays !== undefined) {
    if (typeof options.olderThanDays !== 'number' || !Number.isFinite(options.olderThanDays) || options.olderThanDays < 0) {
      throw new Error(`olderThanDays must be a non-negative finite number, got ${options.olderThanDays}.`);
    }
    return new Date(ctx.nowMs() - options.olderThanDays * DAY_MS).toISOString();
  }
  throw new Error('pruneTasks requires either olderThanDays or beforeIso.');
}

export const runFenceScope = (runId: string): string => `run:${runId}`;

export const isUnconsumed = (resolution: SignalResolution): boolean => (resolution.consumedBy ?? []).length === 0;

export const signalWaitId = (kind: string, ref: string): string => JSON.stringify([kind, ref]);

export const isCasConflict = (err: unknown): boolean => (err as { code?: unknown } | undefined)?.code === 'CAS_CONFLICT';

export async function retryOnCasConflict<T>(fn: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (!isCasConflict(err) || attempt >= SIGNAL_WAIT_RETRIES) throw err;
    }
  }
}

export function validateProcedureInput(raw: unknown): Readonly<Record<string, unknown>> {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw Object.assign(
      new Error('Task procedureInput must be a plain JSON object.'),
      { code: CODE_INVALID_PROCEDURE_INPUT }
    );
  }
  const serialized = stableJson(raw);
  const bytes = new TextEncoder().encode(serialized).byteLength;
  if (bytes > MAX_PROCEDURE_INPUT_BYTES) {
    throw Object.assign(
      new Error(`Task procedureInput exceeds ${MAX_PROCEDURE_INPUT_BYTES} bytes (${bytes} bytes).`),
      { code: CODE_INVALID_PROCEDURE_INPUT }
    );
  }
  return JSON.parse(serialized) as Readonly<Record<string, unknown>>;
}

export const keyOf = (tenantId: string, id: string): string => `${tenantId}\u0000${id}`;
