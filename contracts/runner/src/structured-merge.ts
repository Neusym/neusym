import { sha256Hex } from '@neusym/sdk';
import { mergeText3Way, type TextMergeConflict } from './index.js';
import {
  BUILTIN_POLYGLOT_DRIVERS,
  GO_LANGUAGE_DRIVER,
  PYTHON_LANGUAGE_DRIVER,
  RUST_LANGUAGE_DRIVER,
  SQL_LANGUAGE_DRIVER,
  YAML_LANGUAGE_DRIVER,
  findPolyglotDriver,
} from './polyglot-drivers.js';

export {
  BUILTIN_POLYGLOT_DRIVERS,
  GO_LANGUAGE_DRIVER,
  PYTHON_LANGUAGE_DRIVER,
  RUST_LANGUAGE_DRIVER,
  SQL_LANGUAGE_DRIVER,
  YAML_LANGUAGE_DRIVER,
  findPolyglotDriver,
};

export interface StructuredMergeConflict extends TextMergeConflict {
  /** Optional entity/symbol or JSON pointer (e.g. "export:processCheckout", "#/taxRatesByRegion/US-CA"). */
  readonly entityId?: string;
  readonly reason?: string;
}

export type StructuredMergeStrategy =
  | 'json-3way'
  | 'ecmascript-entity-3way'
  | 'python-entity-3way'
  | 'go-entity-3way'
  | 'rust-entity-3way'
  | 'yaml-3way'
  | 'sql-entity-3way'
  | 'external-ast-3way'
  | 'text-merge-3way';

export type StructuredMerge3WayResult =
  | {
      readonly ok: true;
      readonly merged: string;
      readonly strategyUsed: StructuredMergeStrategy;
    }
  | { readonly ok: false; readonly conflicts: readonly StructuredMergeConflict[] };

export interface StructuredLanguageDriver {
  readonly id: string;
  readonly strategyName: StructuredMergeStrategy;
  readonly extensions: readonly string[];
  extractExportedSymbols(relPath: string, content: string): readonly ExportedSymbolDescriptor[];
  merge3Way(base: string, ours: string, theirs: string): StructuredMerge3WayResult;
  checkSymbolWriteScope(
    relPath: string,
    beforeText: string,
    afterText: string,
    allowedSymbols: ReadonlySet<string>
  ): readonly string[];
}

export interface ExportedSymbolDescriptor {
  readonly name: string;
  readonly kind:
    | 'function'
    | 'class'
    | 'variable'
    | 'type'
    | 'interface'
    | 'enum'
    | 'struct'
    | 'trait'
    | 'table'
    | 'index'
    | 'yaml-key'
    | 'default'
    | 'json-key';
  /** Normalized parameter list or structural signature (e.g. "(subtotal, options) => {discountAmount,effectivePct}" or JSON value shape). */
  readonly signature: string;
  /** SHA-256 of normalized body/declaration for change detection. */
  readonly bodySha256: string;
  readonly startLine: number;
  readonly endLine: number;
}

export interface SymbolDiffEntry {
  readonly path: string;
  readonly name: string;
  readonly kind: ExportedSymbolDescriptor['kind'];
  readonly change: 'added' | 'removed' | 'signature_changed' | 'body_changed';
  readonly beforeSignature?: string;
  readonly afterSignature?: string;
}

const ECMASCRIPT_EXTENSIONS = new Set([
  '.js',
  '.mjs',
  '.cjs',
  '.ts',
  '.mts',
  '.cts',
  '.jsx',
  '.tsx',
]);

function getExtension(relPath: string): string {
  const slash = relPath.lastIndexOf('/');
  const base = slash >= 0 ? relPath.slice(slash + 1) : relPath;
  const dot = base.lastIndexOf('.');
  if (dot <= 0) return '';
  return base.slice(dot).toLowerCase();
}

// ---------------------------------------------------------------------------
// JSON 3-Way Structured Merge
// ---------------------------------------------------------------------------

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function isPrimitive(v: unknown): v is string | number | boolean | null {
  return v === null || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean';
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!deepEqual(a[i], b[i])) return false;
    }
    return true;
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const aKeys = Object.keys(a);
    const bKeys = Object.keys(b);
    if (aKeys.length !== bKeys.length) return false;
    for (const k of aKeys) {
      if (!Object.prototype.hasOwnProperty.call(b, k)) return false;
      if (!deepEqual(a[k], b[k])) return false;
    }
    return true;
  }
  return false;
}

