import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { startSecretRefresh, type DriverSecretSet, type HeldSecretLease } from '../src/secret-refresh.js';

const clock = { nowMs: () => Date.now(), nowIso: () => new Date().toISOString() };

async function until(condition: () => boolean, label: string, limitMs = 5_000): Promise<void> {
  for (let waited = 0; !condition(); waited += 20) {
    if (waited > limitMs) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** A vault of KV-like keys: each lease is new, renewals are refused, values follow `versions`. */
function rotatingVault(versions: Record<string, number>) {
  let seq = 0;
  const revoked: string[] = [];
  const failNext = new Set<string>();
  const vault = {
    revoked,
    failNext,
    lease: async (key: string, ttlSeconds: number): Promise<HeldSecretLease> => {
      if (failNext.delete(key)) throw Object.assign(new Error(`vault unavailable for ${key}`), { code: 'VAULT_UNAVAILABLE' });
      return { leaseId: `lease-${key}-${++seq}`, value: `${key}-v${versions[key]}`, expiresAtMs: clock.nowMs() + ttlSeconds * 1000 };
    },
    renew: async (): Promise<HeldSecretLease> => {
      throw Object.assign(new Error('not renewable'), { code: 'VAULT_LEASE_NOT_RENEWABLE' });
    },
    revoke: async (leaseId: string) => void revoked.push(leaseId),
  };
  return vault;
}

function s3LikeSet(vault: ReturnType<typeof rotatingVault>, instance: unknown): Promise<DriverSecretSet> {
  return (async () => {
    const access = await vault.lease('ACCESS', 0.2);
    const secret = await vault.lease('SECRET', 0.2);
    return {
      portName: 'blobs',
      driverId: 'fake-s3',
      instance,
      secrets: { accessKey: access.value, secretKey: secret.value },
      leased: [
        { secretName: 'accessKey', vaultKey: 'ACCESS', lease: access },
        { secretName: 'secretKey', vaultKey: 'SECRET', lease: secret },
      ],
    };
  })();
}

describe('startSecretRefresh', () => {
  it('hands a driver its rotated secrets together, never one new and one old after a vault failure part way', async () => {
    const versions: Record<string, number> = { ACCESS: 1, SECRET: 1 };
    const vault = rotatingVault(versions);
    const updates: Record<string, string>[] = [];
    const set = await s3LikeSet(vault, { updateSecrets: (secrets: Record<string, string>) => void updates.push({ ...secrets }) });
    const errors: string[] = [];
    // Both keys rotate; the vault fails the second one once, after the first was already read again.
    versions.ACCESS = 2;
    versions.SECRET = 2;
    vault.failNext.add('SECRET');
    const refresher = startSecretRefresh(vault, [set], { clock, ttlSeconds: 0.2, onError: (err: Error) => void errors.push(err.message) });
    try {
      await until(() => updates.length >= 1, 'the rotated pair handed over');
      assert.match(errors[0] ?? '', /vault unavailable for SECRET/);
      assert.deepEqual(updates[0], { accessKey: 'ACCESS-v2', secretKey: 'SECRET-v2' }, 'both new values in one update');
      assert.ok(
        updates.every((u) => u.accessKey?.endsWith('-v2') === u.secretKey?.endsWith('-v2')),
        'no update mixes an old value with a new one'
      );
      assert.deepEqual(set.secrets, { accessKey: 'ACCESS-v2', secretKey: 'SECRET-v2' });
      // The access key read in the failed round was revoked, not left to expire or handed over later.
      assert.ok(vault.revoked.includes('lease-ACCESS-3'), `the lease fetched for nothing is revoked (${vault.revoked.join(', ')})`);
      // The leases the driver gave up are revoked once it took the new ones.
      assert.ok(vault.revoked.includes('lease-ACCESS-1') && vault.revoked.includes('lease-SECRET-2'));
    } finally {
      await refresher.stop();
    }
  });

  it('tries again when updateSecrets throws, and keeps the old leases and values until the driver takes the new ones', async () => {
    const versions: Record<string, number> = { ACCESS: 1, SECRET: 1 };
    const vault = rotatingVault(versions);
    const updates: Record<string, string>[] = [];
    let refuse = 1;
    const set = await s3LikeSet(vault, {
      updateSecrets: (secrets: Record<string, string>) => {
        if (refuse-- > 0) throw new Error('driver busy');
        updates.push({ ...secrets });
      },
    });
    const errors: string[] = [];
    versions.ACCESS = 2;
    const refresher = startSecretRefresh(vault, [set], { clock, ttlSeconds: 0.2, onError: (err: Error) => void errors.push(err.message) });
    try {
      await until(() => errors.length >= 1, 'the refused update reported');
      assert.equal(errors[0], 'driver busy');
      assert.deepEqual(set.secrets, { accessKey: 'ACCESS-v1', secretKey: 'SECRET-v1' }, 'the set keeps what the driver holds');
      assert.equal(set.leased[0]!.lease.leaseId, 'lease-ACCESS-1', 'the old lease stays the one held');
      assert.ok(!vault.revoked.includes('lease-ACCESS-1'), 'the lease the driver still uses is not revoked');
      await until(() => updates.length >= 1, 'the update tried again');
      assert.deepEqual(updates[0], { accessKey: 'ACCESS-v2', secretKey: 'SECRET-v1' });
      assert.deepEqual(set.secrets, { accessKey: 'ACCESS-v2', secretKey: 'SECRET-v1' });
      assert.ok(vault.revoked.includes('lease-ACCESS-1'), 'replaced once the driver took the new value');
      assert.ok(vault.revoked.includes('lease-ACCESS-3'), 'the lease of the refused round is revoked');
    } finally {
      await refresher.stop();
    }
  });
});
