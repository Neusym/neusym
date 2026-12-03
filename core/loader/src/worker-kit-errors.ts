import { StoreError, type StoreErrorCode } from '@neusym/sdk';

/** Keys never copied onto a rebuilt error: its own message and stack, a cause that may not cross, and prototype keys. */
const SKIPPED_FIELDS: ReadonlySet<string> = new Set(['message', 'stack', 'cause', 'name', '__proto__', 'constructor', 'prototype']);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * What an error sends across the worker boundary (host to isolate, or back): its message, its class
 * name, and its own data fields (`code`, `details`, `retryable`, ...), each only if it can be cloned.
 * `code` is sent at the top level as well, as before.
 */
export function errorForCrossing(err: unknown): Record<string, unknown> {
  if (!(err instanceof Error)) return { message: String(err) };
  const fields: Record<string, unknown> = {};
  for (const key of Object.keys(err)) {
    if (SKIPPED_FIELDS.has(key)) continue;
    try {
      fields[key] = structuredClone((err as unknown as Record<string, unknown>)[key]);
    } catch {
      // Not data (a function, a socket): it stays behind.
    }
  }
  const code = fields.code;
  return {
    message: err.message,
    name: err.name,
    ...(typeof code === 'string' ? { code } : {}),
    ...(Object.keys(fields).length > 0 ? { fields } : {}),
  };
}

/**
 * The error a crossing message stands for, on the other side. A `StoreError` is rebuilt as the SDK's
 * class, so a kit's `err instanceof StoreError` (a CAS conflict it retries, say) holds in a worker
 * isolate as it does in process; any other error is an `Error` with the same name and data fields.
 */
export function errorFromCrossing(msg: Record<string, unknown>, fallbackMessage: string): Error {
  const message = typeof msg.message === 'string' ? msg.message : fallbackMessage;
  const fields = isPlainRecord(msg.fields) ? msg.fields : {};
  const code = typeof msg.code === 'string' ? msg.code : typeof fields.code === 'string' ? fields.code : undefined;
  if (msg.name === 'StoreError' && code !== undefined) {
    return new StoreError(code as StoreErrorCode, message, isPlainRecord(fields.details) ? fields.details : undefined);
  }
  const err = new Error(message);
  for (const [key, value] of Object.entries(fields)) {
    if (!SKIPPED_FIELDS.has(key)) (err as unknown as Record<string, unknown>)[key] = value;
  }
  if (typeof msg.name === 'string' && msg.name.length > 0) err.name = msg.name;
  if (code !== undefined) (err as Error & { code?: string }).code = code;
  return err;
}
