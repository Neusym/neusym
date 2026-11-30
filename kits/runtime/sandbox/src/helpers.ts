import { assertSafeRelativePath } from '@neusym/contract-runner';
import type { VerifyInvocation } from './types.js';

export function decodeBase64Utf8(b64: string): string | undefined {
  try {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      const code = bin.charCodeAt(i);
      if (code === 0) return undefined;
      bytes[i] = code;
    }
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

export function moduleBasenameStem(relPath: string): string {
  const slash = relPath.lastIndexOf('/');
  const base = slash >= 0 ? relPath.slice(slash + 1) : relPath;
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(0, dot) : base;
}

export function consumerReferencesSymbol(content: string, symbolName: string, modulePath: string): boolean {
  const escaped = symbolName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const identRe = new RegExp(`\\b${escaped}\\b`);
  if (identRe.test(content)) return true;
  const stem = moduleBasenameStem(modulePath);
  if (stem.length > 0 && (content.includes(`/${stem}.`) || content.includes(`/${stem}'`) || content.includes(`/${stem}"`))) {
    return true;
  }
  return false;
}

export function parseVerifyInvocation(raw: unknown): VerifyInvocation {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('sandbox allowedVerifyCommands entries must be { command, args?, cwd? } objects.');
  }
  const obj = raw as { command?: unknown; args?: unknown; cwd?: unknown };
  if (typeof obj.command !== 'string' || obj.command.trim().length === 0) {
    throw new Error('sandbox allowedVerifyCommands entry needs a non-empty command.');
  }
  if (obj.args !== undefined && (!Array.isArray(obj.args) || obj.args.some((a) => typeof a !== 'string'))) {
    throw new Error(`sandbox allowedVerifyCommands entry "${obj.command}" args must be an array of strings.`);
  }
  if (obj.cwd !== undefined) {
    if (typeof obj.cwd !== 'string') throw new Error('sandbox allowedVerifyCommands entry cwd must be a string.');
    assertSafeRelativePath(obj.cwd);
  }
  return {
    command: obj.command.trim(),
    args: (obj.args as readonly string[] | undefined) ?? [],
    ...(obj.cwd !== undefined ? { cwd: obj.cwd as string } : {}),
  };
}

export function sameInvocation(a: VerifyInvocation, b: VerifyInvocation): boolean {
  return (
    a.command === b.command &&
    a.cwd === b.cwd &&
    a.args.length === b.args.length &&
    a.args.every((arg, i) => arg === b.args[i])
  );
}

export function truncateUtf8(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const bytes = new TextEncoder().encode(text);
  if (bytes.byteLength <= maxBytes) return { text, truncated: false };
  const sliced = new TextDecoder().decode(bytes.subarray(0, maxBytes));
  return { text: sliced, truncated: true };
}

/** Keeps head and tail of bounded diagnostic output so both early errors and final summaries survive truncation. */
export function boundVerifyLogUtf8(text: string, maxBytes: number): string {
  const bytes = new TextEncoder().encode(text);
  if (bytes.byteLength <= maxBytes) return text;
  const marker = '\n... [truncated] ...\n';
  const markerBytes = new TextEncoder().encode(marker).byteLength;
  if (maxBytes <= markerBytes + 16) {
    return new TextDecoder('utf-8', { fatal: false }).decode(bytes.subarray(bytes.byteLength - maxBytes));
  }
  const keep = maxBytes - markerBytes;
  const headBytes = Math.floor(keep * 0.25);
  const tailBytes = keep - headBytes;
  const dec = new TextDecoder('utf-8', { fatal: false });
  return `${dec.decode(bytes.subarray(0, headBytes))}${marker}${dec.decode(bytes.subarray(bytes.byteLength - tailBytes))}`;
}
