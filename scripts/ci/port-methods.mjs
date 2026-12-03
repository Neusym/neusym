// Port-method context check for scripts/ci/run-check.mjs (GATE 3), kept apart so
// scripts/ci/check-self-test.mjs can prove it on fixtures.

/** `match` when the property it matched (`name: (` at source[i]) is typed as a function: `) =>` follows. */
function arrowProperty(source, i, match) {
  if (!match) return null;
  let depth = 0;
  for (let j = i + match[0].length - 1; j < source.length; j++) {
    if (source[j] === '(') depth++;
    else if (source[j] === ')' && --depth === 0) return /^\s*=>/.test(source.slice(j + 1)) ? match : null;
  }
  return null;
}

// Every method of a kit port takes the caller's context first, so it acts for one tenant the kernel
// vouched for. A method without one says why in its doc comment: `@hostSetup` (the host wires it at
// boot) or `@platformScope` (it touches no tenant data).
export function portMethodsWithoutContext(source) {
  const out = [];
  const head = /export\s+interface\s+(\w+Port)\b[^{]*\{/g;
  let h;
  while ((h = head.exec(source)) !== null) {
    let i = h.index + h[0].length;
    let depth = 1;
    let doc = '';
    while (i < source.length && depth > 0) {
      const rest = source.slice(i);
      if (rest.startsWith('/**')) {
        const end = source.indexOf('*/', i);
        doc = source.slice(i, end + 2);
        i = end + 2;
        continue;
      }
      if (rest.startsWith('//')) {
        i = source.indexOf('\n', i);
        continue;
      }
      const ch = source[i];
      if (ch === '{') depth++;
      else if (ch === '}') depth--;
      if (depth === 1) {
        // A method (`m(`, `m?(`, `m<T>(`) or a property typed as a function (`m: (`, `m?: <T>(`
        // followed by `=>`); both are members a caller invokes.
        const member =
          /^\s*(?:readonly\s+)?(\w+)\s*\??\s*(?:<[^>()]*>)?\s*\(/.exec(rest) ??
          arrowProperty(source, i, /^\s*(?:readonly\s+)?(\w+)\s*\??\s*:\s*(?:<[^>()]*>\s*)?\(/.exec(rest));
        if (member && /[;{\n]/.test(source[i - 1] ?? '\n')) {
          // First parameter: up to the first top-level comma or the closing parenthesis.
          let j = i + member[0].length;
          let level = 0;
          let first = '';
          for (; j < source.length; j++) {
            const c = source[j];
            if ('(<[{'.includes(c)) level++;
            else if (')>]}'.includes(c)) {
              if (level === 0) break;
              level--;
            } else if (c === ',' && level === 0) break;
            first += c;
          }
          if (!/^\s*ctx\s*:\s*RuntimeContext\b/.test(first) && !/@hostSetup|@platformScope/.test(doc)) {
            out.push(`${h[1]}.${member[1]}`);
          }
          doc = '';
          // Skip to the end of this member.
          let k = j;
          let lv = 0;
          for (; k < source.length; k++) {
            const c = source[k];
            if ('(<[{'.includes(c)) lv++;
            else if (')>]}'.includes(c)) lv--;
            else if (c === ';' && lv <= 0) break;
          }
          i = k + 1;
          continue;
        }
      }
      i++;
    }
  }
  return out;
}
