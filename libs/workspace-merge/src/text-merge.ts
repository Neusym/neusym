export interface TextMergeConflict {
  /** 1-based starting line number in `base` for the conflicting region. */
  readonly baseStartLine: number;
  /** 1-based inclusive ending line number in `base` (`baseEndLine < baseStartLine` for a pure insertion conflict). */
  readonly baseEndLine: number;
  readonly ours: string;
  readonly theirs: string;
}

export type TextMerge3WayResult =
  | { readonly ok: true; readonly merged: string }
  | { readonly ok: false; readonly conflicts: readonly TextMergeConflict[] };

interface LineEdit {
  readonly baseStart: number;
  readonly baseEnd: number;
  readonly replacement: readonly string[];
}

const MAX_MYERS_DIFF_D = 2048;

function splitLinesKeepEol(text: string): string[] {
  if (text.length === 0) return [];
  const lines: string[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    if (ch === 10) {
      lines.push(text.slice(start, i + 1));
      start = i + 1;
    } else if (ch === 13) {
      if (i + 1 < text.length && text.charCodeAt(i + 1) === 10) i++;
      lines.push(text.slice(start, i + 1));
      start = i + 1;
    }
  }
  if (start < text.length) lines.push(text.slice(start));
  return lines;
}

function diffLineHunks(base: readonly string[], side: readonly string[]): LineEdit[] {
  let prefix = 0;
  const minLen = Math.min(base.length, side.length);
  while (prefix < minLen && base[prefix] === side[prefix]) prefix++;

  let suffix = 0;
  while (
    suffix < base.length - prefix &&
    suffix < side.length - prefix &&
    base[base.length - 1 - suffix] === side[side.length - 1 - suffix]
  ) {
    suffix++;
  }

  const a = base.slice(prefix, base.length - suffix);
  const b = side.slice(prefix, side.length - suffix);
  const n = a.length;
  const m = b.length;
  if (n === 0 && m === 0) return [];
  if (n === 0) return [{ baseStart: prefix, baseEnd: prefix, replacement: b }];
  if (m === 0) return [{ baseStart: prefix, baseEnd: prefix + n, replacement: [] }];

  const maxD = Math.min(n + m, MAX_MYERS_DIFF_D);
  const offset = maxD;
  const v = new Int32Array(2 * maxD + 1);
  const trace: Int32Array[] = [];
  let foundD = -1;

  for (let d = 0; d <= maxD; d++) {
    for (let k = -d; k <= d; k += 2) {
      let x: number;
      if (k === -d || (k !== d && v[offset + k - 1]! < v[offset + k + 1]!)) {
        x = v[offset + k + 1]!;
      } else {
        x = v[offset + k - 1]! + 1;
      }
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      v[offset + k] = x;
      if (x >= n && y >= m) {
        foundD = d;
        break;
      }
    }
    trace.push(v.slice(offset - d, offset + d + 1));
    if (foundD !== -1) break;
  }

  if (foundD === -1) {
    // Fallback when edit distance exceeds MAX_MYERS_DIFF_D: treat middle span as one hunk (fail-closed).
    return [{ baseStart: prefix, baseEnd: prefix + n, replacement: b }];
  }

  type DiffOp = { readonly kind: 'eq' } | { readonly kind: 'del' } | { readonly kind: 'ins'; readonly line: string };
  const revOps: DiffOp[] = [];
  let x = n;
  let y = m;
  for (let step = foundD; step >= 1; step--) {
    const prevV = trace[step - 1]!;
    const prevOff = step - 1;
    const k = x - y;
    let prevK: number;
    if (k === -step || (k !== step && prevV[prevOff + k - 1]! < prevV[prevOff + k + 1]!)) {
      prevK = k + 1;
    } else {
      prevK = k - 1;
    }
    const prevX = prevV[prevOff + prevK]!;
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      revOps.push({ kind: 'eq' });
      x--;
      y--;
    }
    if (x === prevX) {
      revOps.push({ kind: 'ins', line: b[prevY]! });
    } else {
      revOps.push({ kind: 'del' });
    }
    x = prevX;
    y = prevY;
  }
  while (x > 0 && y > 0) {
    revOps.push({ kind: 'eq' });
    x--;
    y--;
  }

  const edits: LineEdit[] = [];
  let baseIdx = prefix;
  let hunkStart: number | undefined;
  let hunkEnd = prefix;
  let hunkRepl: string[] = [];

  const flush = (): void => {
    if (hunkStart !== undefined) {
      edits.push({ baseStart: hunkStart, baseEnd: hunkEnd, replacement: hunkRepl });
      hunkStart = undefined;
      hunkRepl = [];
    }
  };

  for (let i = revOps.length - 1; i >= 0; i--) {
    const op = revOps[i]!;
    if (op.kind === 'eq') {
      flush();
      baseIdx++;
    } else if (op.kind === 'del') {
      if (hunkStart === undefined) hunkStart = baseIdx;
      baseIdx++;
      hunkEnd = baseIdx;
    } else {
      if (hunkStart === undefined) {
        hunkStart = baseIdx;
        hunkEnd = baseIdx;
      }
      hunkRepl.push(op.line);
    }
  }
  flush();
  return edits;
}

