import { sha256Hex } from '@neusym/sdk';
import { mergeText3Way } from './text-merge.js';
import type {
  ExportedSymbolDescriptor,
  StructuredLanguageDriver,
  StructuredMerge3WayResult,
  StructuredMergeConflict,
  StructuredMergeStrategy,
} from './structured-merge.js';

interface PolyglotUnit {
  readonly key: string;
  readonly unitKind: 'header' | 'import' | 'decl' | 'stmt';
  readonly symbolName?: string;
  readonly exported?: boolean;
  readonly declKind?: ExportedSymbolDescriptor['kind'];
  readonly signature?: string;
  readonly text: string;
  readonly normalizedText: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly importSpecs?: readonly string[];
  /** The source lines between the previous unit and this one (comments, blank lines), kept by a merge. */
  readonly leading?: string;
}

const TRAILING_UNIT_KEY = '\u0000trailing';

/**
 * Gives every unit the source lines between the previous unit and it (comments, docstrings, blank
 * lines, anything the segmenter skipped), so a merge writes them back, and adds the lines after the
 * last unit as a trailing unit. The comparison text includes those lines (blank lines and
 * indentation aside), so a comment edit on one side is a change the merge keeps. Returns
 * `undefined` when the units overlap or run backwards; the caller then merges the text by lines.
 */
function withLeadingTrivia(src: string, units: readonly PolyglotUnit[]): readonly PolyglotUnit[] | undefined {
  const lines = src.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  const normalize = (part: readonly string[]) =>
    part
      .map((l) => l.trim())
      .filter((l) => l.length > 0)
      .join('\n');
  const out: PolyglotUnit[] = [];
  let consumed = 0;
  for (const u of units) {
    if (u.startLine <= consumed || u.endLine < u.startLine || u.endLine > lines.length) return undefined;
    const gap = lines.slice(consumed, u.startLine - 1);
    consumed = u.endLine;
    if (gap.length === 0) {
      out.push(u);
      continue;
    }
    const leading = gap.join('\n');
    const gapNorm = normalize(gap);
    out.push({
      ...u,
      leading,
      text: `${leading}\n${u.text}`,
      normalizedText: gapNorm.length > 0 ? `${gapNorm}\n${u.normalizedText}` : u.normalizedText,
    });
  }
  const tail = lines.slice(consumed);
  const tailNorm = normalize(tail);
  if (tailNorm.length > 0) {
    out.push({
      key: TRAILING_UNIT_KEY,
      unitKind: 'stmt',
      text: tail.join('\n'),
      normalizedText: tailNorm,
      startLine: consumed + 1,
      endLine: lines.length,
    });
  }
  return out;
}

function isPlainObj(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function deepEq(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((v, i) => deepEq(v, b[i]));
  }
  if (isPlainObj(a) && isPlainObj(b)) {
    const ak = Object.keys(a);
    const bk = Object.keys(b);
    if (ak.length !== bk.length) return false;
    return ak.every((k) => Object.prototype.hasOwnProperty.call(b, k) && deepEq(a[k], b[k]));
  }
  return false;
}

function mergeImportSpecSets(
  baseSpecs: readonly string[],
  oursSpecs: readonly string[],
  theirsSpecs: readonly string[]
): readonly string[] {
  const baseSet = new Set(baseSpecs);
  const oursSet = new Set(oursSpecs);
  const theirsSet = new Set(theirsSpecs);
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (s: string) => {
    if (!seen.has(s)) {
      seen.add(s);
      out.push(s);
    }
  };
  for (const b of baseSpecs) {
    if (oursSet.has(b) && theirsSet.has(b)) push(b);
  }
  for (const o of oursSpecs) {
    if (!baseSet.has(o)) push(o);
  }
  for (const t of theirsSpecs) {
    if (!baseSet.has(t)) push(t);
  }
  return out;
}

