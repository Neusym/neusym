import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { isExcludedSecretFileName } from '../src/index.js';

describe('@neusym/contract-runner isExcludedSecretFileName (review #16)', () => {
  it('skips the credential files of common CLIs and cloud tools', () => {
    for (const path of [
      '.env',
      'config/.env.production',
      'certs/server.pem',
      '.ssh/id_ecdsa',
      'keys/id_dsa',
      'home/.npmrc',
      '.netrc',
      '.git-credentials',
      '.pgpass',
      '.aws/credentials',
      'home/user/.aws/credentials',
      '.docker/config.json',
      '.kube/config',
      'deploy/my-project-service-account.json',
      'credentials.json',
      'signing/release.jks',
    ]) {
      assert.equal(isExcludedSecretFileName(path), true, path);
    }
  });

  it('keeps ordinary project files', () => {
    for (const path of [
      '.env.example',
      'src/config.ts',
      'package.json',
      'tsconfig.json',
      'docs/credentials.md',
      'app/config',
      'aws/notes.txt',
      'src/keyboard.ts',
    ]) {
      assert.equal(isExcludedSecretFileName(path), false, path);
    }
  });
});