function applyClusterEdits(
  baseLines: readonly string[],
  clusterStart: number,
  clusterEnd: number,
  edits: readonly LineEdit[]
): string[] {
  const out: string[] = [];
  let pos = clusterStart;
  for (const edit of edits) {
    for (let k = pos; k < edit.baseStart; k++) out.push(baseLines[k]!);
    out.push(...edit.replacement);
    pos = edit.baseEnd;
  }
  for (let k = pos; k < clusterEnd; k++) out.push(baseLines[k]!);
  return out;
}

/**
 * Pure, deterministic, line-based 3-way text merge (Myers diff3).
 * Cleanly combines non-overlapping edits and identical edits relative to `base`; fails closed
 * with structured line-range conflict details whenever edits overlap or touch adjacent lines with
 * different results.
 */
export function mergeText3Way(base: string, ours: string, theirs: string): TextMerge3WayResult {
  if (ours === theirs) return { ok: true, merged: ours };
  if (ours === base) return { ok: true, merged: theirs };
  if (theirs === base) return { ok: true, merged: ours };

  const baseLines = splitLinesKeepEol(base);
  const oursLines = splitLinesKeepEol(ours);
  const theirsLines = splitLinesKeepEol(theirs);

  const oursEdits = diffLineHunks(baseLines, oursLines);
  const theirsEdits = diffLineHunks(baseLines, theirsLines);

  const merged: string[] = [];
  const conflicts: TextMergeConflict[] = [];
  let basePos = 0;
  let oi = 0;
  let ti = 0;

  while (oi < oursEdits.length || ti < theirsEdits.length) {
    const o = oursEdits[oi];
    const t = theirsEdits[ti];
    if (o !== undefined && (t === undefined || o.baseEnd < t.baseStart)) {
      for (let k = basePos; k < o.baseStart; k++) merged.push(baseLines[k]!);
      merged.push(...o.replacement);
      basePos = o.baseEnd;
      oi++;
      continue;
    }
    if (t !== undefined && (o === undefined || t.baseEnd < o.baseStart)) {
      for (let k = basePos; k < t.baseStart; k++) merged.push(baseLines[k]!);
      merged.push(...t.replacement);
      basePos = t.baseEnd;
      ti++;
      continue;
    }

    const clusterStart = Math.min(o!.baseStart, t!.baseStart);
    let clusterEnd = Math.max(o!.baseEnd, t!.baseEnd);
    const clusterOurs: LineEdit[] = [o!];
    const clusterTheirs: LineEdit[] = [t!];
    oi++;
    ti++;

    let grew = true;
    while (grew) {
      grew = false;
      while (oi < oursEdits.length && oursEdits[oi]!.baseStart <= clusterEnd) {
        const nextO = oursEdits[oi++]!;
        clusterOurs.push(nextO);
        if (nextO.baseEnd > clusterEnd) {
          clusterEnd = nextO.baseEnd;
          grew = true;
        }
      }
      while (ti < theirsEdits.length && theirsEdits[ti]!.baseStart <= clusterEnd) {
        const nextT = theirsEdits[ti++]!;
        clusterTheirs.push(nextT);
        if (nextT.baseEnd > clusterEnd) {
          clusterEnd = nextT.baseEnd;
          grew = true;
        }
      }
    }

    for (let k = basePos; k < clusterStart; k++) merged.push(baseLines[k]!);
    const oursRegion = applyClusterEdits(baseLines, clusterStart, clusterEnd, clusterOurs);
    const theirsRegion = applyClusterEdits(baseLines, clusterStart, clusterEnd, clusterTheirs);
    if (oursRegion.length === theirsRegion.length && oursRegion.every((line, idx) => line === theirsRegion[idx])) {
      merged.push(...oursRegion);
    } else {
      conflicts.push({
        baseStartLine: clusterStart + 1,
        baseEndLine: clusterEnd,
        ours: oursRegion.join(''),
        theirs: theirsRegion.join(''),
      });
    }
    basePos = clusterEnd;
  }

  for (let k = basePos; k < baseLines.length; k++) merged.push(baseLines[k]!);
  if (conflicts.length > 0) {
    return { ok: false, conflicts };
  }
  return { ok: true, merged: merged.join('') };
}