function mergeSegmentedUnits3Way(
  base: string,
  ours: string,
  theirs: string,
  segment: (src: string) => readonly PolyglotUnit[],
  strategyUsed: StructuredMergeStrategy,
  formatImportUnion?: (specs: readonly string[]) => string
): StructuredMerge3WayResult {
  const baseUnits = withLeadingTrivia(base, segment(base));
  const oursUnits = withLeadingTrivia(ours, segment(ours));
  const theirsUnits = withLeadingTrivia(theirs, segment(theirs));
  if (!baseUnits || !oursUnits || !theirsUnits) return fallbackText(base, ours, theirs);

  const baseKeys = new Set(baseUnits.map((u) => u.key));
  const oursByKey = new Map<string, PolyglotUnit>();
  const theirsByKey = new Map<string, PolyglotUnit>();
  for (const u of oursUnits) {
    if (oursByKey.has(u.key)) return fallbackText(base, ours, theirs);
    oursByKey.set(u.key, u);
  }
  for (const u of theirsUnits) {
    if (theirsByKey.has(u.key)) return fallbackText(base, ours, theirs);
    theirsByKey.set(u.key, u);
  }
  if (baseUnits.length !== baseKeys.size) {
    return fallbackText(base, ours, theirs);
  }

  const baseIdxByKey = new Map<string, number>();
  baseUnits.forEach((u, idx) => baseIdxByKey.set(u.key, idx));

  const collectAdditionsBySlot = (units: readonly PolyglotUnit[]): Map<number, PolyglotUnit[]> => {
    const slots = new Map<number, PolyglotUnit[]>();
    let nextAnchor = 0;
    const pending: PolyglotUnit[] = [];
    for (const u of units) {
      const bIdx = baseIdxByKey.get(u.key);
      if (bIdx !== undefined) {
        if (pending.length > 0) {
          const list = slots.get(bIdx) ?? [];
          list.push(...pending);
          slots.set(bIdx, list);
          pending.length = 0;
        }
        nextAnchor = bIdx + 1;
      } else {
        pending.push(u);
      }
    }
    if (pending.length > 0) {
      const endSlot = baseUnits.length;
      const list = slots.get(endSlot) ?? [];
      list.push(...pending);
      slots.set(endSlot, list);
      void nextAnchor;
    }
    return slots;
  };

  const oursSlots = collectAdditionsBySlot(oursUnits);
  const theirsSlots = collectAdditionsBySlot(theirsUnits);
  const emittedAddedKeys = new Set<string>();
  const mergedUnits: { readonly unitKind: PolyglotUnit['unitKind']; readonly text: string }[] = [];
  const conflicts: StructuredMergeConflict[] = [];

  const emitSlot = (slot: number) => {
    const oAdd = oursSlots.get(slot) ?? [];
    const tAdd = theirsSlots.get(slot) ?? [];
    for (const u of oAdd) {
      if (emittedAddedKeys.has(u.key)) continue;
      const other = theirsByKey.get(u.key);
      if (other && !baseKeys.has(u.key)) {
        emittedAddedKeys.add(u.key);
        if (other.normalizedText === u.normalizedText) {
          mergedUnits.push({ unitKind: u.unitKind, text: u.text });
        } else if (u.unitKind === 'import' && u.importSpecs && other.importSpecs && formatImportUnion) {
          const specs = mergeImportSpecSets([], u.importSpecs, other.importSpecs);
          mergedUnits.push({ unitKind: 'import', text: withLeading(u.leading, formatImportUnion(specs)) });
        } else {
          conflicts.push({
            baseStartLine: slot < baseUnits.length ? baseUnits[slot]!.startLine : Math.max(1, base.split(/\r?\n/).length),
            baseEndLine: slot < baseUnits.length ? baseUnits[slot]!.startLine : Math.max(1, base.split(/\r?\n/).length),
            ours: u.text,
            theirs: other.text,
            entityId: u.key,
            reason: 'add_add_conflict',
          });
        }
      } else {
        emittedAddedKeys.add(u.key);
        mergedUnits.push({ unitKind: u.unitKind, text: u.text });
      }
    }
    for (const u of tAdd) {
      if (emittedAddedKeys.has(u.key)) continue;
      const other = oursByKey.get(u.key);
      if (other && !baseKeys.has(u.key)) {
        emittedAddedKeys.add(u.key);
        if (other.normalizedText === u.normalizedText) {
          mergedUnits.push({ unitKind: u.unitKind, text: u.text });
        } else if (u.unitKind === 'import' && u.importSpecs && other.importSpecs && formatImportUnion) {
          const specs = mergeImportSpecSets([], other.importSpecs, u.importSpecs);
          mergedUnits.push({ unitKind: 'import', text: withLeading(other.leading, formatImportUnion(specs)) });
        } else {
          conflicts.push({
            baseStartLine: slot < baseUnits.length ? baseUnits[slot]!.startLine : Math.max(1, base.split(/\r?\n/).length),
            baseEndLine: slot < baseUnits.length ? baseUnits[slot]!.startLine : Math.max(1, base.split(/\r?\n/).length),
            ours: other.text,
            theirs: u.text,
            entityId: u.key,
            reason: 'add_add_conflict',
          });
        }
      } else {
        emittedAddedKeys.add(u.key);
        mergedUnits.push({ unitKind: u.unitKind, text: u.text });
      }
    }
  };

  for (let i = 0; i < baseUnits.length; i++) {
    emitSlot(i);
    const bUnit = baseUnits[i]!;
    const oUnit = oursByKey.get(bUnit.key);
    const tUnit = theirsByKey.get(bUnit.key);
    if (!oUnit && !tUnit) continue;
    if (!oUnit && tUnit) {
      if (tUnit.normalizedText === bUnit.normalizedText) continue;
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
      if (oUnit.normalizedText === bUnit.normalizedText) continue;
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
    const o = oUnit!;
    const t = tUnit!;
    if (o.normalizedText === t.normalizedText) {
      mergedUnits.push({ unitKind: o.unitKind, text: o.text });
    } else if (o.normalizedText === bUnit.normalizedText) {
      mergedUnits.push({ unitKind: t.unitKind, text: t.text });
    } else if (t.normalizedText === bUnit.normalizedText) {
      mergedUnits.push({ unitKind: o.unitKind, text: o.text });
    } else if (
      bUnit.unitKind === 'import' &&
      bUnit.importSpecs &&
      o.importSpecs &&
      t.importSpecs &&
      formatImportUnion
    ) {
      const specs = mergeImportSpecSets(bUnit.importSpecs, o.importSpecs, t.importSpecs);
      if (specs.length > 0) {
        mergedUnits.push({ unitKind: 'import', text: withLeading(o.leading ?? t.leading, formatImportUnion(specs)) });
      }
    } else {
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

  // Each unit carries the lines that preceded it on its side, so units are joined line by line.
  const outParts = mergedUnits.map((u) => u.text);
  const trailingNewline = base.endsWith('\n') || ours.endsWith('\n') || theirs.endsWith('\n');
  const merged = outParts.join('\n') + (outParts.length > 0 && trailingNewline ? '\n' : '');
  return { ok: true, merged, strategyUsed };
}

function lineBreaksIn(text: string): number {
  let count = 0;
  for (let k = 0; k < text.length; k++) if (text.charCodeAt(k) === 10) count++;
  return count;
}

function withLeading(leading: string | undefined, text: string): string {
  return leading !== undefined ? `${leading}\n${text}` : text;
}

function fallbackText(base: string, ours: string, theirs: string): StructuredMerge3WayResult {
  const fb = mergeText3Way(base, ours, theirs);
  return fb.ok ? { ok: true, merged: fb.merged, strategyUsed: 'text-merge-3way' } : { ok: false, conflicts: fb.conflicts };
}

function extractSymbolsFromUnits(units: readonly PolyglotUnit[]): readonly ExportedSymbolDescriptor[] {
  const out: ExportedSymbolDescriptor[] = [];
  for (const u of units) {
    if (!u.exported || !u.symbolName || !u.declKind) continue;
    out.push({
      name: u.symbolName,
      kind: u.declKind,
      signature: u.signature ?? u.declKind,
      bodySha256: sha256Hex(u.normalizedText),
      startLine: u.startLine,
      endLine: u.endLine,
    });
  }
  return out;
}

function checkUnitsSymbolWriteScope(
  relPath: string,
  beforeUnits: readonly PolyglotUnit[],
  afterUnits: readonly PolyglotUnit[],
  allowedSymbols: ReadonlySet<string>
): readonly string[] {
  const violations: string[] = [];
  const beforeDecls = new Map<string, PolyglotUnit>();
  const afterDecls = new Map<string, PolyglotUnit>();
  const beforeHeadersOrStmts: string[] = [];
  const afterHeadersOrStmts: string[] = [];
  const beforeImportSet = new Set<string>();
  const afterImportSet = new Set<string>();
  let importsMutated = false;

  for (const u of beforeUnits) {
    if (u.unitKind === 'decl' && u.symbolName) beforeDecls.set(u.symbolName, u);
    else if (u.unitKind === 'import') {
      if (u.importSpecs) u.importSpecs.forEach((s) => beforeImportSet.add(s));
      else beforeImportSet.add(u.normalizedText);
    } else beforeHeadersOrStmts.push(u.normalizedText);
  }
  for (const u of afterUnits) {
    if (u.unitKind === 'decl' && u.symbolName) afterDecls.set(u.symbolName, u);
    else if (u.unitKind === 'import') {
      if (u.importSpecs) u.importSpecs.forEach((s) => afterImportSet.add(s));
      else afterImportSet.add(u.normalizedText);
    } else afterHeadersOrStmts.push(u.normalizedText);
  }
  if (beforeImportSet.size !== afterImportSet.size || [...beforeImportSet].some((x) => !afterImportSet.has(x))) {
    importsMutated = true;
  }

  const allNames = [...new Set([...beforeDecls.keys(), ...afterDecls.keys()])].sort();
  let allowedChanged = false;
  for (const name of allNames) {
    const b = beforeDecls.get(name);
    const a = afterDecls.get(name);
    if (!b || !a || b.normalizedText !== a.normalizedText) {
      if (allowedSymbols.has(name)) {
        allowedChanged = true;
      } else {
        violations.push(`${relPath}#${name}`);
      }
    }
  }

  if (
    beforeHeadersOrStmts.length !== afterHeadersOrStmts.length ||
    beforeHeadersOrStmts.some((s, i) => s !== afterHeadersOrStmts[i])
  ) {
    violations.push(`${relPath}#<top-level>`);
  }

  if (importsMutated) {
    const purelyAdditive = [...beforeImportSet].every((x) => afterImportSet.has(x));
    if (!purelyAdditive || !allowedChanged) {
      violations.push(`${relPath}#<imports>`);
    }
  }

  return [...new Set(violations)].sort();
}

function extractParenSig(text: string): string {
  const open = text.indexOf('(');
  if (open < 0) return '()';
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === '(') depth++;
    else if (text[i] === ')') {
      depth--;
      if (depth === 0) {
        return text
          .slice(open, i + 1)
          .replace(/\s+/g, ' ')
          .replace(/\(\s+/g, '(')
          .replace(/\s+\)/g, ')');
      }
    }
  }
  return '()';
}

// ---------------------------------------------------------------------------
// 1. Python (.py) Driver
// ---------------------------------------------------------------------------

function segmentPythonUnits(src: string): readonly PolyglotUnit[] {
  const lines = src.split(/\r?\n/);
  const rawBlocks: { startLine: number; endLine: number; lines: string[] }[] = [];

  let i = 0;
  let bracketDepth = 0;
  let tripleDelim: '"""' | "'''" | undefined;

  const scanLineState = (line: string) => {
    let j = 0;
    while (j < line.length) {
      if (tripleDelim) {
        const idx = line.indexOf(tripleDelim, j);
        if (idx < 0) return;
        tripleDelim = undefined;
        j = idx + 3;
        continue;
      }
      const ch = line[j]!;
      if (ch === '#') return;
      if (line.startsWith('"""', j) || line.startsWith("'''", j)) {
        const d = line.slice(j, j + 3) as '"""' | "'''";
        const closeIdx = line.indexOf(d, j + 3);
        if (closeIdx >= 0) {
          j = closeIdx + 3;
        } else {
          tripleDelim = d;
          return;
        }
        continue;
      }
      if (ch === '"' || ch === "'") {
        const quote = ch;
        j++;
        while (j < line.length) {
          if (line[j] === '\\') j += 2;
          else if (line[j] === quote) {
            j++;
            break;
          } else j++;
        }
        continue;
      }
      if (ch === '(' || ch === '[' || ch === '{') bracketDepth++;
      else if (ch === ')' || ch === ']' || ch === '}') bracketDepth = Math.max(0, bracketDepth - 1);
      j++;
    }
  };

  while (i < lines.length) {
    const line = lines[i]!;
    if (line.trim().length === 0 || /^\s*#/.test(line)) {
      i++;
      continue;
    }
    const blockStart = i;
    const blockLines: string[] = [];
    // Collect any top-level @decorators immediately preceding def/class
    while (i < lines.length && /^@\S/.test(lines[i]!)) {
      blockLines.push(lines[i]!);
      scanLineState(lines[i]!);
      while (i + 1 < lines.length && (tripleDelim !== undefined || bracketDepth > 0)) {
        i++;
        blockLines.push(lines[i]!);
        scanLineState(lines[i]!);
      }
      i++;
    }
    if (i < lines.length) {
      blockLines.push(lines[i]!);
      scanLineState(lines[i]!);
      i++;
      while (i < lines.length) {
        const next = lines[i]!;
        if (tripleDelim !== undefined || bracketDepth > 0) {
          blockLines.push(next);
          scanLineState(next);
          i++;
          continue;
        }
        if (next.trim().length === 0) {
          // Look ahead: if next non-empty line is indented, include blank line inside this def/class block
          let k = i + 1;
          while (k < lines.length && lines[k]!.trim().length === 0) k++;
          if (k < lines.length && /^[ \t]+\S/.test(lines[k]!)) {
            blockLines.push(next);
            i++;
            continue;
          }
          break;
        }
        if (/^[ \t]+/.test(next)) {
          blockLines.push(next);
          scanLineState(next);
          i++;
          continue;
        }
        break;
      }
    }
    while (blockLines.length > 0 && blockLines[blockLines.length - 1]!.trim().length === 0) {
      blockLines.pop();
    }
    if (blockLines.length > 0) {
      rawBlocks.push({
        startLine: blockStart + 1,
        endLine: blockStart + blockLines.length,
        lines: blockLines,
      });
    }
  }

  const units: PolyglotUnit[] = [];
  let stmtSeq = 0;
  for (const b of rawBlocks) {
    const text = b.lines.join('\n');
    const norm = text.replace(/[ \t]+$/gm, '').trim();
    const firstCodeLine = b.lines.find((l) => !l.startsWith('@') && l.trim().length > 0) ?? b.lines[0]!;

    const fromMatch = /^from\s+([A-Za-z0-9_.]+)\s+import\s+\(?([\s\S]+?)\)?$/.exec(norm);
    if (fromMatch) {
      const mod = fromMatch[1]!;
      const specs = fromMatch[2]!
        .split(',')
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
      units.push({
        key: `import:from:${mod}`,
        unitKind: 'import',
        text,
        normalizedText: norm,
        startLine: b.startLine,
        endLine: b.endLine,
        importSpecs: specs.map((s) => `${mod}::${s}`),
      });
      continue;
    }
    if (/^import\s+/.test(firstCodeLine)) {
      const modSpecs = norm
        .replace(/^import\s+/, '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      units.push({
        key: `import:mod:${modSpecs[0] ?? stmtSeq++}`,
        unitKind: 'import',
        text,
        normalizedText: norm,
        startLine: b.startLine,
        endLine: b.endLine,
        importSpecs: modSpecs,
      });
      continue;
    }
    const fnMatch = /^(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/.exec(firstCodeLine);
    if (fnMatch) {
      const name = fnMatch[1]!;
      units.push({
        key: `decl:fn:${name}`,
        unitKind: 'decl',
        symbolName: name,
        exported: !name.startsWith('_'),
        declKind: 'function',
        signature: extractParenSig(firstCodeLine),
        text,
        normalizedText: norm,
        startLine: b.startLine,
        endLine: b.endLine,
      });
      continue;
    }
    const clsMatch = /^class\s+([A-Za-z_][A-Za-z0-9_]*)\b/.exec(firstCodeLine);
    if (clsMatch) {
      const name = clsMatch[1]!;
      units.push({
        key: `decl:class:${name}`,
        unitKind: 'decl',
        symbolName: name,
        exported: !name.startsWith('_'),
        declKind: 'class',
        signature: `class ${name}`,
        text,
        normalizedText: norm,
        startLine: b.startLine,
        endLine: b.endLine,
      });
      continue;
    }
    const varMatch = /^([A-Za-z_][A-Za-z0-9_]*)\s*(?::[^=]+)?=/.exec(firstCodeLine);
    if (varMatch) {
      const name = varMatch[1]!;
      units.push({
        key: `decl:var:${name}`,
        unitKind: 'decl',
        symbolName: name,
        exported: !name.startsWith('_'),
        declKind: 'variable',
        signature: 'variable',
        text,
        normalizedText: norm,
        startLine: b.startLine,
        endLine: b.endLine,
      });
      continue;
    }
    units.push({
      key: `stmt:${++stmtSeq}:${sha256Hex(norm).slice(0, 8)}`,
      unitKind: 'stmt',
      text,
      normalizedText: norm,
      startLine: b.startLine,
      endLine: b.endLine,
    });
  }
  return units;
}

function formatPythonFromImport(specs: readonly string[]): string {
  const first = specs[0] ?? '';
  const sep = first.indexOf('::');
  if (sep > 0) {
    const mod = first.slice(0, sep);
    const names = specs.map((s) => (s.includes('::') ? s.slice(s.indexOf('::') + 2) : s));
    return `from ${mod} import ${names.join(', ')}`;
  }
  return `import ${specs.join(', ')}`;
}

export const PYTHON_LANGUAGE_DRIVER: StructuredLanguageDriver = {
  id: 'python',
  strategyName: 'python-entity-3way',
  extensions: ['.py'],
  extractExportedSymbols(_relPath, content) {
    return extractSymbolsFromUnits(segmentPythonUnits(content));
  },
  merge3Way(base, ours, theirs) {
    return mergeSegmentedUnits3Way(base, ours, theirs, segmentPythonUnits, 'python-entity-3way', formatPythonFromImport);
  },
  checkSymbolWriteScope(relPath, beforeText, afterText, allowedSymbols) {
    return checkUnitsSymbolWriteScope(
      relPath,
      segmentPythonUnits(beforeText),
      segmentPythonUnits(afterText),
      allowedSymbols
    );
  },
};

// ---------------------------------------------------------------------------
// 2. Brace-Balanced Scanner Helper (Go & Rust)
// ---------------------------------------------------------------------------

interface RawSpan {
  readonly text: string;
  readonly startLine: number;
  readonly endLine: number;
}

function splitBraceLanguageItems(src: string, lang: 'go' | 'rust'): readonly RawSpan[] {
  const spans: RawSpan[] = [];
  let line = 1;
  let i = 0;
  const n = src.length;

  const advanceWhitespace = () => {
    while (i < n && /\s/.test(src[i]!)) {
      if (src[i] === '\n') line++;
      i++;
    }
  };

  while (i < n) {
    advanceWhitespace();
    if (i >= n) break;
    // Skip standalone comments between items (unless Rust attribute `#[...]`)
    if (src.startsWith('//', i)) {
      while (i < n && src[i] !== '\n') i++;
      continue;
    }
    if (src.startsWith('/*', i)) {
      i += 2;
      while (i < n && !src.startsWith('*/', i)) {
        if (src[i] === '\n') line++;
        i++;
      }
      i = Math.min(n, i + 2);
      continue;
    }

    const startIdx = i;
    const startLine = line;
    let braceDepth = 0;
    let parenDepth = 0;
    let bracketDepth = 0;
    let sawBraceBody = false;

    while (i < n) {
      const ch = src[i]!;
      if (src.startsWith('//', i)) {
        while (i < n && src[i] !== '\n') i++;
        continue;
      }
      if (src.startsWith('/*', i)) {
        i += 2;
        while (i < n && !src.startsWith('*/', i)) {
          if (src[i] === '\n') line++;
          i++;
        }
        i = Math.min(n, i + 2);
        continue;
      }
      if (lang === 'go' && ch === '`') {
        i++;
        while (i < n && src[i] !== '`') {
          if (src[i] === '\n') line++;
          i++;
        }
        i = Math.min(n, i + 1);
        continue;
      }
      // Rust raw strings (`r"..."`, `r#"..."#`, `br##"..."##`) end only at a quote followed by
      // as many `#` as they opened with; nothing inside is an escape or a delimiter.
      if (lang === 'rust' && (ch === 'r' || (ch === 'b' && src[i + 1] === 'r')) && !/[A-Za-z0-9_]/.test(src[i - 1] ?? '')) {
        let j = i + (ch === 'b' ? 2 : 1);
        let hashes = 0;
        while (src[j] === '#') {
          hashes++;
          j++;
        }
        if (src[j] === '"') {
          const close = `"${'#'.repeat(hashes)}`;
          const end = src.indexOf(close, j + 1);
          const stop = end < 0 ? n : end + close.length;
          for (let k = i; k < stop; k++) if (src[k] === '\n') line++;
          i = stop;
          continue;
        }
      }
      if (ch === '"') {
        i++;
        while (i < n) {
          if (src[i] === '\\') i += 2;
          else if (src[i] === '"') {
            i++;
            break;
          } else {
            if (src[i] === '\n') line++;
            i++;
          }
        }
        continue;
      }
      if (ch === "'") {
        // Rust lifetime `'a` vs char literal `'x'`
        if (lang === 'rust' && /[A-Za-z_]/.test(src[i + 1] ?? '') && src[i + 2] !== "'") {
          i += 2;
          continue;
        }
        i++;
        while (i < n) {
          if (src[i] === '\\') i += 2;
          else if (src[i] === "'") {
            i++;
            break;
          } else {
            if (src[i] === '\n') line++;
            i++;
          }
        }
        continue;
      }
      if (ch === '(') parenDepth++;
      else if (ch === ')') {
        parenDepth = Math.max(0, parenDepth - 1);
        if (lang === 'go' && parenDepth === 0 && braceDepth === 0 && bracketDepth === 0) {
          // Go `import (...)` or `const (...)` / `var (...)` block ends at `)`
          const prefix = src.slice(startIdx, i + 1).trimStart();
          if (/^(?:import|const|var|type)\s*\(/.test(prefix)) {
            i++;
            break;
          }
        }
      } else if (ch === '[') bracketDepth++;
      else if (ch === ']') bracketDepth = Math.max(0, bracketDepth - 1);
      else if (ch === '{') {
        braceDepth++;
        sawBraceBody = true;
      } else if (ch === '}') {
        braceDepth = Math.max(0, braceDepth - 1);
        if (braceDepth === 0 && parenDepth === 0 && bracketDepth === 0 && sawBraceBody) {
          i++;
          break;
        }
      } else if (ch === ';' && braceDepth === 0 && parenDepth === 0 && bracketDepth === 0) {
        i++;
        break;
      } else if (ch === '\n') {
        line++;
        if (
          lang === 'go' &&
          braceDepth === 0 &&
          parenDepth === 0 &&
          bracketDepth === 0 &&
          !sawBraceBody
        ) {
          const soFar = src.slice(startIdx, i).trim();
          if (soFar.length > 0 && !soFar.endsWith(',') && !soFar.endsWith('{') && !soFar.endsWith('(')) {
            i++;
            break;
          }
        }
      }
      i++;
    }

    const raw = src.slice(startIdx, i).trim();
    if (raw.length > 0) {
      // The span ends on its own last line, not on the line a closing newline moved to.
      spans.push({ text: raw, startLine, endLine: startLine + lineBreaksIn(raw) });
    }
  }
  return spans;
}

// ---------------------------------------------------------------------------
// 3. Go (.go) Driver
// ---------------------------------------------------------------------------

function segmentGoUnits(src: string): readonly PolyglotUnit[] {
  const spans = splitBraceLanguageItems(src, 'go');
  const units: PolyglotUnit[] = [];
  const importSpecs: string[] = [];
  let importStart = 0;
  let importEnd = 0;
  let stmtSeq = 0;

  for (const sp of spans) {
    const norm = sp.text.replace(/[ \t]+$/gm, '').trim();
    if (/^package\s+[A-Za-z_][A-Za-z0-9_]*/.test(norm)) {
      units.push({
        key: 'header:package',
        unitKind: 'header',
        text: norm,
        normalizedText: norm,
        startLine: sp.startLine,
        endLine: sp.endLine,
      });
      continue;
    }
    if (/^import\b/.test(norm)) {
      if (importStart === 0) importStart = sp.startLine;
      importEnd = sp.endLine;
      const innerParen = norm.indexOf('(');
      if (innerParen >= 0 && norm.endsWith(')')) {
        const body = norm.slice(innerParen + 1, -1);
        for (const l of body.split(/\r?\n/)) {
          const clean = l.replace(/\/\/.*$/, '').trim();
          if (clean.length > 0) importSpecs.push(clean);
        }
      } else {
        const single = norm.replace(/^import\s+/, '').trim();
        if (single.length > 0) importSpecs.push(single);
      }
      continue;
    }

    const methodMatch = /^func\s*\(\s*(?:[A-Za-z_][A-Za-z0-9_]*\s+)?\*?([A-Za-z_][A-Za-z0-9_]*)(?:\[[^\]]*\])?\s*\)\s*([A-Za-z_][A-Za-z0-9_]*)\s*(?:\[[^\]]*\])?\s*\(/.exec(norm);
    if (methodMatch) {
      const recv = methodMatch[1]!;
      const mName = methodMatch[2]!;
      const sym = `${recv}.${mName}`;
      const openAfterMethod = norm.indexOf(mName) + mName.length;
      units.push({
        key: `decl:method:${sym}`,
        unitKind: 'decl',
        symbolName: sym,
        exported: /^[A-Z]/.test(recv) && /^[A-Z]/.test(mName),
        declKind: 'function',
        signature: extractParenSig(norm.slice(openAfterMethod)),
        text: norm,
        normalizedText: norm,
        startLine: sp.startLine,
        endLine: sp.endLine,
      });
      continue;
    }

    const fnMatch = /^func\s+([A-Za-z_][A-Za-z0-9_]*)\s*(?:\[[^\]]*\])?\s*\(/.exec(norm);
    if (fnMatch) {
      const name = fnMatch[1]!;
      units.push({
        key: `decl:fn:${name}`,
        unitKind: 'decl',
        symbolName: name,
        exported: /^[A-Z]/.test(name),
        declKind: 'function',
        signature: extractParenSig(norm),
        text: norm,
        normalizedText: norm,
        startLine: sp.startLine,
        endLine: sp.endLine,
      });
      continue;
    }

    const typeMatch = /^type\s+([A-Za-z_][A-Za-z0-9_]*)\s+(struct|interface)?/.exec(norm);
    if (typeMatch) {
      const name = typeMatch[1]!;
      const kindWord = typeMatch[2];
      const declKind: ExportedSymbolDescriptor['kind'] =
        kindWord === 'struct' ? 'struct' : kindWord === 'interface' ? 'interface' : 'type';
      units.push({
        key: `decl:type:${name}`,
        unitKind: 'decl',
        symbolName: name,
        exported: /^[A-Z]/.test(name),
        declKind,
        signature: `${declKind} ${name}`,
        text: norm,
        normalizedText: norm,
        startLine: sp.startLine,
        endLine: sp.endLine,
      });
      continue;
    }

    const varMatch = /^(?:const|var)\s+([A-Za-z_][A-Za-z0-9_]*)\b/.exec(norm);
    if (varMatch) {
      const name = varMatch[1]!;
      units.push({
        key: `decl:var:${name}`,
        unitKind: 'decl',
        symbolName: name,
        exported: /^[A-Z]/.test(name),
        declKind: 'variable',
        signature: 'variable',
        text: norm,
        normalizedText: norm,
        startLine: sp.startLine,
        endLine: sp.endLine,
      });
      continue;
    }

    units.push({
      key: `stmt:${++stmtSeq}:${sha256Hex(norm).slice(0, 8)}`,
      unitKind: 'stmt',
      text: norm,
      normalizedText: norm,
      startLine: sp.startLine,
      endLine: sp.endLine,
    });
  }

  if (importSpecs.length > 0) {
    const deduped = [...new Set(importSpecs)];
    const formatted = formatGoImports(deduped);
    const pkgIdx = units.findIndex((u) => u.key === 'header:package');
    const impUnit: PolyglotUnit = {
      key: 'import:block',
      unitKind: 'import',
      text: formatted,
      normalizedText: formatted,
      startLine: importStart || 1,
      endLine: importEnd || 1,
      importSpecs: deduped,
    };
    if (pkgIdx >= 0) {
      units.splice(pkgIdx + 1, 0, impUnit);
    } else {
      units.unshift(impUnit);
    }
  }
  return units;
}

function formatGoImports(specs: readonly string[]): string {
  const unique = [...new Set(specs)];
  if (unique.length === 1) return `import ${unique[0]!}`;
  return `import (\n${unique.map((s) => `\t${s}`).join('\n')}\n)`;
}

export const GO_LANGUAGE_DRIVER: StructuredLanguageDriver = {
  id: 'go',
  strategyName: 'go-entity-3way',
  extensions: ['.go'],
  extractExportedSymbols(_relPath, content) {
    return extractSymbolsFromUnits(segmentGoUnits(content));
  },
  merge3Way(base, ours, theirs) {
    return mergeSegmentedUnits3Way(base, ours, theirs, segmentGoUnits, 'go-entity-3way', formatGoImports);
  },
  checkSymbolWriteScope(relPath, beforeText, afterText, allowedSymbols) {
    return checkUnitsSymbolWriteScope(relPath, segmentGoUnits(beforeText), segmentGoUnits(afterText), allowedSymbols);
  },
};

// ---------------------------------------------------------------------------
// 4. Rust (.rs) Driver
// ---------------------------------------------------------------------------

function stripLeadingRustAttrs(text: string): string {
  let rest = text.trimStart();
  while (rest.startsWith('#[') || rest.startsWith('#![')) {
    const close = rest.indexOf(']');
    if (close < 0) break;
    rest = rest.slice(close + 1).trimStart();
  }
  return rest;
}

function segmentRustUnits(src: string): readonly PolyglotUnit[] {
  const spans = splitBraceLanguageItems(src, 'rust');
  const units: PolyglotUnit[] = [];
  let stmtSeq = 0;

  for (const sp of spans) {
    const norm = sp.text.replace(/[ \t]+$/gm, '').trim();
    const head = stripLeadingRustAttrs(norm);
    const isPub = /^pub(?:\s*\([^)]*\))?\s+/.test(head);
    const withoutPub = head.replace(/^pub(?:\s*\([^)]*\))?\s+/, '');

    if (/^use\s+/.test(withoutPub)) {
      const spec = norm.replace(/\s+/g, ' ');
      units.push({
        key: `import:${spec}`,
        unitKind: 'import',
        text: norm,
        normalizedText: norm,
        startLine: sp.startLine,
        endLine: sp.endLine,
        importSpecs: [spec],
      });
      continue;
    }

    const fnMatch = /^(?:async\s+|const\s+|unsafe\s+)*fn\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(withoutPub);
    if (fnMatch) {
      const name = fnMatch[1]!;
      units.push({
        key: `decl:fn:${name}`,
        unitKind: 'decl',
        symbolName: name,
        exported: isPub,
        declKind: 'function',
        signature: extractParenSig(withoutPub),
        text: norm,
        normalizedText: norm,
        startLine: sp.startLine,
        endLine: sp.endLine,
      });
      continue;
    }

    const kindMatch = /^(struct|enum|trait)\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(withoutPub);
    if (kindMatch) {
      const kw = kindMatch[1] as 'struct' | 'enum' | 'trait';
      const name = kindMatch[2]!;
      units.push({
        key: `decl:${kw}:${name}`,
        unitKind: 'decl',
        symbolName: name,
        exported: isPub,
        declKind: kw,
        signature: `${kw} ${name}`,
        text: norm,
        normalizedText: norm,
        startLine: sp.startLine,
        endLine: sp.endLine,
      });
      continue;
    }

    const implMatch = /^(?:unsafe\s+)?impl(?:\s*<[^>]*>)?\s+([^{]+)\{/.exec(withoutPub);
    if (implMatch) {
      const target = implMatch[1]!.replace(/\s+/g, ' ').trim();
      units.push({
        key: `decl:impl:${target}`,
        unitKind: 'decl',
        symbolName: `impl:${target}`,
        exported: false,
        declKind: 'type',
        signature: `impl ${target}`,
        text: norm,
        normalizedText: norm,
        startLine: sp.startLine,
        endLine: sp.endLine,
      });
      continue;
    }

    const constMatch = /^(const|static|type)\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(withoutPub);
    if (constMatch) {
      const kw = constMatch[1]!;
      const name = constMatch[2]!;
      units.push({
        key: `decl:${kw}:${name}`,
        unitKind: 'decl',
        symbolName: name,
        exported: isPub,
        declKind: kw === 'type' ? 'type' : 'variable',
        signature: kw,
        text: norm,
        normalizedText: norm,
        startLine: sp.startLine,
        endLine: sp.endLine,
      });
      continue;
    }

    units.push({
      key: `stmt:${++stmtSeq}:${sha256Hex(norm).slice(0, 8)}`,
      unitKind: 'stmt',
      text: norm,
      normalizedText: norm,
      startLine: sp.startLine,
      endLine: sp.endLine,
    });
  }
  return units;
}

export const RUST_LANGUAGE_DRIVER: StructuredLanguageDriver = {
  id: 'rust',
  strategyName: 'rust-entity-3way',
  extensions: ['.rs'],
  extractExportedSymbols(_relPath, content) {
    return extractSymbolsFromUnits(segmentRustUnits(content));
  },
  merge3Way(base, ours, theirs) {
    return mergeSegmentedUnits3Way(base, ours, theirs, segmentRustUnits, 'rust-entity-3way');
  },
  checkSymbolWriteScope(relPath, beforeText, afterText, allowedSymbols) {
    return checkUnitsSymbolWriteScope(
      relPath,
      segmentRustUnits(beforeText),
      segmentRustUnits(afterText),
      allowedSymbols
    );
  },
};

// ---------------------------------------------------------------------------
// 5. YAML (.yaml, .yml) Key-Path 3-Way Driver
// ---------------------------------------------------------------------------

function parseYamlScalar(raw: string): unknown {
  const s = raw.trim();
  if (s === '' || s === 'null' || s === '~') return null;
  if (s === 'true') return true;
  if (s === 'false') return false;
  if (s === '[]') return [];
  if (s === '{}') return {};
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1);
  }
  if (/^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/.test(s)) {
    const num = Number(s);
    if (Number.isFinite(num)) return num;
  }
  if (s.startsWith('[') && s.endsWith(']')) {
    const inner = s.slice(1, -1).trim();
    if (inner.length === 0) return [];
    return inner.split(',').map((item) => parseYamlScalar(item));
  }
  return s;
}

