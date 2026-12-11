/**
 * JSON with object keys sorted by code point at every level, so equal values always serialize to
 * the same text on every machine. `undefined` object members are left out, as `JSON.stringify` does.
 */
export function stableJson(value: unknown): string {
  if (value === undefined || typeof value === 'function') return 'null';
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map((v) => stableJson(v)).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined && typeof v !== 'function')
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(',')}}`;
}

/**
 * Short, stable hash (53-bit, 14 hex digits) of a value's `stableJson`. Use it to name and group
 * configurations (for example a run manifest); it is not a cryptographic hash.
 */
export function stableHash(value: unknown): string {
  const text = stableJson(value);
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507);
  h1 ^= Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507);
  h2 ^= Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  const n = 4294967296 * (2097151 & h2) + (h1 >>> 0);
  return n.toString(16).padStart(14, '0');
}

/**
 * A number in [0, 1) fixed by `value`: all 53 bits of its `stableHash`, for deterministic jitter and
 * bucketing (a replay gets the same number). Do not slice the hex of `stableHash` for this: its first
 * digit only carries one bit, so `parseInt(stableHash(v).slice(0, 8), 16) / 2 ** 32` stays below 0.125.
 */
export function stableFraction(value: unknown): number {
  return parseInt(stableHash(value), 16) / 2 ** 53;
}

/**
 * Every string a JSON-like value carries: nested strings, object keys, and numbers, booleans and
 * bigints as text. Searching these, rather than a JSON rendering of the value, keeps a needle findable
 * when it contains characters JSON would escape (quotes, backslashes), so a content check cannot be
 * slipped by escaping.
 */
export function collectStrings(value: unknown, out: string[] = [], seen = new WeakSet<object>()): string[] {
  if (typeof value === 'string') {
    out.push(value);
  } else if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    out.push(String(value));
  } else if (Array.isArray(value)) {
    if (seen.has(value)) return out;
    seen.add(value);
    for (const item of value) collectStrings(item, out, seen);
  } else if (value !== null && typeof value === 'object') {
    if (seen.has(value)) return out;
    seen.add(value);
    for (const [key, nested] of Object.entries(value)) {
      out.push(key);
      collectStrings(nested, out, seen);
    }
  }
  return out;
}

/**
 * Orders two strings by their UTF-16 code units, the same on every host (review #7: `localeCompare`
 * depends on the host's locale, so stage order and sorted ids could differ between machines).
 */
export function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** What a redacted secret is replaced with. */
export const REDACTED = '[REDACTED]';

/**
 * Replaces every occurrence of each of `secrets` in `text` with `REDACTED`. Occurrences are found in
 * the original text and overlapping ones are merged into one replaced span, so a secret that
 * contains, or overlaps, another is never left partly visible (review #65: replacing "ABCDEF" first
 * used to leave "GHI" of an overlapping "DEFGHI"). Separate occurrences, adjacent or not, are each
 * replaced.
 */
export function redactSecrets(text: string, secrets: Iterable<string>): string {
  const spans: [number, number][] = [];
  for (const secret of new Set(secrets)) {
    if (secret.length === 0) continue;
    for (let i = text.indexOf(secret); i !== -1; i = text.indexOf(secret, i + 1)) {
      spans.push([i, i + secret.length]);
    }
  }
  if (spans.length === 0) return text;
  spans.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  let out = '';
  let cursor = 0;
  let k = 0;
  while (k < spans.length) {
    const [start] = spans[k]!;
    let end = spans[k]![1];
    k++;
    while (k < spans.length && spans[k]![0] < end) {
      end = Math.max(end, spans[k]![1]);
      k++;
    }
    out += text.slice(cursor, start) + REDACTED;
    cursor = end;
  }
  return out + text.slice(cursor);
}

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

/**
 * Pure, zero-dependency FIPS 180-4 SHA-256 digest of a UTF-8 string, returned as 64 lowercase hex
 * digits. Keeps `@neusym/sdk` and deterministic kits free of `node:crypto` while producing genuine
 * cryptographic hash chains (such as the audit ledger).
 */
export function sha256Hex(text: string): string {
  return toHex(sha256Bytes(new TextEncoder().encode(text)));
}

function toHex(bytes: Uint8Array): string {
  let out = '';
  for (const b of bytes) out += b.toString(16).padStart(2, '0');
  return out;
}

/**
 * HMAC-SHA256 (RFC 2104) of a UTF-8 message under a UTF-8 key, as 64 lowercase hex digits. Pure,
 * like `sha256Hex`: a keyed digest for kits that may not use `node:crypto` (review #95: the audit
 * ledger's chain, which someone with write access to the store could otherwise recompute).
 */
export function hmacSha256Hex(key: string, message: string): string {
  const encoder = new TextEncoder();
  const rawKey = encoder.encode(key);
  const keyBytes = rawKey.length > 64 ? sha256Bytes(rawKey) : rawKey;
  const block = new Uint8Array(64);
  block.set(keyBytes);
  const inner = new Uint8Array(64);
  const outer = new Uint8Array(64);
  for (let i = 0; i < 64; i++) {
    inner[i] = block[i]! ^ 0x36;
    outer[i] = block[i]! ^ 0x5c;
  }
  const msg = encoder.encode(message);
  const innerInput = new Uint8Array(64 + msg.length);
  innerInput.set(inner);
  innerInput.set(msg, 64);
  const innerDigest = sha256Bytes(innerInput);
  const outerInput = new Uint8Array(64 + innerDigest.length);
  outerInput.set(outer);
  outerInput.set(innerDigest, 64);
  return toHex(sha256Bytes(outerInput));
}

/** FIPS 180-4 SHA-256 of raw bytes. */
function sha256Bytes(bytes: Uint8Array): Uint8Array {
  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);
  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(offset + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const s0 = ((w[i - 15]! >>> 7) | (w[i - 15]! << 25)) ^ ((w[i - 15]! >>> 18) | (w[i - 15]! << 14)) ^ (w[i - 15]! >>> 3);
      const s1 = ((w[i - 2]! >>> 17) | (w[i - 2]! << 15)) ^ ((w[i - 2]! >>> 19) | (w[i - 2]! << 13)) ^ (w[i - 2]! >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }

    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  const out = new Uint8Array(32);
  const outView = new DataView(out.buffer);
  [h0, h1, h2, h3, h4, h5, h6, h7].forEach((v, i) => outView.setUint32(i * 4, v, false));
  return out;
}

function decodeBase64Bytes(b64: string): Uint8Array | undefined {
  try {
    const cleaned = b64.replace(/\s+/g, '');
    if (cleaned.length === 0 || cleaned.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(cleaned)) {
      return undefined;
    }
    return Uint8Array.from(Buffer.from(cleaned, 'base64'));
  } catch {
    return undefined;
  }
}

/**
 * Deterministic Ed25519 signature verification via standard WebCrypto (`globalThis.crypto.subtle`),
 * keeping `@neusym/sdk` and deterministic kits free of `node:crypto` imports.
 * Accepts either a PEM SPKI public key (`-----BEGIN PUBLIC KEY-----...`) or raw base64 SPKI DER.
 */
export async function verifyEd25519Signature(
  publicKeyPemOrSpkiBase64: string,
  messageUtf8: string,
  sigBase64: string
): Promise<boolean> {
  try {
    const trimmed = publicKeyPemOrSpkiBase64.trim();
    const b64Body = trimmed.startsWith('-----BEGIN ')
      ? trimmed
          .replace(/-----BEGIN [^-]+-----/g, '')
          .replace(/-----END [^-]+-----/g, '')
          .replace(/\s+/g, '')
      : trimmed;
    const spkiBytes = decodeBase64Bytes(b64Body);
    const sigBytes = decodeBase64Bytes(sigBase64);
    if (!spkiBytes || !sigBytes || sigBytes.byteLength !== 64) return false;
    const key = await globalThis.crypto.subtle.importKey(
      'spki',
      Uint8Array.from(spkiBytes).buffer,
      { name: 'Ed25519' },
      false,
      ['verify']
    );
    const data = new TextEncoder().encode(messageUtf8);
    return await globalThis.crypto.subtle.verify(
      { name: 'Ed25519' },
      key,
      Uint8Array.from(sigBytes).buffer,
      Uint8Array.from(data).buffer
    );
  } catch {
    return false;
  }
}

/**
 * Failure text with its incidental detail replaced, for fingerprinting a failure before hashing it:
 * two runs of the same failure that differ only in timestamps (`2026-12-02T10:00:01Z`, `10:00:01`),
 * durations (`34ms`, `1.5s`), temporary paths (`/tmp/...`, `/var/folders/...`), UUIDs or hex ids of
 * 8+ characters (with at least one digit and one letter) normalize to the same text. Whitespace runs
 * collapse to one space.
 */
export function normalizeFailureText(text: string): string {
  return text
    .replace(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:[.,]\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?/g, '<time>')
    .replace(/\b\d{1,2}:\d{2}:\d{2}(?:[.,]\d+)?\b/g, '<time>')
    .replace(/\b\d+(?:\.\d+)?\s?(?:ns|us|µs|ms|s|sec|secs|seconds?|min|mins|minutes?)\b/g, '<duration>')
    .replace(/(?:\/private)?\/(?:tmp|var\/folders|var\/tmp)\/[^\s'"`),;]+/g, '<tmp>')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<uuid>')
    .replace(/\b(?=[0-9a-f]*[0-9])(?=[0-9a-f]*[a-f])[0-9a-f]{8,}\b/gi, '<hex>')
    .replace(/\s+/g, ' ')
    .trim();
}
