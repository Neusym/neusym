/**
 * High-confidence secret format detectors that apply identically across every tenant (zero
 * cross-tenant oracle leakage) so unleased raw credentials (PEM private keys, cloud IAM keys,
 * long structured API tokens) are still scrubbed from context/logs and blocked on output.release.
 */
export const BUILT_IN_SECRET_PATTERNS: readonly RegExp[] = [
  /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----[\s\S]*?-----END (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/g,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  /\bsk-(?:proj|ant|live|test)-[A-Za-z0-9_-]{24,}\b/g,
  /\bAIza[0-9A-Za-z_-]{35}\b/g,
  /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g,
  /\b(?:gh[pousr]|npm)_[A-Za-z0-9]{36}\b/g,
];

export function compileSecretPatterns(
  redactBuiltInPatterns: boolean,
  customRawPatterns: readonly string[] | undefined
): readonly RegExp[] {
  const customPatterns: RegExp[] = [];
  if (Array.isArray(customRawPatterns)) {
    for (const raw of customRawPatterns) {
      try {
        customPatterns.push(new RegExp(raw, 'g'));
      } catch (err) {
        throw Object.assign(
          new Error(`Invalid secrets redactPatterns regex ${JSON.stringify(raw)}: ${(err as Error).message}`),
          { code: 'INVALID_SECRET_PATTERN' }
        );
      }
    }
  }
  return [...(redactBuiltInPatterns ? BUILT_IN_SECRET_PATTERNS : []), ...customPatterns];
}

export function redactPatternMatches(patterns: readonly RegExp[], text: string): string {
  if (patterns.length === 0 || text.length === 0) return text;
  let out = text;
  for (const pattern of patterns) {
    pattern.lastIndex = 0;
    out = out.replace(pattern, '[REDACTED]');
  }
  return out;
}

export function hasPatternMatch(patterns: readonly RegExp[], text: string): boolean {
  if (patterns.length === 0 || text.length === 0) return false;
  for (const pattern of patterns) {
    pattern.lastIndex = 0;
    if (pattern.test(text)) return true;
  }
  return false;
}