function stripYamlComment(line: string): string {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle && line[i - 1] !== '\\') inDouble = !inDouble;
    else if (ch === '#' && !inSingle && !inDouble && (i === 0 || /\s/.test(line[i - 1]!))) {
      return line.slice(0, i);
    }
  }
  return line;
}

/**
 * Splits a YAML document whose top level is a mapping into one unit per top-level key: the key's
 * line and every line up to the next top-level key, less the blank and comment lines that end it
 * (those lead the next key). `undefined` for anything else (document markers, a top-level list or
 * scalar, a line that is no `key:`), so the caller merges by lines.
 */
function segmentYamlTopLevelKeys(src: string): readonly PolyglotUnit[] | undefined {
  const lines = src.split(/\r?\n/);
  const isTrivia = (line: string) => line.trim().length === 0 || /^\s*#/.test(line);
  const starts: { index: number; key: string }[] = [];
  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx]!;
    if (isTrivia(line) || /^\s/.test(line)) continue;
    if (/^(?:---|\.\.\.)(?:\s|$)/.test(line)) return undefined;
    const m = /^("(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[^\s#'"\-?:][^:#]*?)\s*:(?:\s|$)/.exec(line);
    if (!m) return undefined;
    starts.push({ index: idx, key: m[1]!.replace(/^["']|["']$/g, '') });
  }
  const units: PolyglotUnit[] = [];
  for (let k = 0; k < starts.length; k++) {
    const from = starts[k]!.index;
    let to = (k + 1 < starts.length ? starts[k + 1]!.index : lines.length) - 1;
    while (to > from && isTrivia(lines[to]!)) to--;
    const body = lines.slice(from, to + 1);
    const name = starts[k]!.key;
    units.push({
      key: `key:${name}`,
      unitKind: 'decl',
      symbolName: name,
      declKind: 'yaml-key',
      text: body.join('\n'),
      normalizedText: body.map((l) => l.trimEnd()).join('\n'),
      startLine: from + 1,
      endLine: to + 1,
    });
  }
  return units;
}

function hasYamlComment(src: string): boolean {
  return src.split(/\r?\n/).some((line) => stripYamlComment(line) !== line);
}

function parseSimpleYaml(src: string): Record<string, unknown> | undefined {
  const rawLines = src.split(/\r?\n/);
  const items: { indent: number; content: string }[] = [];
  for (const raw of rawLines) {
    if (raw.includes('\t')) return undefined;
    const noComment = stripYamlComment(raw).replace(/\s+$/, '');
    if (noComment.trim().length === 0 || noComment.trim() === '---' || noComment.trim() === '...') continue;
    // Reject YAML anchors/aliases/multiline blocks so we never misparse complex features
    if (/^[ \t]*[&*]/.test(noComment)) return undefined;
    const indent = noComment.length - noComment.trimStart().length;
    items.push({ indent, content: noComment.trimStart() });
  }
  if (items.length === 0) return {};

  let idx = 0;
  const parseNode = (minIndent: number): unknown => {
    if (idx >= items.length) return null;
    const first = items[idx]!;
    if (first.indent < minIndent) return null;

    if (first.content.startsWith('- ') || first.content === '-') {
      const arrIndent = first.indent;
      const arr: unknown[] = [];
      while (idx < items.length && items[idx]!.indent === arrIndent && (items[idx]!.content.startsWith('- ') || items[idx]!.content === '-')) {
        const rest = items[idx]!.content.slice(1).trim();
        idx++;
        if (rest.length === 0) {
          arr.push(parseNode(arrIndent + 1));
        } else {
          arr.push(parseYamlScalar(rest));
        }
      }
      return arr;
    }

    const mapIndent = first.indent;
    const obj: Record<string, unknown> = {};
    while (idx < items.length && items[idx]!.indent === mapIndent) {
      const cur = items[idx]!.content;
      if (cur.startsWith('-')) break;
      const colon = cur.indexOf(':');
      if (colon <= 0) throw new Error('invalid_yaml');
      const rawKey = cur.slice(0, colon).trim().replace(/^['"]|['"]$/g, '');
      const valText = cur.slice(colon + 1).trim();
      if (valText === '|' || valText === '>') throw new Error('unsupported_yaml_block_scalar');
      idx++;
      if (valText.length === 0) {
        if (idx < items.length && items[idx]!.indent > mapIndent) {
          obj[rawKey] = parseNode(mapIndent + 1);
        } else {
          obj[rawKey] = null;
        }
      } else {
        obj[rawKey] = parseYamlScalar(valText);
      }
    }
    return obj;
  };

  try {
    const root = parseNode(0);
    if (idx !== items.length || !isPlainObj(root)) return undefined;
    return root;
  } catch {
    return undefined;
  }
}

function formatYamlScalar(v: unknown): string {
  if (v === null || v === undefined) return 'null';
  if (typeof v === 'boolean' || typeof v === 'number') return String(v);
  if (typeof v === 'string') {
    if (
      v === '' ||
      v === 'true' ||
      v === 'false' ||
      v === 'null' ||
      v === '~' ||
      /^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/.test(v) ||
      /[:#[\]{}&*!|>'"%@`]/.test(v) ||
      /^\s|\s$/.test(v)
    ) {
      return JSON.stringify(v);
    }
    return v;
  }
  return JSON.stringify(v);
}

function serializeYaml(node: unknown, indent = 0): string {
  const pad = ' '.repeat(indent);
  if (Array.isArray(node)) {
    if (node.length === 0) return `${pad}[]`;
    return node
      .map((item) => {
        if (isPlainObj(item) || Array.isArray(item)) {
          return `${pad}-\n${serializeYaml(item, indent + 2)}`;
        }
        return `${pad}- ${formatYamlScalar(item)}`;
      })
      .join('\n');
  }
  if (isPlainObj(node)) {
    const keys = Object.keys(node);
    if (keys.length === 0) return `${pad}{}`;
    return keys
      .map((k) => {
        const val = node[k];
        const safeKey = /^[A-Za-z0-9_.-]+$/.test(k) ? k : JSON.stringify(k);
        if (isPlainObj(val)) {
          return Object.keys(val).length === 0
            ? `${pad}${safeKey}: {}`
            : `${pad}${safeKey}:\n${serializeYaml(val, indent + 2)}`;
        }
        if (Array.isArray(val)) {
          return val.length === 0
            ? `${pad}${safeKey}: []`
            : `${pad}${safeKey}:\n${serializeYaml(val, indent + 2)}`;
        }
        return `${pad}${safeKey}: ${formatYamlScalar(val)}`;
      })
      .join('\n');
  }
  return `${pad}${formatYamlScalar(node)}`;
}

function mergeYamlValues3Way(
  baseVal: unknown,
  oursVal: unknown,
  theirsVal: unknown,
  pointer: string,
  conflicts: StructuredMergeConflict[]
): unknown {
  if (deepEq(oursVal, theirsVal)) return oursVal;
  if (deepEq(oursVal, baseVal)) return theirsVal;
  if (deepEq(theirsVal, baseVal)) return oursVal;

  if (isPlainObj(baseVal) && isPlainObj(oursVal) && isPlainObj(theirsVal)) {
    const out: Record<string, unknown> = {};
    const orderedKeys: string[] = [];
    const seen = new Set<string>();
    for (const src of [Object.keys(baseVal), Object.keys(oursVal), Object.keys(theirsVal)]) {
      for (const k of src) {
        if (!seen.has(k)) {
          seen.add(k);
          orderedKeys.push(k);
        }
      }
    }
    for (const k of orderedKeys) {
      const childPtr = `${pointer}/${k.replace(/~/g, '~0').replace(/\//g, '~1')}`;
      const inB = Object.prototype.hasOwnProperty.call(baseVal, k);
      const inO = Object.prototype.hasOwnProperty.call(oursVal, k);
      const inT = Object.prototype.hasOwnProperty.call(theirsVal, k);
      if (inB && !inO && !inT) continue;
      if (inB && !inO && inT) {
        if (deepEq(theirsVal[k], baseVal[k])) continue;
        conflicts.push({
          baseStartLine: 1,
          baseEndLine: 1,
          ours: '',
          theirs: serializeYaml(theirsVal[k]),
          entityId: childPtr,
          reason: 'yaml_delete_modify_conflict',
        });
        continue;
      }
      if (inB && inO && !inT) {
        if (deepEq(oursVal[k], baseVal[k])) continue;
        conflicts.push({
          baseStartLine: 1,
          baseEndLine: 1,
          ours: serializeYaml(oursVal[k]),
          theirs: '',
          entityId: childPtr,
          reason: 'yaml_delete_modify_conflict',
        });
        continue;
      }
      if (!inB && inO && !inT) {
        out[k] = oursVal[k];
        continue;
      }
      if (!inB && !inO && inT) {
        out[k] = theirsVal[k];
        continue;
      }
      out[k] = mergeYamlValues3Way(inB ? baseVal[k] : undefined, oursVal[k], theirsVal[k], childPtr, conflicts);
    }
    return out;
  }

  if (
    Array.isArray(baseVal) &&
    Array.isArray(oursVal) &&
    Array.isArray(theirsVal) &&
    [...baseVal, ...oursVal, ...theirsVal].every((x) => x === null || typeof x !== 'object')
  ) {
    return mergeImportSpecSets(
      baseVal.map((x) => JSON.stringify(x)),
      oursVal.map((x) => JSON.stringify(x)),
      theirsVal.map((x) => JSON.stringify(x))
    ).map((s) => JSON.parse(s) as unknown);
  }

  conflicts.push({
    baseStartLine: 1,
    baseEndLine: 1,
    ours: serializeYaml(oursVal),
    theirs: serializeYaml(theirsVal),
    entityId: pointer || '#',
    reason: 'yaml_value_conflict',
  });
  return oursVal;
}

export const YAML_LANGUAGE_DRIVER: StructuredLanguageDriver = {
  id: 'yaml',
  strategyName: 'yaml-3way',
  extensions: ['.yaml', '.yml'],
  extractExportedSymbols(_relPath, content) {
    const parsed = parseSimpleYaml(content);
    if (!parsed) return [];
    const lines = content.split(/\r?\n/);
    return Object.keys(parsed)
      .sort()
      .map((key) => {
        const lineIdx = lines.findIndex((l) => l.startsWith(`${key}:`) || l.startsWith(`"${key}":`));
        return {
          name: key,
          kind: 'yaml-key' as const,
          signature: typeof parsed[key],
          bodySha256: sha256Hex(JSON.stringify(parsed[key])),
          startLine: lineIdx >= 0 ? lineIdx + 1 : 1,
          endLine: lineIdx >= 0 ? lineIdx + 1 : 1,
        };
      });
  },
  merge3Way(base, ours, theirs) {
    // The structured merge re-serializes the document, which drops comments. With any comment on
    // any side, merge top-level keys as units instead (comments and layout kept); a document that
    // is not a plain top-level mapping is merged by lines.
    if ([base, ours, theirs].some(hasYamlComment)) {
      if (![base, ours, theirs].every((doc) => segmentYamlTopLevelKeys(doc) !== undefined)) {
        return fallbackText(base, ours, theirs);
      }
      return mergeSegmentedUnits3Way(base, ours, theirs, (doc) => segmentYamlTopLevelKeys(doc) ?? [], 'yaml-3way');
    }
    const bObj = parseSimpleYaml(base);
    const oObj = parseSimpleYaml(ours);
    const tObj = parseSimpleYaml(theirs);
    if (!bObj || !oObj || !tObj) {
      return fallbackText(base, ours, theirs);
    }
    const conflicts: StructuredMergeConflict[] = [];
    const mergedObj = mergeYamlValues3Way(bObj, oObj, tObj, '#', conflicts);
    if (conflicts.length > 0) {
      return { ok: false, conflicts };
    }
    const trailing = base.endsWith('\n') || ours.endsWith('\n') || theirs.endsWith('\n');
    const serialized = serializeYaml(mergedObj);
    return {
      ok: true,
      merged: serialized + (serialized.length > 0 && trailing ? '\n' : ''),
      strategyUsed: 'yaml-3way',
    };
  },
  checkSymbolWriteScope(relPath, beforeText, afterText, allowedSymbols) {
    const bObj = beforeText.trim().length > 0 ? parseSimpleYaml(beforeText) : {};
    const aObj = parseSimpleYaml(afterText);
    if (!bObj || !aObj) return [`${relPath}#<invalid-yaml>`];
    const violations: string[] = [];
    for (const k of [...new Set([...Object.keys(bObj), ...Object.keys(aObj)])].sort()) {
      if (!deepEq(bObj[k], aObj[k]) && !allowedSymbols.has(k)) {
        violations.push(`${relPath}#${k}`);
      }
    }
    return violations;
  },
};

// ---------------------------------------------------------------------------
// 6. SQL (.sql) Statement-Boundary Entity Driver
// ---------------------------------------------------------------------------

function segmentSqlUnits(src: string): readonly PolyglotUnit[] {
  const spans: RawSpan[] = [];
  let i = 0;
  let line = 1;
  const n = src.length;

  while (i < n) {
    while (i < n && /\s/.test(src[i]!)) {
      if (src[i] === '\n') line++;
      i++;
    }
    if (i >= n) break;
    if (src.startsWith('--', i)) {
      while (i < n && src[i] !== '\n') i++;
      continue;
    }
    if (src.startsWith('/*', i)) {
      i += 2;
      while (i < n && !src.startsWith('*/', i)) {
        if (src[i] === '\n') line++;
        i++;
      }
      i = Math.min(n, i + 2);
      continue;
    }

    const startIdx = i;
    const startLine = line;
    while (i < n) {
      const ch = src[i]!;
      if (src.startsWith('--', i)) {
        while (i < n && src[i] !== '\n') i++;
        continue;
      }
      if (src.startsWith('/*', i)) {
        i += 2;
        while (i < n && !src.startsWith('*/', i)) {
          if (src[i] === '\n') line++;
          i++;
        }
        i = Math.min(n, i + 2);
        continue;
      }
      // Postgres dollar quotes: `$$...$$` or `$tag$...$tag$`, closed only by the same tag (`$1`
      // is a parameter, not a quote: a tag cannot start with a digit).
      if (ch === '$' && !/[A-Za-z0-9_]/.test(src[i - 1] ?? '')) {
        const open = /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/.exec(src.slice(i, i + 66));
        if (open) {
          const tag = open[0];
          const end = src.indexOf(tag, i + tag.length);
          const stop = end < 0 ? n : end + tag.length;
          for (let k = i; k < stop; k++) if (src[k] === '\n') line++;
          i = stop;
          continue;
        }
      }
      if (ch === "'" || ch === '"') {
        const q = ch;
        i++;
        while (i < n) {
          if (src[i] === q && src[i + 1] === q) i += 2;
          else if (src[i] === q) {
            i++;
            break;
          } else {
            if (src[i] === '\n') line++;
            i++;
          }
        }
        continue;
      }
      if (ch === ';') {
        i++;
        break;
      }
      if (ch === '\n') line++;
      i++;
    }
    const raw = src.slice(startIdx, i).trim();
    if (raw.length > 0) {
      spans.push({ text: raw.endsWith(';') ? raw : `${raw};`, startLine, endLine: startLine + lineBreaksIn(raw) });
    }
  }

  const units: PolyglotUnit[] = [];
  let stmtSeq = 0;
  const cleanSqlIdent = (raw: string) => raw.replace(/["`[\]]/g, '');

  for (const sp of spans) {
    const norm = sp.text.replace(/[ \t]+$/gm, '').trim();
    const collapsed = norm.replace(/\s+/g, ' ');

    const tableMatch = /^CREATE\s+(?:OR\s+REPLACE\s+)?(?:TEMP(?:ORARY)?\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([A-Za-z0-9_."`[\]]+)/i.exec(collapsed);
    if (tableMatch) {
      const sym = cleanSqlIdent(tableMatch[1]!);
      units.push({
        key: `decl:table:${sym.toLowerCase()}`,
        unitKind: 'decl',
        symbolName: sym,
        exported: true,
        declKind: 'table',
        signature: `TABLE ${sym}`,
        text: norm,
        normalizedText: norm,
        startLine: sp.startLine,
        endLine: sp.endLine,
      });
      continue;
    }

    const idxMatch = /^CREATE\s+(?:UNIQUE\s+)?INDEX\s+(?:CONCURRENTLY\s+)?(?:IF\s+NOT\s+EXISTS\s+)?([A-Za-z0-9_."`[\]]+)/i.exec(collapsed);
    if (idxMatch) {
      const sym = cleanSqlIdent(idxMatch[1]!);
      units.push({
        key: `decl:index:${sym.toLowerCase()}`,
        unitKind: 'decl',
        symbolName: sym,
        exported: true,
        declKind: 'index',
        signature: `INDEX ${sym}`,
        text: norm,
        normalizedText: norm,
        startLine: sp.startLine,
        endLine: sp.endLine,
      });
      continue;
    }

    const objMatch = /^CREATE\s+(?:OR\s+REPLACE\s+)?(VIEW|FUNCTION|PROCEDURE|TYPE)\s+(?:IF\s+NOT\s+EXISTS\s+)?([A-Za-z0-9_."`[\]]+)/i.exec(collapsed);
    if (objMatch) {
      const kw = objMatch[1]!.toUpperCase();
      const sym = cleanSqlIdent(objMatch[2]!);
      units.push({
        key: `decl:${kw.toLowerCase()}:${sym.toLowerCase()}`,
        unitKind: 'decl',
        symbolName: sym,
        exported: true,
        declKind: kw === 'FUNCTION' || kw === 'PROCEDURE' ? 'function' : 'type',
        signature: `${kw} ${sym}`,
        text: norm,
        normalizedText: norm,
        startLine: sp.startLine,
        endLine: sp.endLine,
      });
      continue;
    }

    const alterMatch = /^ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?([A-Za-z0-9_."`[\]]+)/i.exec(collapsed);
    if (alterMatch) {
      const sym = cleanSqlIdent(alterMatch[1]!);
      units.push({
        key: `decl:alter:${sym.toLowerCase()}:${sha256Hex(collapsed.toLowerCase()).slice(0, 10)}`,
        unitKind: 'decl',
        symbolName: sym,
        exported: false,
        declKind: 'table',
        signature: `ALTER TABLE ${sym}`,
        text: norm,
        normalizedText: norm,
        startLine: sp.startLine,
        endLine: sp.endLine,
      });
      continue;
    }

    units.push({
      key: `stmt:${++stmtSeq}:${sha256Hex(collapsed).slice(0, 10)}`,
      unitKind: 'stmt',
      text: norm,
      normalizedText: norm,
      startLine: sp.startLine,
      endLine: sp.endLine,
    });
  }
  return units;
}

export const SQL_LANGUAGE_DRIVER: StructuredLanguageDriver = {
  id: 'sql',
  strategyName: 'sql-entity-3way',
  extensions: ['.sql'],
  extractExportedSymbols(_relPath, content) {
    return extractSymbolsFromUnits(segmentSqlUnits(content));
  },
  merge3Way(base, ours, theirs) {
    return mergeSegmentedUnits3Way(base, ours, theirs, segmentSqlUnits, 'sql-entity-3way');
  },
  checkSymbolWriteScope(relPath, beforeText, afterText, allowedSymbols) {
    return checkUnitsSymbolWriteScope(relPath, segmentSqlUnits(beforeText), segmentSqlUnits(afterText), allowedSymbols);
  },
};

export const BUILTIN_POLYGLOT_DRIVERS: readonly StructuredLanguageDriver[] = Object.freeze([
  PYTHON_LANGUAGE_DRIVER,
  GO_LANGUAGE_DRIVER,
  RUST_LANGUAGE_DRIVER,
  YAML_LANGUAGE_DRIVER,
  SQL_LANGUAGE_DRIVER,
]);

const DRIVER_BY_EXTENSION: ReadonlyMap<string, StructuredLanguageDriver> = new Map(
  BUILTIN_POLYGLOT_DRIVERS.flatMap((d) => d.extensions.map((ext) => [ext.toLowerCase(), d] as const))
);

export function findPolyglotDriver(
  ext: string,
  extraDrivers?: readonly StructuredLanguageDriver[]
): StructuredLanguageDriver | undefined {
  const lower = ext.toLowerCase();
  if (extraDrivers) {
    for (const d of extraDrivers) {
      if (d.extensions.some((e) => e.toLowerCase() === lower)) return d;
    }
  }
  return DRIVER_BY_EXTENSION.get(lower);
}
