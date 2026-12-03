import { REDACTOR_PORT, type RedactorPort } from '@neusym/contract-redactor';
import type { RuntimeContext } from '@neusym/sdk';
import { MIN_LEASE_TTL_MS } from './constants.js';
import { codedError } from './helpers.js';
import type { BlackboardRuntime } from './types.js';

export function getRedactor(rt: BlackboardRuntime, ctx: RuntimeContext): ((text: string) => string) | undefined {
  const { handles } = rt;
  const secrets = handles.getPort<RedactorPort>(REDACTOR_PORT);
  return secrets ? (t: string) => secrets.redactText(ctx, t) : undefined;
}

export function resolveTtlMs(rt: BlackboardRuntime, ttlMs: number | undefined): number {
  const { maxLeaseTtlMs, defaultLeaseTtlMs } = rt;
  const value = ttlMs ?? defaultLeaseTtlMs;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < MIN_LEASE_TTL_MS || value > maxLeaseTtlMs) {
    throw codedError(
      'INVALID_LEASE_TTL',
      `Lease ttlMs must be between ${MIN_LEASE_TTL_MS} and ${maxLeaseTtlMs} ms (got ${String(value)}).`
    );
  }
  return Math.floor(value);
}

export async function resolveHolderTaskId(rt: BlackboardRuntime, ctx: RuntimeContext, holderRunId: string): Promise<string | undefined> {
  const { tasks } = rt;
  try {
    const run = await tasks.getRun(ctx, holderRunId);
    if (run?.taskId) return run.taskId;
  } catch {
    // Ignore if run lookup fails for synthetic run ids; fall back to ctx.taskId below.
  }
  return holderRunId === ctx.runId ? ctx.taskId : undefined;
}
