// Kit source layout guard (kits/README.md "Source Layout Inside a Kit"). It keeps a split kit from
// growing back into one file and keeps the foundation files what they claim to be:
// - src/index.ts stays within `maxIndexLines` (past it, the kit is split into role modules);
// - every other src file stays within `maxFileLines`, or its entry in `allowFileLines`;
// - no src file imports the kit's own src/index.ts (except the ones in `allowIndexImports`);
// - src/types.ts exports no value: it compiles to an empty module.
// Limits come from scripts/boundaries/rules.json `kitLayout`; scripts/ci/check-self-test.mjs pins it.
import { posix } from 'node:path';
import { scanSource } from './source-scan.mjs';

const VALUE_EXPORT = /^[ \t]*export[ \t]+(?:declare[ \t]+)?(?:const|let|var|function|class|enum|async|default)\b|^[ \t]*export[ \t]*\{|^[ \t]*export[ \t]*\*/m;

/**
 * Checks one built kit's src/ files and returns the failure messages.
 * `files`: `{ rel, name, code }` for each file: `rel` from the repository root, `name` from src/.
 */
export function checkKitLayout(files, limits) {
  const out = [];
  const allowLines = limits.allowFileLines ?? {};
  const allowIndex = new Set(limits.allowIndexImports ?? []);
  for (const f of files) {
    const lines = f.code.length === 0 ? 0 : f.code.split('\n').length - (f.code.endsWith('\n') ? 1 : 0);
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
