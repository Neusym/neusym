import { REDACTOR_PORT, type RedactorPort } from '@neusym/contract-redactor';
import { CODE_WORKING_STATE_INVALID } from '@neusym/contract-working-state';
import type { RuntimeContext } from '@neusym/sdk';
import { codedError } from './helpers.js';
import type { WorkingStateRuntime } from './types.js';

export const sanitizeText = (rt: WorkingStateRuntime, ctx: RuntimeContext, raw: unknown, fieldName: string): string => {
  const { handles, maxCharsPerEntry } = rt;
  if (typeof raw !== 'string') {
    throw codedError(CODE_WORKING_STATE_INVALID, `${fieldName} must be a string.`);
  }
  const secrets = handles.getPort<RedactorPort>(REDACTOR_PORT);
  const redacted = secrets ? secrets.redactText(ctx, raw) : raw;
  return redacted.trim().slice(0, maxCharsPerEntry);
};

export const sanitizeList = (rt: WorkingStateRuntime, ctx: RuntimeContext, raw: unknown, fieldName: string): string[] => {
  if (!Array.isArray(raw)) {
    throw codedError(CODE_WORKING_STATE_INVALID, `${fieldName} must be an array of strings.`);
  }
  const out: string[] = [];
  for (let i = 0; i < raw.length; i++) {
    const cleaned = sanitizeText(rt, ctx, raw[i], `${fieldName}[${i}]`);
    if (cleaned.length > 0) out.push(cleaned);
  }
  return out;
};
