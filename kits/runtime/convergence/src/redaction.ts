import { REDACTOR_PORT, type RedactorPort } from '@neusym/contract-redactor';
import type { RuntimeContext } from '@neusym/sdk';
import type { ConvergenceRuntime } from './types.js';

export const redact = (rt: ConvergenceRuntime, ctx: RuntimeContext, text: string): string => {
  const { handles } = rt;
  const secrets = handles.getPort<RedactorPort>(REDACTOR_PORT);
  return (secrets ? secrets.redactText(ctx, text) : text).trim();
};
