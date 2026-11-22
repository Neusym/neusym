import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { SECRETS_PORT, type SecretsPort } from '@nsym/contract-secrets';
import { TOOLS_PORT, type ToolsPort } from '@nsym/contract-tools';
import memoryBlobsEngine from '@nsym/engine-blobs-memory';
import inprocBusEngine from '@nsym/engine-bus-inproc';
import processRunnerEngine from '@nsym/engine-runner-process';
import memoryStoreEngine from '@nsym/engine-store-memory';
import toolGatewayKit from '@nsym/kit-tool-gateway';
import type { EngineDefinition } from '@nsym/sdk';
import { bootKitInIsolation } from '@nsym/testkit';
import sandboxKit, {
  assertZeroSecretSandboxInputs,
  isForbiddenSecretEnvName,
} from '../src/index.js';

describe('@nsym/kit-sandbox zero-secret environment hygiene module', () => {
  it('identifies credential env var names and blocks leased secret values from entering sandbox inputs', () => {
    assert.equal(isForbiddenSecretEnvName('OPENAI_API_KEY'), true);
    assert.equal(isForbiddenSecretEnvName('NSYM_OPERATOR_TOKEN'), true);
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
