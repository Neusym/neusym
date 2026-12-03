import { hmacSha256Hex, StoreError } from '@neusym/sdk';

/**
 * One record per (source, eventId), under an id derived from that pair. The create-only write of
 * this record is the claim that makes admission happen once: a duplicate delivery, concurrent or
 * after a crash, meets the existing record instead of creating a second task.
 */
export function intakeRecordId(source: string, eventId: string): string {
  return JSON.stringify([source, eventId]);
}

export function externalEventRecordId(source: string, eventId: string): string {
  return JSON.stringify(['ext', source, eventId]);
}

export function intentHeadId(kind: 'task' | 'external_event', source: string, intentKey: string): string {
  return JSON.stringify([kind, source, intentKey]);
}

export function triggerStateId(ruleId: string, groupKey: string): string {
  return JSON.stringify([ruleId, groupKey]);
}

export function rateBucketId(scope: string, bucketKey: string): string {
  return JSON.stringify([scope, bucketKey]);
}

/** The key of a producer's registration in one tenant (`IntakeRuntime.trustedProducers`). */
export function producerKey(tenantId: string, producerId: string): string {
  return JSON.stringify([tenantId, producerId]);
}

/**
 * What is kept of a producer's token: a hash keyed by the tenant and producer, so the stored value
 * proves nothing about the token anywhere else, and equal tokens of two producers hash apart.
 */
export function producerTokenHash(tenantId: string, producerId: string, token: string): string {
  return hmacSha256Hex(`neusym-intake-producer\u0000${tenantId}\u0000${producerId}`, token);
}

/** Sets `key` as the most recently used entry of `map`, dropping the least recently used past `max`. */
export function touchBounded<V>(map: Map<string, V>, key: string, value: V, max: number): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > max) {
    const oldest = map.keys().next();
    if (oldest.done === true) break;
    map.delete(oldest.value);
  }
}

/** Compares without stopping at the first difference, so timing does not reveal the token. */
export function constantTimeEqual(a: string, b: string): boolean {
  let diff = a.length ^ b.length;
  const length = Math.max(a.length, b.length);
  for (let i = 0; i < length; i++) {
    diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  }
  return diff === 0;
}

export function isCasConflict(err: unknown): boolean {
  return err instanceof StoreError && err.code === 'CAS_CONFLICT';
}

export function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}