function escapeJsonPointerSegment(seg: string): string {
  return seg.replace(/~/g, '~0').replace(/\//g, '~1');
}

function detectJsonIndent(text: string): string {
  const lines = text.split(/\r?\n/);
  for (const line of lines) {
    const m = /^([ \t]+)"/.exec(line);
    if (m && m[1]) return m[1];
  }
  return '  ';
}

function isOrderedSubsequence(base: readonly unknown[], arr: readonly unknown[]): boolean {
  let bi = 0;
  for (let i = 0; i < arr.length && bi < base.length; i++) {
    if (Object.is(arr[i], base[bi])) bi++;
  }
  return bi === base.length;
}

function extractAddedPrimitives(base: readonly unknown[], side: readonly unknown[]): unknown[] | undefined {
  if (!base.every(isPrimitive) || !side.every(isPrimitive)) return undefined;
  if (!isOrderedSubsequence(base, side)) return undefined;
  // Verify side only adds new unique items relative to base (preserving base order and not removing anything).
  const baseSet = new Set(base);
  const added: unknown[] = [];
  const seenAdded = new Set<unknown>();
  let bi = 0;
  for (let i = 0; i < side.length; i++) {
    const item = side[i]!;
    if (bi < base.length && Object.is(item, base[bi])) {
      bi++;
    } else {
      if (baseSet.has(item)) return undefined;
      if (!seenAdded.has(item)) {
        seenAdded.add(item);
        added.push(item);
      }
    }
  }
  if (bi !== base.length) return undefined;
  return added;
}

function mergeJsonValues(
  pointer: string,
  base: unknown,
  ours: unknown,
  theirs: unknown,
  conflicts: StructuredMergeConflict[]
): unknown {
  if (deepEqual(ours, theirs)) return ours;
  if (deepEqual(ours, base)) return theirs;
  if (deepEqual(theirs, base)) return ours;

  if (isPlainObject(base) && isPlainObject(ours) && isPlainObject(theirs)) {
    const keys: string[] = [];
    const seen = new Set<string>();
    for (const src of [base, ours, theirs]) {
      for (const k of Object.keys(src)) {
        if (!seen.has(k)) {
          seen.add(k);
          keys.push(k);
        }
      }
    }
    const out: Record<string, unknown> = {};
    for (const k of keys) {
      const hasBase = Object.prototype.hasOwnProperty.call(base, k);
      const hasOurs = Object.prototype.hasOwnProperty.call(ours, k);
      const hasTheirs = Object.prototype.hasOwnProperty.call(theirs, k);
      const childPointer = `${pointer}/${escapeJsonPointerSegment(k)}`;

      if (!hasBase) {
        if (hasOurs && !hasTheirs) {
          out[k] = ours[k];
        } else if (!hasOurs && hasTheirs) {
          out[k] = theirs[k];
        } else if (hasOurs && hasTheirs) {
          if (deepEqual(ours[k], theirs[k])) {
            out[k] = ours[k];
          } else if (isPlainObject(ours[k]) && isPlainObject(theirs[k])) {
            out[k] = mergeJsonValues(childPointer, {}, ours[k], theirs[k], conflicts);
          } else {
            conflicts.push({
              baseStartLine: 1,
              baseEndLine: 1,
              ours: JSON.stringify(ours[k]),
              theirs: JSON.stringify(theirs[k]),
              entityId: childPointer,
              reason: 'both_added_different_json_key',
            });
          }
        }
        continue;
      }

      // Present in base
      if (!hasOurs && !hasTheirs) {
        continue; // both deleted
      }
      if (!hasOurs && hasTheirs) {
        if (deepEqual(base[k], theirs[k])) continue; // ours deleted, theirs unchanged
        conflicts.push({
          baseStartLine: 1,
          baseEndLine: 1,
          ours: '<deleted>',
          theirs: JSON.stringify(theirs[k]),
          entityId: childPointer,
          reason: 'delete_modify_conflict',
        });
        continue;
      }
      if (hasOurs && !hasTheirs) {
        if (deepEqual(base[k], ours[k])) continue; // theirs deleted, ours unchanged
        conflicts.push({
          baseStartLine: 1,
          baseEndLine: 1,
          ours: JSON.stringify(ours[k]),
          theirs: '<deleted>',
          entityId: childPointer,
          reason: 'delete_modify_conflict',
        });
        continue;
      }

      out[k] = mergeJsonValues(childPointer, base[k], ours[k], theirs[k], conflicts);
    }
    return out;
  }

  if (Array.isArray(base) && Array.isArray(ours) && Array.isArray(theirs)) {
    const oursAdded = extractAddedPrimitives(base, ours);
    const theirsAdded = extractAddedPrimitives(base, theirs);
    if (oursAdded !== undefined && theirsAdded !== undefined) {
      // Only auto-merge when additions are disjoint (or identical duplicates) appended relative to base.
      const mergedArr: unknown[] = [...base];
      const existing = new Set<unknown>(base);
      for (const item of [...oursAdded, ...theirsAdded]) {
        if (!existing.has(item)) {
          existing.add(item);
          mergedArr.push(item);
        }
      }
      return mergedArr;
    }
  }

  conflicts.push({
    baseStartLine: 1,
    baseEndLine: 1,
    ours: JSON.stringify(ours),
    theirs: JSON.stringify(theirs),
    entityId: pointer,
    reason: 'json_value_conflict',
  });
  return ours;
}

function mergeJson3Way(base: string, ours: string, theirs: string): StructuredMerge3WayResult {
  let baseObj: unknown;
  let oursObj: unknown;
  let theirsObj: unknown;
  try {
    baseObj = JSON.parse(base);
    oursObj = JSON.parse(ours);
    theirsObj = JSON.parse(theirs);
  } catch {
    const fallback = mergeText3Way(base, ours, theirs);
    if (fallback.ok) {
      return { ok: true, merged: fallback.merged, strategyUsed: 'text-merge-3way' };
    }
    return { ok: false, conflicts: fallback.conflicts };
  }

  const conflicts: StructuredMergeConflict[] = [];
  const mergedVal = mergeJsonValues('#', baseObj, oursObj, theirsObj, conflicts);
  if (conflicts.length > 0) {
    return { ok: false, conflicts };
  }
  const indent = detectJsonIndent(base);
  const trailingNewline = base.endsWith('\n') || ours.endsWith('\n') || theirs.endsWith('\n');
  const serialized = JSON.stringify(mergedVal, null, indent) + (trailingNewline ? '\n' : '');
  return { ok: true, merged: serialized, strategyUsed: 'json-3way' };
}

// ---------------------------------------------------------------------------
// ECMAScript / TypeScript Comment/String/Template/Regex-Aware Scanner
// ---------------------------------------------------------------------------

interface ParsedImport {
  readonly isTypeOnly: boolean;
  readonly specifier: string;
  readonly quote: "'" | '"';
  readonly hasSemicolon: boolean;
  readonly sideEffectOnly: boolean;
  readonly defaultImport?: string;
  readonly namespaceImport?: string;
  readonly namedImports: readonly string[];
}

interface TopLevelUnit {
  readonly key: string;
  readonly unitKind: 'import' | 'decl' | 'stmt';
  readonly exported: boolean;
  readonly declKind?: ExportedSymbolDescriptor['kind'];
  readonly symbolName?: string;
  readonly text: string;
  readonly normalizedText: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly importInfo?: ParsedImport;
}

const REGEX_PRECEDING_KEYWORDS = new Set([
  'return',
  'case',
  'throw',
  'in',
  'of',
  'typeof',
  'void',
  'delete',
  'new',
  'yield',
  'await',
  'else',
  'do',
]);

function isIdentStart(ch: string): boolean {
  const c = ch.charCodeAt(0);
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36;
}

function isIdentPart(ch: string): boolean {
  const c = ch.charCodeAt(0);
  return (
    (c >= 65 && c <= 90) ||
    (c >= 97 && c <= 122) ||
    (c >= 48 && c <= 57) ||
    c === 95 ||
    c === 36
  );
}

function countNewlines(text: string, start: number, end: number): number {
  let n = 0;
  for (let i = start; i < end; i++) {
    if (text.charCodeAt(i) === 10) n++;
  }
  return n;
}

/**
 * Strips comments/string contents (replacing with spaces while keeping newlines) for safe structural
 * keyword inspection, without misparsing comments or strings.
 */
function stripCommentsAndStrings(src: string): string {
  const out: string[] = [];
  let i = 0;
  const len = src.length;
  let lastNonWsToken = '';
  const templateBraceDepths: number[] = [];
  let braceDepth = 0;

  while (i < len) {
    const ch = src[i]!;
    const next = src[i + 1];

    // Single-line comment
    if (ch === '/' && next === '/') {
      out.push('  ');
      i += 2;
      while (i < len && src[i] !== '\n') {
        out.push(' ');
        i++;
      }
      continue;
    }

    // Block comment
    if (ch === '/' && next === '*') {
      out.push('  ');
      i += 2;
      while (i < len) {
        if (src[i] === '*' && src[i + 1] === '/') {
          out.push('  ');
          i += 2;
          break;
        }
        out.push(src[i] === '\n' ? '\n' : ' ');
        i++;
      }
      continue;
    }

    // Single or double quoted string
    if (ch === "'" || ch === '"') {
      const quote = ch;
      out.push(quote);
      i++;
      while (i < len) {
        const c = src[i]!;
        if (c === '\\' && i + 1 < len) {
          out.push(' ', src[i + 1] === '\n' ? '\n' : ' ');
          i += 2;
          continue;
        }
        if (c === quote) {
          out.push(quote);
          i++;
          break;
        }
        out.push(c === '\n' ? '\n' : ' ');
        i++;
      }
      lastNonWsToken = quote;
      continue;
    }

    // Template literal
    if (ch === '`') {
      out.push('`');
      i++;
      while (i < len) {
        const c = src[i]!;
        if (c === '\\' && i + 1 < len) {
          out.push(' ', src[i + 1] === '\n' ? '\n' : ' ');
          i += 2;
          continue;
        }
        if (c === '$' && src[i + 1] === '{') {
          templateBraceDepths.push(braceDepth);
          braceDepth++;
          out.push('${');
          i += 2;
          lastNonWsToken = '{';
          break;
        }
        if (c === '`') {
          out.push('`');
          i++;
          lastNonWsToken = '`';
          break;
        }
        out.push(c === '\n' ? '\n' : ' ');
        i++;
      }
      continue;
    }

    // Closing brace that resumes a template literal
    if (ch === '}' && templateBraceDepths.length > 0 && braceDepth - 1 === templateBraceDepths[templateBraceDepths.length - 1]) {
      templateBraceDepths.pop();
      braceDepth--;
      out.push('}');
      i++;
      while (i < len) {
        const c = src[i]!;
        if (c === '\\' && i + 1 < len) {
          out.push(' ', src[i + 1] === '\n' ? '\n' : ' ');
          i += 2;
          continue;
        }
        if (c === '$' && src[i + 1] === '{') {
          templateBraceDepths.push(braceDepth);
          braceDepth++;
          out.push('${');
          i += 2;
          lastNonWsToken = '{';
          break;
        }
        if (c === '`') {
          out.push('`');
          i++;
          lastNonWsToken = '`';
          break;
        }
        out.push(c === '\n' ? '\n' : ' ');
        i++;
      }
      continue;
    }

    // Regex literal heuristic
    if (
      ch === '/' &&
      next !== '/' &&
      next !== '*' &&
      (lastNonWsToken === '' ||
        '([{:;,=!?&|+-*~^%<>'.includes(lastNonWsToken) ||
        REGEX_PRECEDING_KEYWORDS.has(lastNonWsToken))
    ) {
      out.push('/');
      i++;
      let inClass = false;
      while (i < len) {
        const c = src[i]!;
        if (c === '\\' && i + 1 < len) {
          out.push(' ', ' ');
          i += 2;
          continue;
        }
        if (c === '[') inClass = true;
        else if (c === ']') inClass = false;
        else if (c === '/' && !inClass) {
          out.push('/');
          i++;
          while (i < len && /[a-z]/i.test(src[i]!)) {
            out.push(src[i]!);
            i++;
          }
          break;
        } else if (c === '\n') {
          out.push('\n');
          i++;
          break;
        }
        out.push(' ');
        i++;
      }
      lastNonWsToken = '/';
      continue;
    }

    if (ch === '{') braceDepth++;
    else if (ch === '}') braceDepth = Math.max(0, braceDepth - 1);

    if (isIdentStart(ch)) {
      const start = i;
      i++;
      while (i < len && isIdentPart(src[i]!)) i++;
      const word = src.slice(start, i);
      out.push(word);
      lastNonWsToken = word;
      continue;
    }

    out.push(ch);
    if (!/\s/.test(ch)) {
      lastNonWsToken = ch;
    }
    i++;
  }
  return out.join('');
}

function parseImportStatement(text: string): ParsedImport | undefined {
  const trimmed = text.trim();
  const hasSemicolon = trimmed.endsWith(';');
  const body = hasSemicolon ? trimmed.slice(0, -1).trim() : trimmed;
  if (!/^import\b/.test(body)) return undefined;

  // Side-effect import: import 'mod'
  const sideEffectMatch = /^import\s+(['"])([^'"]+)\1$/.exec(body);
  if (sideEffectMatch) {
    return {
      isTypeOnly: false,
      specifier: sideEffectMatch[2]!,
      quote: sideEffectMatch[1] as "'" | '"',
      hasSemicolon,
      sideEffectOnly: true,
      namedImports: [],
    };
  }

  const fromMatch = /^import\s+(type\s+)?([\s\S]+?)\s+from\s+(['"])([^'"]+)\3$/.exec(body);
  if (!fromMatch) return undefined;
  const isTypeOnly = Boolean(fromMatch[1]);
  const clause = fromMatch[2]!.trim();
  const quote = fromMatch[3] as "'" | '"';
  const specifier = fromMatch[4]!;

  let defaultImport: string | undefined;
  let namespaceImport: string | undefined;
  let namedImports: string[] = [];

  const braceStart = clause.indexOf('{');
  const braceEnd = clause.lastIndexOf('}');
  if (braceStart >= 0 && braceEnd > braceStart) {
    const before = clause.slice(0, braceStart).trim().replace(/,\s*$/, '').trim();
    if (before.length > 0) {
      defaultImport = before;
    }
    const inner = clause.slice(braceStart + 1, braceEnd);
    namedImports = inner
      .split(',')
      .map((s) => s.trim().replace(/\s+/g, ' '))
      .filter((s) => s.length > 0);
  } else if (clause.includes('* as ')) {
    const parts = clause.split(',').map((s) => s.trim()).filter(Boolean);
    for (const part of parts) {
      if (part.startsWith('*')) {
        namespaceImport = part.replace(/\s+/g, ' ');
      } else {
        defaultImport = part;
      }
    }
  } else {
    defaultImport = clause;
  }

  return {
    isTypeOnly,
    specifier,
    quote,
    hasSemicolon,
    sideEffectOnly: false,
    ...(defaultImport !== undefined ? { defaultImport } : {}),
    ...(namespaceImport !== undefined ? { namespaceImport } : {}),
    namedImports,
  };
}

function formatImport(info: ParsedImport): string {
  const semi = info.hasSemicolon ? ';' : '';
  const q = info.quote;
  if (info.sideEffectOnly) {
    return `import ${q}${info.specifier}${q}${semi}`;
  }
  const typeKw = info.isTypeOnly ? 'type ' : '';
  const parts: string[] = [];
  if (info.defaultImport) parts.push(info.defaultImport);
  if (info.namespaceImport) parts.push(info.namespaceImport);
  if (info.namedImports.length > 0) {
    const sorted = [...new Set(info.namedImports)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    parts.push(`{ ${sorted.join(', ')} }`);
  }
  return `import ${typeKw}${parts.join(', ')} from ${q}${info.specifier}${q}${semi}`;
}

function mergeParsedImports(
  base: ParsedImport | undefined,
  ours: ParsedImport,
  theirs: ParsedImport,
  key: string,
  startLine: number,
  endLine: number
): { readonly ok: true; readonly text: string } | { readonly ok: false; readonly conflict: StructuredMergeConflict } {
  if (ours.sideEffectOnly && theirs.sideEffectOnly) {
    return { ok: true, text: formatImport(ours) };
  }
  if (ours.isTypeOnly !== theirs.isTypeOnly) {
    return {
      ok: false,
      conflict: {
        baseStartLine: startLine,
        baseEndLine: endLine,
        ours: formatImport(ours),
        theirs: formatImport(theirs),
        entityId: key,
        reason: 'import_type_mismatch',
      },
    };
  }

  const pickSingle = (
    b: string | undefined,
    o: string | undefined,
    t: string | undefined
  ): { ok: true; value: string | undefined } | { ok: false } => {
    if (o === t) return { ok: true, value: o };
    if (o === b) return { ok: true, value: t };
    if (t === b) return { ok: true, value: o };
    return { ok: false };
  };

  const def = pickSingle(base?.defaultImport, ours.defaultImport, theirs.defaultImport);
  const ns = pickSingle(base?.namespaceImport, ours.namespaceImport, theirs.namespaceImport);
  if (!def.ok || !ns.ok) {
    return {
      ok: false,
      conflict: {
        baseStartLine: startLine,
        baseEndLine: endLine,
        ours: formatImport(ours),
        theirs: formatImport(theirs),
        entityId: key,
        reason: 'import_binding_conflict',
      },
    };
  }

  const baseNamed = new Set(base?.namedImports ?? []);
  const oursNamed = new Set(ours.namedImports);
  const theirsNamed = new Set(theirs.namedImports);
  const mergedNamed = new Set<string>();
  const allNamed = new Set<string>([...baseNamed, ...oursNamed, ...theirsNamed]);
  for (const name of allNamed) {
    const inB = baseNamed.has(name);
    const inO = oursNamed.has(name);
    const inT = theirsNamed.has(name);
    if (inB) {
      // Keep unless deleted by one or both sides
      if (inO && inT) mergedNamed.add(name);
    } else if (inO || inT) {
      mergedNamed.add(name);
    }
  }

  // Namespace import cannot coexist with named imports in ES module syntax
  if (ns.value && mergedNamed.size > 0) {
    return {
      ok: false,
      conflict: {
        baseStartLine: startLine,
        baseEndLine: endLine,
        ours: formatImport(ours),
        theirs: formatImport(theirs),
        entityId: key,
        reason: 'import_namespace_named_conflict',
      },
    };
  }

  return {
    ok: true,
    text: formatImport({
      isTypeOnly: ours.isTypeOnly,
      specifier: ours.specifier,
      quote: base?.quote ?? ours.quote,
      hasSemicolon: base?.hasSemicolon ?? ours.hasSemicolon,
      sideEffectOnly: !def.value && !ns.value && mergedNamed.size === 0,
      ...(def.value !== undefined ? { defaultImport: def.value } : {}),
      ...(ns.value !== undefined ? { namespaceImport: ns.value } : {}),
      namedImports: [...mergedNamed],
    }),
  };
}

/**
 * Segments a JS/TS file into top-level structural units (imports, declarations with attached
 * leading comments, and top-level statements).
 */
function segmentEcmaScriptUnits(src: string): TopLevelUnit[] {
  const masked = stripCommentsAndStrings(src);
  const len = src.length;
  const units: TopLevelUnit[] = [];

  let i = 0;
  let stmtIndex = 0;
  const seenKeys = new Map<string, number>();

  const uniqueKey = (rawKey: string): string => {
    const count = seenKeys.get(rawKey) ?? 0;
    seenKeys.set(rawKey, count + 1);
    return count === 0 ? rawKey : `${rawKey}#${count + 1}`;
  };

  while (i < len) {
    // Skip leading blank lines between units
    while (i < len && (src[i] === ' ' || src[i] === '\t' || src[i] === '\r' || src[i] === '\n')) {
      i++;
    }
    if (i >= len) break;

    // Collect leading comments attached to the upcoming statement (separated by at most 1 newline)
    let unitStart = i;
    let codeStart = i;
    while (codeStart < len) {
      let p = codeStart;
      while (p < len && (src[p] === ' ' || src[p] === '\t' || src[p] === '\r')) p++;
      if (src[p] === '/' && src[p + 1] === '/') {
        p += 2;
        while (p < len && src[p] !== '\n') p++;
        if (p < len && src[p] === '\n') p++;
        codeStart = p;
        continue;
      }
      if (src[p] === '/' && src[p + 1] === '*') {
        p += 2;
        while (p < len && !(src[p] === '*' && src[p + 1] === '/')) p++;
        if (p < len) p += 2;
        while (p < len && (src[p] === ' ' || src[p] === '\t' || src[p] === '\r')) p++;
        if (p < len && src[p] === '\n') p++;
        codeStart = p;
        continue;
      }
      if (src[p] === '\n') {
        // Blank line breaks attachment of preceding standalone comment block
        const blankComment = src.slice(unitStart, p).trim();
        if (blankComment.length > 0) {
          const startLine = 1 + countNewlines(src, 0, unitStart);
          const endLine = 1 + countNewlines(src, 0, p);
          units.push({
            key: uniqueKey(`comment:${sha256Hex(blankComment).slice(0, 12)}`),
            unitKind: 'stmt',
            exported: false,
            text: src.slice(unitStart, p).trimEnd(),
            normalizedText: blankComment,
            startLine,
            endLine,
          });
        }
        p++;
        while (p < len && (src[p] === ' ' || src[p] === '\t' || src[p] === '\r' || src[p] === '\n')) p++;
        unitStart = p;
        codeStart = p;
        continue;
      }
      break;
    }

    if (codeStart >= len) {
      const trailing = src.slice(unitStart).trim();
      if (trailing.length > 0) {
        const startLine = 1 + countNewlines(src, 0, unitStart);
        const endLine = 1 + countNewlines(src, 0, len);
        units.push({
          key: uniqueKey(`comment:${sha256Hex(trailing).slice(0, 12)}`),
          unitKind: 'stmt',
          exported: false,
          text: src.slice(unitStart).trimEnd(),
          normalizedText: trailing,
          startLine,
          endLine,
        });
      }
      break;
    }

    // Scan from codeStart until the end of this top-level statement/declaration
    let j = codeStart;
    let braceDepth = 0;
    let parenDepth = 0;
    let bracketDepth = 0;
    let sawTopBrace = false;
    let sawEquals = false;
    const headSnippet = masked.slice(codeStart, Math.min(len, codeStart + 120)).trimStart();
    const isBlockDecl =
      /^(?:export\s+(?:default\s+)?)?(?:async\s+)?(?:function\b|class\b|interface\b|enum\b|namespace\b)/.test(
        headSnippet
      );

    while (j < len) {
      const ch = masked[j]!;
      if (ch === '{') {
        braceDepth++;
        if (braceDepth === 1 && parenDepth === 0 && bracketDepth === 0) sawTopBrace = true;
      } else if (ch === '}') {
        braceDepth = Math.max(0, braceDepth - 1);
        if (braceDepth === 0 && parenDepth === 0 && bracketDepth === 0 && sawTopBrace) {
          j++;
          // Optional trailing semicolon after block or object/arrow assignment
          let look = j;
          while (look < len && (masked[look] === ' ' || masked[look] === '\t')) look++;
          if (masked[look] === ';') {
            j = look + 1;
            break;
          }
          if (isBlockDecl && !sawEquals) {
            break;
          }
          // For `export const foo = () => { ... }` without semicolon, end at newline if next line starts a new statement
          if (sawEquals) {
            let nl = look;
            while (nl < len && masked[nl] === '\r') nl++;
            if (nl >= len || masked[nl] === '\n') {
              j = nl;
              break;
            }
          }
          continue;
        }
      } else if (ch === '(') {
        parenDepth++;
      } else if (ch === ')') {
        parenDepth = Math.max(0, parenDepth - 1);
      } else if (ch === '[') {
        bracketDepth++;
      } else if (ch === ']') {
        bracketDepth = Math.max(0, bracketDepth - 1);
      } else if (ch === '=' && braceDepth === 0 && parenDepth === 0 && bracketDepth === 0) {
        if (masked[j + 1] !== '>' && masked[j + 1] !== '=' && masked[j - 1] !== '!' && masked[j - 1] !== '=') {
          sawEquals = true;
        }
      } else if (ch === ';' && braceDepth === 0 && parenDepth === 0 && bracketDepth === 0) {
        j++;
        break;
      } else if (ch === '\n' && braceDepth === 0 && parenDepth === 0 && bracketDepth === 0) {
        // ASI check for semicolon-less statements (e.g. `import x from 'y'\n` or `export const x = 1\n`)
        const soFar = masked.slice(codeStart, j).trim();
        if (
          soFar.length > 0 &&
          !/[=+\-*/.,&|?:(]$/.test(soFar) &&
          !/\b(?:export|const|let|var|async|function|class|interface|type|enum|import|from|return)\s*$/.test(soFar)
        ) {
          // Peek next non-whitespace token on the next line
          let nextP = j + 1;
          while (nextP < len && (masked[nextP] === ' ' || masked[nextP] === '\t' || masked[nextP] === '\r')) nextP++;
          const nextChar = masked[nextP];
          if (
            nextP >= len ||
            nextChar === '\n' ||
            /^(?:export|import|function|async\s+function|class|const|let|var|interface|type|enum)\b/.test(
              masked.slice(nextP, nextP + 24)
            )
          ) {
            break;
          }
        }
      }
      j++;
    }

    const rawText = src.slice(unitStart, j).trimEnd();
    const codeText = src.slice(codeStart, j).trim();
    const codeMasked = masked.slice(codeStart, j).trim();
    const startLine = 1 + countNewlines(src, 0, unitStart);
    const endLine = 1 + countNewlines(src, 0, j);

    // Classify unit
    const parsedImport = /^import\b/.test(codeMasked) ? parseImportStatement(codeText) : undefined;
    if (parsedImport) {
      const importKey = uniqueKey(
        `${parsedImport.isTypeOnly ? 'import-type' : 'import'}:${parsedImport.specifier}`
      );
      units.push({
        key: importKey,
        unitKind: 'import',
        exported: false,
        text: rawText,
        normalizedText: codeText,
        startLine,
        endLine,
        importInfo: parsedImport,
      });
    } else {
      const decl = classifyDeclaration(codeMasked);
      if (decl) {
        const prefix = decl.exported ? 'export' : 'local';
        units.push({
          key: uniqueKey(`${prefix}:${decl.name}`),
          unitKind: 'decl',
          exported: decl.exported,
          declKind: decl.kind,
          symbolName: decl.name,
          text: rawText,
          normalizedText: codeText,
          startLine,
          endLine,
        });
      } else {
        stmtIndex++;
        units.push({
          key: uniqueKey(`stmt:${stmtIndex}:${sha256Hex(codeText).slice(0, 10)}`),
          unitKind: 'stmt',
          exported: false,
          text: rawText,
          normalizedText: codeText,
          startLine,
          endLine,
        });
      }
    }

    i = j;
  }

  return units;
}

function classifyDeclaration(
  codeMasked: string
): { readonly exported: boolean; readonly kind: ExportedSymbolDescriptor['kind']; readonly name: string } | undefined {
  let m = /^export\s+default\s+(?:async\s+)?(?:function|class)\s+([A-Za-z_$][A-Za-z0-9_$]*)/.exec(codeMasked);
  if (m) {
    return { exported: true, kind: 'default', name: 'default' };
  }
  if (/^export\s+default\b/.test(codeMasked)) {
    return { exported: true, kind: 'default', name: 'default' };
  }
  m = /^(export\s+)?(?:declare\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][A-Za-z0-9_$]*)/.exec(codeMasked);
  if (m) {
    return { exported: Boolean(m[1]), kind: 'function', name: m[2]! };
  }
  m = /^(export\s+)?(?:declare\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][A-Za-z0-9_$]*)/.exec(codeMasked);
  if (m) {
    return { exported: Boolean(m[1]), kind: 'class', name: m[2]! };
  }
  m = /^(export\s+)?(?:declare\s+)?interface\s+([A-Za-z_$][A-Za-z0-9_$]*)/.exec(codeMasked);
  if (m) {
    return { exported: Boolean(m[1]), kind: 'interface', name: m[2]! };
  }
  m = /^(export\s+)?(?:declare\s+)?type\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*(?:<|=)/.exec(codeMasked);
  if (m) {
    return { exported: Boolean(m[1]), kind: 'type', name: m[2]! };
  }
  m = /^(export\s+)?(?:declare\s+)?(?:const\s+)?enum\s+([A-Za-z_$][A-Za-z0-9_$]*)/.exec(codeMasked);
  if (m) {
    return { exported: Boolean(m[1]), kind: 'enum', name: m[2]! };
  }
  m = /^(export\s+)?(?:declare\s+)?(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\b/.exec(codeMasked);
  if (m) {
    return { exported: Boolean(m[1]), kind: 'variable', name: m[2]! };
  }
  return undefined;
}

function mergeEcmaScript3Way(base: string, ours: string, theirs: string): StructuredMerge3WayResult {
  const baseUnits = segmentEcmaScriptUnits(base);
  const oursUnits = segmentEcmaScriptUnits(ours);
  const theirsUnits = segmentEcmaScriptUnits(theirs);

  // If segmentation failed to identify any meaningful structure, fall back to text 3-way merge.
  if (baseUnits.length === 0 && oursUnits.length === 0 && theirsUnits.length === 0) {
    const fb = mergeText3Way(base, ours, theirs);
    return fb.ok ? { ok: true, merged: fb.merged, strategyUsed: 'text-merge-3way' } : { ok: false, conflicts: fb.conflicts };
  }

  const baseIndexByKey = new Map<string, number>();
  baseUnits.forEach((u, idx) => baseIndexByKey.set(u.key, idx));

  const oursByKey = new Map<string, TopLevelUnit>(oursUnits.map((u) => [u.key, u]));
  const theirsByKey = new Map<string, TopLevelUnit>(theirsUnits.map((u) => [u.key, u]));

  // Map new units (not in base) to insertion slots `0..baseUnits.length`.
  // Slot `k` means inserted immediately before `baseUnits[k]` (`baseUnits.length` = EOF).
  const collectInsertions = (sideUnits: readonly TopLevelUnit[]): Map<number, TopLevelUnit[]> => {
    const slots = new Map<number, TopLevelUnit[]>();
    // For each new unit, anchor it right before the next base unit that appears after it in sideUnits,
    // or at baseUnits.length if none follows.
    for (let i = 0; i < sideUnits.length; i++) {
      const u = sideUnits[i]!;
      if (baseIndexByKey.has(u.key)) continue;
      let anchorSlot = baseUnits.length;
      for (let j = i + 1; j < sideUnits.length; j++) {
        const nextIdx = baseIndexByKey.get(sideUnits[j]!.key);
        if (nextIdx !== undefined) {
          anchorSlot = nextIdx;
          break;
        }
      }
      const list = slots.get(anchorSlot) ?? [];
      list.push(u);
      slots.set(anchorSlot, list);
    }
    return slots;
  };

  const oursSlots = collectInsertions(oursUnits);
  const theirsSlots = collectInsertions(theirsUnits);

  const conflicts: StructuredMergeConflict[] = [];
  const emittedKeys = new Set<string>();
  const mergedUnits: Array<{ readonly unitKind: TopLevelUnit['unitKind']; readonly text: string }> = [];

  // Reconcile duplicate new keys across ours and theirs before emitting slots
  const oursNewByKey = new Map<string, TopLevelUnit>();
  for (const u of oursUnits) {
    if (!baseIndexByKey.has(u.key)) oursNewByKey.set(u.key, u);
  }
  const theirsNewByKey = new Map<string, TopLevelUnit>();
  for (const u of theirsUnits) {
    if (!baseIndexByKey.has(u.key)) theirsNewByKey.set(u.key, u);
  }

  const mergedNewByKey = new Map<string, { readonly unitKind: TopLevelUnit['unitKind']; readonly text: string }>();
  for (const [key, oUnit] of oursNewByKey) {
    const tUnit = theirsNewByKey.get(key);
    if (!tUnit) continue;
    if (oUnit.text === tUnit.text) {
      mergedNewByKey.set(key, { unitKind: oUnit.unitKind, text: oUnit.text });
    } else if (oUnit.unitKind === 'import' && tUnit.unitKind === 'import' && oUnit.importInfo && tUnit.importInfo) {
      const mImp = mergeParsedImports(undefined, oUnit.importInfo, tUnit.importInfo, key, oUnit.startLine, oUnit.endLine);
      if (mImp.ok) {
        mergedNewByKey.set(key, { unitKind: 'import', text: mImp.text });
      } else {
        conflicts.push(mImp.conflict);
      }
    } else {
      conflicts.push({
        baseStartLine: oUnit.startLine,
        baseEndLine: oUnit.endLine,
        ours: oUnit.text,
        theirs: tUnit.text,
        entityId: key,
        reason: 'duplicate_new_entity',
      });
    }
  }

  const emitSlot = (slotIdx: number): void => {
    const oList = oursSlots.get(slotIdx) ?? [];
    const tList = theirsSlots.get(slotIdx) ?? [];
    for (const u of oList) {
      if (emittedKeys.has(u.key)) continue;
      emittedKeys.add(u.key);
      const shared = mergedNewByKey.get(u.key);
      mergedUnits.push(shared ?? { unitKind: u.unitKind, text: u.text });
    }
    for (const u of tList) {
      if (emittedKeys.has(u.key)) continue;
      emittedKeys.add(u.key);
      const shared = mergedNewByKey.get(u.key);
      mergedUnits.push(shared ?? { unitKind: u.unitKind, text: u.text });
    }
  };

  for (let idx = 0; idx < baseUnits.length; idx++) {
    emitSlot(idx);
    const bUnit = baseUnits[idx]!;
    const oUnit = oursByKey.get(bUnit.key);
    const tUnit = theirsByKey.get(bUnit.key);

    if (!oUnit && !tUnit) {
      // Deleted by both
      continue;
    }
    if (!oUnit && tUnit) {
      if (tUnit.text === bUnit.text) {
        continue; // Deleted by ours, unchanged by theirs
      }
      conflicts.push({
        baseStartLine: bUnit.startLine,
        baseEndLine: bUnit.endLine,
        ours: '',
        theirs: tUnit.text,
        entityId: bUnit.key,
        reason: 'delete_modify_conflict',
      });
      continue;
    }
    if (oUnit && !tUnit) {
      if (oUnit.text === bUnit.text) {
        continue; // Deleted by theirs, unchanged by ours
      }
      conflicts.push({
        baseStartLine: bUnit.startLine,
        baseEndLine: bUnit.endLine,
        ours: oUnit.text,
        theirs: '',
        entityId: bUnit.key,
        reason: 'delete_modify_conflict',
      });
      continue;
    }

    // Present in all three
    const o = oUnit!;
    const t = tUnit!;
    if (o.text === t.text) {
      mergedUnits.push({ unitKind: o.unitKind, text: o.text });
    } else if (o.text === bUnit.text) {
      mergedUnits.push({ unitKind: t.unitKind, text: t.text });
    } else if (t.text === bUnit.text) {
      mergedUnits.push({ unitKind: o.unitKind, text: o.text });
    } else if (
      bUnit.unitKind === 'import' &&
      bUnit.importInfo &&
      o.importInfo &&
      t.importInfo
    ) {
      const mImp = mergeParsedImports(bUnit.importInfo, o.importInfo, t.importInfo, bUnit.key, bUnit.startLine, bUnit.endLine);
      if (mImp.ok) {
        mergedUnits.push({ unitKind: 'import', text: mImp.text });
      } else {
        conflicts.push(mImp.conflict);
      }
    } else {
      // Both sides edited the same entity: attempt inner 3-way text merge within the entity.
      const inner = mergeText3Way(bUnit.text, o.text, t.text);
      if (inner.ok) {
        mergedUnits.push({ unitKind: bUnit.unitKind, text: inner.merged });
      } else {
        for (const c of inner.conflicts) {
          conflicts.push({
            baseStartLine: bUnit.startLine + c.baseStartLine - 1,
            baseEndLine: bUnit.startLine + Math.max(c.baseEndLine, c.baseStartLine) - 1,
            ours: c.ours,
            theirs: c.theirs,
            entityId: bUnit.key,
            reason: 'same_entity_conflict',
          });
        }
      }
    }
  }

  emitSlot(baseUnits.length);

  if (conflicts.length > 0) {
    return { ok: false, conflicts };
  }

  const outParts: string[] = [];
  for (let i = 0; i < mergedUnits.length; i++) {
    const cur = mergedUnits[i]!;
    if (i > 0) {
      const prev = mergedUnits[i - 1]!;
      // Keep consecutive import lines tightly separated by a single newline; separate declarations with a blank line.
      outParts.push(prev.unitKind === 'import' && cur.unitKind === 'import' ? '\n' : '\n\n');
    }
    outParts.push(cur.text);
  }
  const trailingNewline = base.endsWith('\n') || ours.endsWith('\n') || theirs.endsWith('\n');
  const merged = outParts.join('') + (outParts.length > 0 && trailingNewline ? '\n' : '');
  return { ok: true, merged, strategyUsed: 'ecmascript-entity-3way' };
}

/**
 * Pure, zero-dependency, deterministic structured 3-way merger:
 * - `.json`: recursive 3-way object key & disjoint primitive array merge.
 * - JS/TS (`.js`, `.mjs`, `.cjs`, `.ts`, `.mts`, `.cts`, `.jsx`, `.tsx`): comment/string/template/regex-aware
 *   top-level import & entity 3-way merge.
 * - Other extensions: delegates cleanly to `mergeText3Way`.
 */
export function mergeStructured3Way(
  relPath: string,
  base: string,
  ours: string,
  theirs: string,
  extraDrivers?: readonly StructuredLanguageDriver[]
): StructuredMerge3WayResult {
  const ext = getExtension(relPath);
  const polyDriver = findPolyglotDriver(ext, extraDrivers);
  const fastStrategy: StructuredMergeStrategy =
    ext === '.json'
      ? 'json-3way'
      : ECMASCRIPT_EXTENSIONS.has(ext)
        ? 'ecmascript-entity-3way'
        : polyDriver
          ? polyDriver.strategyName
          : 'text-merge-3way';

  if (ours === theirs) {
    return { ok: true, merged: ours, strategyUsed: fastStrategy };
  }
  if (ours === base) {
    return { ok: true, merged: theirs, strategyUsed: fastStrategy };
  }
  if (theirs === base) {
    return { ok: true, merged: ours, strategyUsed: fastStrategy };
  }

  if (ext === '.json') {
    return mergeJson3Way(base, ours, theirs);
  }
  if (ECMASCRIPT_EXTENSIONS.has(ext)) {
    return mergeEcmaScript3Way(base, ours, theirs);
  }
  if (polyDriver) {
    return polyDriver.merge3Way(base, ours, theirs);
  }

  const fb = mergeText3Way(base, ours, theirs);
  if (fb.ok) {
    return { ok: true, merged: fb.merged, strategyUsed: 'text-merge-3way' };
  }
  return { ok: false, conflicts: fb.conflicts };
}

// ---------------------------------------------------------------------------
// Exported Symbol Surface Extractor & Diff
// ---------------------------------------------------------------------------

function extractBalanced(text: string, openIdx: number, openChar: string, closeChar: string): string | undefined {
  if (text[openIdx] !== openChar) return undefined;
  let depth = 0;
  for (let i = openIdx; i < text.length; i++) {
    const ch = text[i];
    if (ch === openChar) depth++;
    else if (ch === closeChar) {
      depth--;
      if (depth === 0) return text.slice(openIdx, i + 1);
    }
  }
  return undefined;
}

function extractTopLevelObjectKeys(objLiteral: string): string[] | undefined {
  const inner = objLiteral.slice(1, -1);
  const keys: string[] = [];
  let depth = 0;
  let start = 0;
  const parts: string[] = [];
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (ch === '{' || ch === '[' || ch === '(') depth++;
    else if (ch === '}' || ch === ']' || ch === ')') depth = Math.max(0, depth - 1);
    else if (ch === ',' && depth === 0) {
      parts.push(inner.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(inner.slice(start));

  for (const rawPart of parts) {
    const part = rawPart.trim();
    if (part.length === 0) continue;
    if (part.startsWith('...')) return undefined; // spread makes key set non-static
    const colon = part.indexOf(':');
    if (colon >= 0) {
      const k = part.slice(0, colon).trim().replace(/^['"]|['"]$/g, '');
      if (/^[A-Za-z0-9_$-]+$/.test(k)) keys.push(k);
    } else if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(part)) {
      keys.push(part);
    }
  }
  return keys.length > 0 ? [...new Set(keys)].sort() : undefined;
}

function extractStaticReturnObjectShape(codeMasked: string): string | undefined {
  const returnShapes: string[] = [];
  const re = /\breturn\s*\{/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(codeMasked)) !== null) {
    const braceIdx = match.index + match[0].length - 1;
    const objText = extractBalanced(codeMasked, braceIdx, '{', '}');
    if (!objText) continue;
    const keys = extractTopLevelObjectKeys(objText);
    if (keys && keys.length > 0) {
      returnShapes.push(`{${keys.join(',')}}`);
    }
  }
  if (returnShapes.length === 0) return undefined;
  return [...new Set(returnShapes)].sort().join('|');
}

function extractFunctionSignature(codeMasked: string, rawCode: string): string {
  const openParen = codeMasked.indexOf('(');
  let params = '()';
  if (openParen >= 0) {
    const extracted = extractBalanced(rawCode, openParen, '(', ')');
    if (extracted) {
      params = extracted.replace(/\s+/g, ' ').replace(/\(\s+/g, '(').replace(/\s+\)/g, ')');
    }
  }
  const retShape = extractStaticReturnObjectShape(codeMasked);
  return retShape ? `${params} => ${retShape}` : params;
}

function describeJsonShape(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) {
    const elemKinds = [...new Set(value.map((v) => (v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v)))].sort();
    return `array<${elemKinds.join('|') || 'empty'}>`;
  }
  if (isPlainObject(value)) {
    const keys = Object.keys(value).sort();
    return `object:{${keys.join(',')}}`;
  }
  return typeof value;
}

/**
 * Extracts exported symbol descriptors from a JS/TS or JSON file deterministically with zero external dependencies.
 */
export function extractExportedSymbols(relPath: string, content: string): readonly ExportedSymbolDescriptor[] {
  const ext = getExtension(relPath);
  if (ext === '.json') {
    let parsed: unknown;
    try {
      parsed = JSON.parse(content);
    } catch {
      return [];
    }
    if (!isPlainObject(parsed)) return [];
    const lines = content.split(/\r?\n/);
    const out: ExportedSymbolDescriptor[] = [];
    for (const key of Object.keys(parsed).sort()) {
      const val = parsed[key];
      const needle = `"${key}"`;
      let lineNo = 1;
      for (let i = 0; i < lines.length; i++) {
        if (lines[i]!.includes(needle)) {
          lineNo = i + 1;
          break;
        }
      }
      out.push({
        name: key,
        kind: 'json-key',
        signature: describeJsonShape(val),
        bodySha256: sha256Hex(JSON.stringify(val)),
        startLine: lineNo,
        endLine: lineNo,
      });
    }
    return out;
  }

  if (!ECMASCRIPT_EXTENSIONS.has(ext)) {
    const polyDriver = findPolyglotDriver(ext);
    return polyDriver ? polyDriver.extractExportedSymbols(relPath, content) : [];
  }

  const units = segmentEcmaScriptUnits(content);
  const out: ExportedSymbolDescriptor[] = [];

  for (const unit of units) {
    if (!unit.exported || !unit.symbolName || !unit.declKind) continue;
    const masked = stripCommentsAndStrings(unit.normalizedText);
    let kind = unit.declKind;
    let signature = '';

    if (kind === 'function') {
      signature = extractFunctionSignature(masked, unit.normalizedText);
    } else if (kind === 'variable') {
      // Detect arrow / function expression exports (`export const foo = (a, b) => ...`)
      const eqIdx = masked.indexOf('=');
      const rhsMasked = eqIdx >= 0 ? masked.slice(eqIdx + 1).trimStart() : '';
      const rhsRaw = eqIdx >= 0 ? unit.normalizedText.slice(eqIdx + 1).trimStart() : '';
      if (/^(?:async\s+)?(?:\(|[A-Za-z_$][A-Za-z0-9_$]*\s*=>|function\b)/.test(rhsMasked)) {
        kind = 'function';
        signature = extractFunctionSignature(rhsMasked, rhsRaw);
      } else if (rhsMasked.startsWith('{')) {
        const obj = extractBalanced(rhsMasked, 0, '{', '}');
        const keys = obj ? extractTopLevelObjectKeys(obj) : undefined;
        signature = keys ? `object:{${keys.join(',')}}` : 'variable';
      } else {
        signature = 'variable';
      }
    } else if (kind === 'class') {
      const braceIdx = masked.indexOf('{');
      const body = braceIdx >= 0 ? masked.slice(braceIdx + 1) : '';
      const methods: string[] = [];
      const mRe = /^\s*(?:public\s+|async\s+|static\s+|get\s+|set\s+)*([A-Za-z_$][A-Za-z0-9_$]*)\s*\(([^)]*)\)/gm;
      let mm: RegExpExecArray | null;
      while ((mm = mRe.exec(body)) !== null) {
        const mName = mm[1]!;
        if (mName === 'if' || mName === 'for' || mName === 'while' || mName === 'switch' || mName === 'catch') continue;
        methods.push(`${mName}(${mm[2]!.replace(/\s+/g, ' ').trim()})`);
      }
      signature = `class:{${[...new Set(methods)].sort().join(';')}}`;
    } else if (kind === 'interface' || kind === 'type' || kind === 'enum') {
      signature = unit.normalizedText.replace(/\s+/g, ' ').trim();
    } else {
      signature = 'default';
    }

    out.push({
      name: unit.symbolName,
      kind,
      signature,
      bodySha256: sha256Hex(unit.normalizedText.replace(/\s+/g, ' ').trim()),
      startLine: unit.startLine,
      endLine: unit.endLine,
    });
  }

  return out;
}

/**
 * Computes exported symbol surface differences between two versions of a file.
 */
export function diffExportedSymbols(
  relPath: string,
  baseContent: string,
  nextContent: string
): readonly SymbolDiffEntry[] {
  const before = extractExportedSymbols(relPath, baseContent);
  const after = extractExportedSymbols(relPath, nextContent);
  const beforeMap = new Map<string, ExportedSymbolDescriptor>(before.map((s) => [s.name, s]));
  const afterMap = new Map<string, ExportedSymbolDescriptor>(after.map((s) => [s.name, s]));

  const diffs: SymbolDiffEntry[] = [];
  const allNames = [...new Set([...beforeMap.keys(), ...afterMap.keys()])].sort();

  for (const name of allNames) {
    const b = beforeMap.get(name);
    const a = afterMap.get(name);
    if (!b && a) {
      diffs.push({
        path: relPath,
        name,
        kind: a.kind,
        change: 'added',
        afterSignature: a.signature,
      });
    } else if (b && !a) {
      diffs.push({
        path: relPath,
        name,
        kind: b.kind,
        change: 'removed',
        beforeSignature: b.signature,
      });
    } else if (b && a) {
      if (b.signature !== a.signature || b.kind !== a.kind) {
        diffs.push({
          path: relPath,
          name,
          kind: a.kind,
          change: 'signature_changed',
          beforeSignature: b.signature,
          afterSignature: a.signature,
        });
      } else if (b.bodySha256 !== a.bodySha256) {
        diffs.push({
          path: relPath,
          name,
          kind: a.kind,
          change: 'body_changed',
          beforeSignature: b.signature,
          afterSignature: a.signature,
        });
      }
    }
  }

  return diffs;
}

function isPureAdditiveImportChange(beforeImports: readonly TopLevelUnit[], afterImports: readonly TopLevelUnit[]): boolean {
  const afterByKey = new Map<string, TopLevelUnit>();
  for (const imp of afterImports) {
    afterByKey.set(imp.key, imp);
  }
  for (const prev of beforeImports) {
    const next = afterByKey.get(prev.key);
    if (!next) return false; // deleted an existing import
    if (prev.normalizedText === next.normalizedText) continue;
    const p = prev.importInfo;
    const n = next.importInfo;
    if (!p || !n) return false;
    if (p.isTypeOnly !== n.isTypeOnly || p.sideEffectOnly !== n.sideEffectOnly) return false;
    if (p.defaultImport !== undefined && p.defaultImport !== n.defaultImport) return false;
    if (p.namespaceImport !== undefined && p.namespaceImport !== n.namespaceImport) return false;
    const nextNamed = new Set(n.namedImports);
    for (const spec of p.namedImports) {
      if (!nextNamed.has(spec)) return false; // removed an existing named specifier
    }
  }
  return true;
}

/**
 * Verifies that every mutation between `beforeText` and `afterText` in `relPath` falls strictly
 * within the leased `allowedSymbols` set (fail-closed on deletions, unsupported file extensions,
 * non-exported helper/top-level edits, and destructive import rewrites).
 */
export function checkSymbolWriteScope(
  relPath: string,
  beforeText: string,
  afterText: string,
  allowedSymbols: ReadonlySet<string>,
  options: { readonly deleted?: boolean } = {}
): readonly string[] {
  if (options.deleted) {
    return [`${relPath}#<deleted>`];
  }
  if (beforeText === afterText) {
    return [];
  }
  const ext = getExtension(relPath);
  if (ext === '.json') {
    let beforeObj: unknown;
    let afterObj: unknown;
    try {
      beforeObj = beforeText.trim().length > 0 ? JSON.parse(beforeText) : {};
      afterObj = JSON.parse(afterText);
    } catch {
      return [`${relPath}#<invalid-json>`];
    }
    if (!isPlainObject(beforeObj) || !isPlainObject(afterObj)) {
      return [`${relPath}#<invalid-json>`];
    }
    const violations: string[] = [];
    const allKeys = [...new Set([...Object.keys(beforeObj), ...Object.keys(afterObj)])].sort();
    for (const k of allKeys) {
      if (!deepEqual(beforeObj[k], afterObj[k]) && !allowedSymbols.has(k)) {
        violations.push(`${relPath}#${k}`);
      }
    }
    return violations;
  }

  if (!ECMASCRIPT_EXTENSIONS.has(ext)) {
    const polyDriver = findPolyglotDriver(ext);
    if (polyDriver) {
      return polyDriver.checkSymbolWriteScope(relPath, beforeText, afterText, allowedSymbols);
    }
    return [`${relPath}#<unsupported-language>`];
  }

  const beforeUnits = segmentEcmaScriptUnits(beforeText);
  const afterUnits = segmentEcmaScriptUnits(afterText);
  const violations: string[] = [];

  const beforeDecls = new Map<string, TopLevelUnit>();
  const afterDecls = new Map<string, TopLevelUnit>();
  const beforeStmts: string[] = [];
  const afterStmts: string[] = [];
  const beforeImports: TopLevelUnit[] = [];
  const afterImports: TopLevelUnit[] = [];

  for (const u of beforeUnits) {
    if (u.unitKind === 'decl' && u.symbolName) beforeDecls.set(u.symbolName, u);
    else if (u.unitKind === 'import') beforeImports.push(u);
    else beforeStmts.push(u.normalizedText);
  }
  for (const u of afterUnits) {
    if (u.unitKind === 'decl' && u.symbolName) afterDecls.set(u.symbolName, u);
    else if (u.unitKind === 'import') afterImports.push(u);
    else afterStmts.push(u.normalizedText);
  }

  const allDeclNames = [...new Set([...beforeDecls.keys(), ...afterDecls.keys()])].sort();
  let allowedDeclChanged = false;
  for (const name of allDeclNames) {
    const b = beforeDecls.get(name);
    const a = afterDecls.get(name);
    const changed = !b || !a || b.normalizedText !== a.normalizedText;
    if (!changed) continue;
    if (allowedSymbols.has(name)) {
      allowedDeclChanged = true;
    } else {
      violations.push(`${relPath}#${name}`);
    }
  }

  const stmtsChanged =
    beforeStmts.length !== afterStmts.length ||
    beforeStmts.some((s, idx) => s !== afterStmts[idx]);
  if (stmtsChanged) {
    violations.push(`${relPath}#<top-level>`);
  }

  const importsChanged =
    beforeImports.length !== afterImports.length ||
    beforeImports.some((imp, idx) => imp.normalizedText !== afterImports[idx]?.normalizedText);
  if (importsChanged) {
    if (!isPureAdditiveImportChange(beforeImports, afterImports) || !allowedDeclChanged) {
      violations.push(`${relPath}#<imports>`);
    }
  }

  return [...new Set(violations)].sort();
}
