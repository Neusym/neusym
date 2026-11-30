import { SECRETS_PORT, type SecretsPort } from '@neusym/contract-secrets';
import type { RuntimeContext } from '@neusym/sdk';
import type { ConvergenceRuntime } from './types.js';

export const redact = (rt: ConvergenceRuntime, ctx: RuntimeContext, text: string): string => {
  const { handles } = rt;
  const secrets = handles.getPort<SecretsPort>(SECRETS_PORT);
  return (secrets ? secrets.redactText(ctx, text) : text).trim();
};
