import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { openServerWorkspace } from '../src/index.js';

const repoRoot = resolve(import.meta.dirname, '../../../..');

describe('closing a server workspace', () => {
  it('ends the secret refresher and closes each driver once', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'neusym-ws-close-'));
    // `local`: a SQLite store (closing it twice throws) and the identity token leased from the vault.
    writeFileSync(
      join(dir, 'workspace.json'),
      JSON.stringify({
        level: 'empty',
        profile: 'local',
        kits: [],
      })
    );
    // Each lease of the token (vault-env has no renewal: every refresh leases it again) reads it once.
    let tokenReads = 0;
    const env: Record<string, string | undefined> = {};
    Object.defineProperty(env, 'LOCAL_API_TOKEN', {
      enumerable: true,
      get: () => {
        tokenReads++;
        return 'local-token';
      },
    });
    const refreshErrors: string[] = [];
    try {
      const ws = await openServerWorkspace(dir, {
        fallbackRoot: repoRoot,
        env,
        // Leases of 0.2 s, refreshed every 0.14 s.
        secretRefresh: { ttlSeconds: 0.2, onError: (err, port) => void refreshErrors.push(`${port}: ${err.message}`) },
      });
      const deadline = Date.now() + 5_000;
      const atBoot = tokenReads;
      while (tokenReads < atBoot + 2) {
        assert.ok(Date.now() < deadline, 'the refresher never leased the token again');
        await new Promise((r) => setTimeout(r, 20));
      }

      await ws.close();
      const atClose = tokenReads;
      await new Promise((r) => setTimeout(r, 500));
      assert.equal(tokenReads, atClose, 'the refresher still leases secrets for a closed workspace');
      assert.deepEqual(refreshErrors, []);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
