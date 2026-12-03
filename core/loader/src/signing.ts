import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign as cryptoSign,
  verify as cryptoVerify,
} from 'node:crypto';
import { sha256Hex, stableJson } from '@neusym/sdk';
import type { PackageDigestLock } from './lockfile.js';

export const CODE_LOCK_SIGNATURE_INVALID = 'SIGNATURE_INVALID' as const;
export const CODE_PACKAGE_UNTRUSTED = 'PACKAGE_UNTRUSTED' as const;

export interface PackageDigestLockSignature {
  readonly alg: 'ed25519';
  readonly keyId: string;
  readonly sigBase64: string;
}

export interface GeneratedSigningKeyPair {
  readonly keyId: string;
  readonly privateKeyPem: string;
  readonly publicKeyPem: string;
}

export function canonicalPackageDigestLockPayload(lock: {
  readonly packages: Readonly<Record<string, string>>;
  readonly domainFiles?: Readonly<Record<string, string>>;
}): string {
  return stableJson({
    packages: lock.packages,
    ...(lock.domainFiles !== undefined ? { domainFiles: lock.domainFiles } : {}),
  });
}

export function deriveEd25519KeyId(pemKey: string): string {
  const pub = pemKey.includes('PRIVATE KEY') ? createPublicKey(createPrivateKey(pemKey)) : createPublicKey(pemKey);
  const spkiDer = pub.export({ type: 'spki', format: 'der' });
  return `key_${sha256Hex(spkiDer.toString('base64')).slice(0, 12)}`;
}

export function generateEd25519SigningKeyPair(keyId?: string): GeneratedSigningKeyPair {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  return {
    keyId: keyId?.trim() || deriveEd25519KeyId(publicKeyPem),
    privateKeyPem,
    publicKeyPem,
  };
}

export function signPackageDigestLock(
  lock: PackageDigestLock,
  options: { readonly privateKeyPem: string; readonly keyId?: string }
): PackageDigestLock {
  const privKey = createPrivateKey(options.privateKeyPem);
  const keyId = options.keyId?.trim() || deriveEd25519KeyId(options.privateKeyPem);
  const payload = canonicalPackageDigestLockPayload(lock);
  const sig = cryptoSign(null, Buffer.from(payload, 'utf8'), privKey);
  return {
    packages: lock.packages,
    ...(lock.domainFiles !== undefined ? { domainFiles: lock.domainFiles } : {}),
    signature: {
      alg: 'ed25519',
      keyId,
      sigBase64: sig.toString('base64'),
    },
  };
}

function normalizePublicKeyPem(pemOrBase64Spki: string): string {
  const trimmed = pemOrBase64Spki.trim();
  if (trimmed.startsWith('-----BEGIN ')) return trimmed;
  return `-----BEGIN PUBLIC KEY-----\n${trimmed}\n-----END PUBLIC KEY-----`;
}

/**
 * Parses `NEUSYM_TRUSTED_PUBKEYS` or an explicit `trustedPublicKeys` map.
 * Accepts either a JSON object `{"key_1":"-----BEGIN PUBLIC KEY-----..."}` or semicolon-delimited
 * `<keyId>=<base64SpkiOrPem>` pairs.
 */
export function parseTrustedPublicKeys(
  raw: string | Readonly<Record<string, string>> | undefined
): Readonly<Record<string, string>> | undefined {
  if (!raw) return undefined;
  if (typeof raw !== 'string') {
    const entries = Object.entries(raw).filter(([, v]) => typeof v === 'string' && v.trim().length > 0);
    return entries.length > 0 ? Object.fromEntries(entries) : undefined;
  }
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith('{')) {
    const parsed = JSON.parse(trimmed) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('NEUSYM_TRUSTED_PUBKEYS JSON must be an object mapping keyId -> public key.');
    }
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === 'string' && v.trim().length > 0) out[k.trim()] = v.trim();
    }
    return Object.keys(out).length > 0 ? out : undefined;
  }
  const out: Record<string, string> = {};
  for (const part of trimmed.split(';')) {
    const piece = part.trim();
    if (!piece) continue;
    const eq = piece.indexOf('=');
    if (eq <= 0) {
      throw new Error(`Invalid NEUSYM_TRUSTED_PUBKEYS entry "${piece}" (expected <keyId>=<publicKey>).`);
    }
    const keyId = piece.slice(0, eq).trim();
    const pub = piece.slice(eq + 1).trim();
    if (keyId && pub) out[keyId] = pub;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Boot-time cryptographic lockfile verification. When `trustedPublicKeys` is non-empty:
 * - Missing `lock` throws `PACKAGE_UNTRUSTED`
 * - Missing or malformed `lock.signature` throws `SIGNATURE_INVALID`
 * - Unknown `lock.signature.keyId` throws `PACKAGE_UNTRUSTED`
 * - Invalid Ed25519 signature over canonical lock payload throws `SIGNATURE_INVALID`
 */
export function verifyPackageDigestLockSignature(
  lock: PackageDigestLock | undefined,
  trustedPublicKeys: Readonly<Record<string, string>> | undefined
): void {
  if (!trustedPublicKeys || Object.keys(trustedPublicKeys).length === 0) return;
  if (!lock) {
    throw Object.assign(
      new Error('Trusted public keys are configured, so a signed package digest lock is required before boot.'),
      { code: CODE_PACKAGE_UNTRUSTED }
    );
  }
  const sig = lock.signature;
  if (!sig || sig.alg !== 'ed25519' || typeof sig.keyId !== 'string' || typeof sig.sigBase64 !== 'string') {
    throw Object.assign(
      new Error('Package digest lock is missing a valid ed25519 signature.'),
      { code: CODE_LOCK_SIGNATURE_INVALID }
    );
  }
  if (!Object.hasOwn(trustedPublicKeys, sig.keyId)) {
    throw Object.assign(
      new Error(`Package digest lock signer "${sig.keyId}" is not in trustedPublicKeys.`),
      { code: CODE_PACKAGE_UNTRUSTED, keyId: sig.keyId }
    );
  }
  let valid = false;
  try {
    const pubKey = createPublicKey(normalizePublicKeyPem(trustedPublicKeys[sig.keyId]!));
    const payload = canonicalPackageDigestLockPayload(lock);
    const sigBuf = Buffer.from(sig.sigBase64, 'base64');
    valid = sigBuf.byteLength === 64 && cryptoVerify(null, Buffer.from(payload, 'utf8'), pubKey, sigBuf);
  } catch {
    valid = false;
  }
  if (!valid) {
    throw Object.assign(
      new Error(`Ed25519 signature verification failed for package digest lock (keyId "${sig.keyId}").`),
      { code: CODE_LOCK_SIGNATURE_INVALID, keyId: sig.keyId }
    );
  }
}
