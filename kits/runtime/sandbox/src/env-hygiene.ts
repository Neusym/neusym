const FORBIDDEN_ENV_NAME_PATTERN =
  /(?:^|_)(?:API_KEY|SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE_KEY|CREDENTIAL|CREDENTIALS|AUTHORIZATION|COOKIE|SESSION_KEY)(?:$|_)|^DATABASE_URL$/i;

/**
 * Returns `true` when an environment variable name looks like a credential, token, secret, or
 * connection string that must never be injected into an untrusted sandbox runner (zero-secret
 * sandbox boundary).
 */
export function isForbiddenSecretEnvName(name: string): boolean {
  return FORBIDDEN_ENV_NAME_PATTERN.test(name.trim());
}

export interface SandboxInputHygieneOptions {
  readonly args?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly files?: Readonly<Record<string, string>>;
  /** Optional `secrets@1` redactor used to detect leased secret values before sandbox execution. */
  readonly redactText?: (text: string) => string;
  /** When true, also rejects leased secret values in `args` and `files` (default `false`: checks `env` only). */
  readonly checkArgsAndFiles?: boolean;
}

/**
 * Enforces the zero-secret sandbox environment boundary before `runner.exec` is invoked:
 * 1. Rejects credential/token/secret environment variable names (`SANDBOX_SECRET_ENV_FORBIDDEN`).
 * 2. When `redactText` is bound, rejects any environment variable value (and optionally `args` /
 *    `files` when `checkArgsAndFiles: true`) containing a leased secret
 *    (`SANDBOX_SECRET_INPUT_FORBIDDEN`).
 */
export function assertZeroSecretSandboxInputs(input: SandboxInputHygieneOptions): void {
  const { args = [], env, files, redactText, checkArgsAndFiles = false } = input;

  if (env) {
    for (const [key, value] of Object.entries(env)) {
      if (isForbiddenSecretEnvName(key)) {
        throw Object.assign(
          new Error(`Sandbox environment variable "${key}" is forbidden by the zero-secret sandbox boundary.`),
          { code: 'SANDBOX_SECRET_ENV_FORBIDDEN' }
        );
      }
      if (redactText && redactText(value) !== value) {
        throw Object.assign(
          new Error(`Sandbox environment variable "${key}" contains a leased secret value.`),
          { code: 'SANDBOX_SECRET_INPUT_FORBIDDEN' }
        );
      }
    }
  }

  if (redactText && checkArgsAndFiles) {
    for (const arg of args) {
      if (redactText(arg) !== arg) {
        throw Object.assign(new Error('Sandbox command arguments contain a leased secret value.'), {
          code: 'SANDBOX_SECRET_INPUT_FORBIDDEN',
        });
      }
    }
    if (files) {
      for (const [path, content] of Object.entries(files)) {
        if (redactText(content) !== content) {
          throw Object.assign(
            new Error(`Sandbox staged file "${path}" contains a leased secret value.`),
            { code: 'SANDBOX_SECRET_INPUT_FORBIDDEN' }
          );
        }
      }
    }
  }
}
