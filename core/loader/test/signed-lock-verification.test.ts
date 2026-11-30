import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  CODE_LOCK_SIGNATURE_INVALID,
  CODE_PACKAGE_UNTRUSTED,
  generateEd25519SigningKeyPair,
  parseTrustedPublicKeys,
  readPackageDigestLock,
  signPackageDigestLock,
  verifyPackageDigestLockSignature,
  type PackageDigestLock,
} from '../src/index.js';

describe('WP 3.3: Ed25519 Cryptographic Lockfile Signing & Boot Verification', () => {
  it('signs lockfiles with Ed25519, verifies trusted signers, and rejects unsigned, tampered, or untrusted-key locks before boot', () => {
    const kpTrusted = generateEd25519SigningKeyPair('prod-release-2026');
    const kpUntrusted = generateEd25519SigningKeyPair('rogue-key');

    const baseLock: PackageDigestLock = {
      packages: {
        '@neusym/kit-tasks@0.1.0': 'sha256:' + 'a'.repeat(64),
        '@neusym/engine-store-memory@0.1.0': 'sha256:' + 'b'.repeat(64),
      },
      domainFiles: {
        'workspace.json': 'sha256:' + 'c'.repeat(64),
      },
    };

    const trustedMap = parseTrustedPublicKeys(
      JSON.stringify({ [kpTrusted.keyId]: kpTrusted.publicKeyPem })
    );
    assert.ok(trustedMap);

    // 1. Missing lock when trustedPublicKeys configured -> PACKAGE_UNTRUSTED
    assert.throws(
      () => verifyPackageDigestLockSignature(undefined, trustedMap),
      (err: unknown) => (err as { code?: unknown }).code === CODE_PACKAGE_UNTRUSTED
    );

    // 2. Unsigned lock when trustedPublicKeys configured -> SIGNATURE_INVALID
    assert.throws(
      () => verifyPackageDigestLockSignature(baseLock, trustedMap),
      (err: unknown) => (err as { code?: unknown }).code === CODE_LOCK_SIGNATURE_INVALID
    );

    // 3. Valid Ed25519 signature by trusted key passes cleanly & round-trips on disk
    const signed = signPackageDigestLock(baseLock, {
      privateKeyPem: kpTrusted.privateKeyPem,
      keyId: kpTrusted.keyId,
    });
    assert.equal(signed.signature?.alg, 'ed25519');
    assert.equal(signed.signature?.keyId, 'prod-release-2026');
    verifyPackageDigestLockSignature(signed, trustedMap);

    const tmpDir = mkdtempSync(join(tmpdir(), 'neusym-signed-lock-'));
    try {
      const lockFile = join(tmpDir, 'neusym.lock.json');
      writeFileSync(lockFile, JSON.stringify(signed, null, 2), 'utf8');
      const reloaded = readPackageDigestLock(lockFile);
      verifyPackageDigestLockSignature(reloaded, trustedMap);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }

    // 4. Tampering a single byte of a package digest invalidates the Ed25519 signature -> SIGNATURE_INVALID!
    const tampered: PackageDigestLock = {
      ...signed,
      packages: {
        ...signed.packages,
        '@neusym/kit-tasks@0.1.0': 'sha256:' + 'f'.repeat(64),
      },
    };
    assert.throws(
      () => verifyPackageDigestLockSignature(tampered, trustedMap),
      (err: unknown) => (err as { code?: unknown }).code === CODE_LOCK_SIGNATURE_INVALID
    );

    // 5. Valid signature from an untrusted keyId -> PACKAGE_UNTRUSTED!
    const rogueSigned = signPackageDigestLock(baseLock, {
      privateKeyPem: kpUntrusted.privateKeyPem,
      keyId: kpUntrusted.keyId,
    });
    assert.throws(
      () => verifyPackageDigestLockSignature(rogueSigned, trustedMap),
      (err: unknown) => (err as { code?: unknown }).code === CODE_PACKAGE_UNTRUSTED
    );
  });
});
