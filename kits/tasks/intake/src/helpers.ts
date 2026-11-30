import { StoreError } from '@neusym/sdk';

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
