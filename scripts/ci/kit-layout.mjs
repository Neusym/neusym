// Kit source layout guard (kits/README.md "Source Layout Inside a Kit"). It keeps a split kit from
// growing back into one file and keeps the foundation files what they claim to be:
// - src/index.ts stays within `maxIndexLines` (past it, the kit is split into role modules);
// - every other src file stays within `maxFileLines`, or its entry in `allowFileLines`;
// - no src file imports the kit's own src/index.ts (except the ones in `allowIndexImports`);
// - src/types.ts exports no value: it compiles to an empty module.
// Limits come from scripts/boundaries/rules.json `kitLayout`; scripts/ci/check-self-test.mjs pins it.
//
// checkFileLines is the same ceiling for the other packages it covers (rules.json `sourceLayout`:
// core/* and apps/*): every src file stays within `maxFileLines`, or its entry in `allowFileLines`, and
// an allowance names a file that is there and still over `maxFileLines`.
import { posix } from 'node:path';
import { scanSource } from './source-scan.mjs';

const VALUE_EXPORT = /^[ \t]*export[ \t]+(?:declare[ \t]+)?(?:const|let|var|function|class|enum|async|default)\b|^[ \t]*export[ \t]*\{|^[ \t]*export[ \t]*\*/m;

/**
 * Checks one built kit's src/ files and returns the failure messages.
 * `files`: `{ rel, name, code }` for each file: `rel` from the repository root, `name` from src/.
 */
/** The lines of `code`, not counting the empty one after a final newline. */
function lineCount(code) {
  return code.length === 0 ? 0 : code.split('\n').length - (code.endsWith('\n') ? 1 : 0);
}

/**
 * Checks the src/ files of the packages `limits` covers against their line ceiling and returns the
 * failure messages. `files`: `{ rel, code }` for each file, `rel` from the repository root; all of them
 * at once, so an allowance naming none of them is reported.
 */
export function checkFileLines(files, limits) {
  const out = [];
  const allowLines = limits.allowFileLines ?? {};
  for (const f of files) {
    const lines = lineCount(f.code);
    const allowed = Object.hasOwn(allowLines, f.rel);
    const max = allowed ? allowLines[f.rel] : limits.maxFileLines;
    if (lines > max) out.push(`${f.rel}: ${lines} lines, over ${max}; split it by topic`);
    else if (allowed && lines <= limits.maxFileLines) {
      out.push(`${f.rel}: ${lines} lines, within ${limits.maxFileLines} now; drop its line allowance`);
    }
  }
  const seen = new Set(files.map((f) => f.rel));
  for (const rel of Object.keys(allowLines)) {
    if (!seen.has(rel)) out.push(`${rel}: has a line allowance but is not a src file of a package the ceiling covers; drop the allowance`);
  }
  return out;
}

export function checkKitLayout(files, limits) {
  const out = [];
  const allowLines = limits.allowFileLines ?? {};
  const allowIndex = new Set(limits.allowIndexImports ?? []);
  for (const f of files) {
    const lines = lineCount(f.code);
    if (f.name === 'index.ts') {
      if (lines > limits.maxIndexLines) {
        out.push(`${f.rel}: ${lines} lines, over ${limits.maxIndexLines}; split it into role modules (kits/README.md "Source Layout Inside a Kit")`);
      }
      continue;
    }
    const max = Object.hasOwn(allowLines, f.rel) ? allowLines[f.rel] : limits.maxFileLines;
    if (lines > max) out.push(`${f.rel}: ${lines} lines, over ${max}; split it by topic`);
    if (!allowIndex.has(f.rel)) {
      for (const imp of scanSource(f.code).imports) {
        if (!imp.spec.startsWith('.')) continue;
        if (posix.normalize(posix.join(posix.dirname(f.name), imp.spec)) === 'index.js') {
          out.push(`${f.rel}:${imp.line}: imports the kit's own index.ts; import the module that declares the name`);
        }
      }
    }
    if (f.name === 'types.ts') {
      const m = VALUE_EXPORT.exec(f.code);
      if (m) {
        const line = f.code.slice(0, m.index).split('\n').length;
        out.push(`${f.rel}:${line}: types.ts exports a value; it holds types only (values go in constants.ts)`);
      }
    }
  }
  return out;
}
