import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { SECRETS_PORT, type SecretsPort } from '@neusym/contract-secrets';
import { TOOLS_PORT, type ToolsPort } from '@neusym/contract-tools';
import memoryBlobsEngine from '@neusym/engine-blobs-memory';
import inprocBusEngine from '@neusym/engine-bus-inproc';
import processRunnerEngine from '@neusym/engine-runner-process';
import memoryStoreEngine from '@neusym/engine-store-memory';
import toolGatewayKit from '@neusym/kit-tool-gateway';
import type { EngineDefinition } from '@neusym/sdk';
import { bootKitInIsolation } from '@neusym/testkit';
import sandboxKit, {
  assertZeroSecretSandboxInputs,
  isForbiddenSecretEnvName,
} from '../src/index.js';

describe('@neusym/kit-sandbox zero-secret environment hygiene module', () => {
  it('identifies credential env var names and blocks leased secret values from entering sandbox inputs', () => {
    assert.equal(isForbiddenSecretEnvName('OPENAI_API_KEY'), true);
    assert.equal(isForbiddenSecretEnvName('NEUSYM_OPERATOR_TOKEN'), true);
    assert.equal(isForbiddenSecretEnvName('AWS_SECRET_ACCESS_KEY'), true);
    assert.equal(isForbiddenSecretEnvName('DATABASE_URL'), true);
    assert.equal(isForbiddenSecretEnvName('LANG'), false);
    assert.equal(isForbiddenSecretEnvName('SKILL_INPUT'), false);

    assert.throws(
      () => assertZeroSecretSandboxInputs({ env: { GITHUB_TOKEN: 'abc' } }),
      /SANDBOX_SECRET_ENV_FORBIDDEN|forbidden by the zero-secret sandbox boundary/
    );

    const redact = (s: string) => s.replaceAll('top-secret-123', '[REDACTED]');
    assert.throws(
      () => assertZeroSecretSandboxInputs({ env: { CUSTOM_VAR: 'top-secret-123' }, redactText: redact }),
      /contains? a leased secret value/
    );
    assert.throws(
      () =>
        assertZeroSecretSandboxInputs({
          args: ['--flag', 'top-secret-123'],
          redactText: redact,
          checkArgsAndFiles: true,
        }),
      /contains? a leased secret value/
    );
    assert.throws(
      () =>
        assertZeroSecretSandboxInputs({
          files: { 'config.txt': 'key=top-secret-123' },
          redactText: redact,
          checkArgsAndFiles: true,
        }),
      /contains? a leased secret value/
    );
  });

  it('contract review #17: catches common secret names in any spelling, and leaves ordinary ones alone', () => {
    for (const name of [
      'PGPASSWORD',
      'MYSQL_PWD',
      'SECRETS',
      'PASSWORDS',
      'API_KEYS',
      'OPENAI_APIKEY',
      'PROD_DATABASE_URL',
      'REDIS_URL',
      'accessToken',
      'X-API-KEY',
      'stripe.secretKey',
      'SENTRY_DSN',
      'DB_CONNECTION_STRING',
      'JWT_SIGNING_KEY',
      'AWS_ACCESS_KEY_ID',
    ]) {
      assert.equal(isForbiddenSecretEnvName(name), true, name);
    }
    for (const name of ['PWD', 'OLDPWD', 'PATH', 'HOME', 'MAX_TOKENS', 'TOKENIZERS_PARALLELISM', 'NODE_ENV', 'APP_URL', 'KEYBOARD_LAYOUT']) {
      assert.equal(isForbiddenSecretEnvName(name), false, name);
    }
  });

  it('contract review #17: checks the command, arguments and staged files by default', () => {
    const redact = (s: string) => s.replaceAll('top-secret-123', '[REDACTED]');
    assert.throws(
      () => assertZeroSecretSandboxInputs({ args: ['-c', 'printf %s top-secret-123 | base64'], redactText: redact }),
      /leased secret value/
    );
    assert.throws(() => assertZeroSecretSandboxInputs({ command: './top-secret-123', redactText: redact }), /leased secret value/);
    assert.throws(
      () => assertZeroSecretSandboxInputs({ files: { 'top-secret-123.txt': 'x' }, redactText: redact }),
      /leased secret value/
    );
    const redactPlain = (s: string) => s.replaceAll('zq7741ab', '[REDACTED]');
    assert.throws(() => assertZeroSecretSandboxInputs({ env: { V_zq7741ab: 'x' }, redactText: redactPlain }), /leased secret value/);
    // Opting out still checks env.
    assert.doesNotThrow(() =>
      assertZeroSecretSandboxInputs({ args: ['top-secret-123'], redactText: redact, checkArgsAndFiles: false })
    );
    assert.doesNotThrow(() => assertZeroSecretSandboxInputs({ command: 'node', args: ['-e', '1'], redactText: redact }));
  });

  it('refuses sandbox.exec calls that attempt to inject secret env names or leased secrets', async () => {
    const secretsStub: SecretsPort = {
      async registerRef() {},
      async leaseForTarget() {
        throw new Error('unused');
      },
      redactText(_ctx, text) {
        return text.replaceAll('leased-secret-val', '[REDACTED]');
      },
      redactValue(_ctx, val) {
        return val;
      },
      containsSecret(_ctx, text) {
        return text.includes('leased-secret-val');
      },
    };

    const h = await bootKitInIsolation(sandboxKit, {
      level: 'draft',
      engineDefinitions: new Map<string, EngineDefinition>([
        ['store', memoryStoreEngine],
        ['bus', inprocBusEngine],
        ['blobs', memoryBlobsEngine],
        ['runner', processRunnerEngine],
      ]),
      extraKits: [toolGatewayKit],
      stubPorts: { [SECRETS_PORT]: secretsStub },
      kitConfig: { allowedCommands: [process.execPath] },
    });
    try {
      const ctx = h.kernel.createContext({ tenantId: 't1' });
      const tools = h.kernel.requirePort<ToolsPort>(TOOLS_PORT);

      const envBlocked = await tools.invoke(ctx, {
        toolName: 'sandbox.exec',
        args: {
          command: process.execPath,
          args: ['-e', 'process.exit(0)'],
          env: { API_TOKEN: 'xyz' },
        },
      });
      assert.equal(envBlocked.status, 'error');
      assert.match(envBlocked.reason ?? '', /zero-secret sandbox boundary/);

      const secretInEnv = await tools.invoke(ctx, {
        toolName: 'sandbox.exec',
        args: {
          command: process.execPath,
          args: ['-e', 'process.exit(0)'],
          env: { APP_FLAG: 'leased-secret-val' },
        },
      });
      assert.equal(secretInEnv.status, 'error');
      assert.match(secretInEnv.reason ?? '', /leased secret value/);
    } finally {
      await h.stop();
    }
  });
});
