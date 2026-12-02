// Lexical scope alias, destructuring, computed-string folding, and prototype-mutation scanner.
// Built directly on `tokenize` from `./source-scan.mjs` (zero external dependencies; typescript@7 compatible).

import { tokenize } from './source-scan.mjs';

// The names of the global object (Node's `global` too, as in source-scan.mjs's GLOBAL_OBJECTS).
const GLOBAL_ROOTS = new Set(['globalThis', 'global', 'window', 'self']);
const TRACKED_GLOBALS = new Set([
  'Date',
  'Math',
  'crypto',
  'performance',
  'process',
  'Function',
  'Reflect',
  'eval',
  'fetch',
  'WebSocket',
  'EventSource',
  'XMLHttpRequest',
  'require',
]);
const NETWORK_GLOBALS = new Set(['fetch', 'WebSocket', 'EventSource', 'XMLHttpRequest']);
const LOADER_MEMBERS = new Set(['getBuiltinModule', 'createRequire']);
const PROCESS_LOADERS = new Set(['binding', '_linkedBinding', 'dlopen']);
const INTRINSIC_CONSTRUCTORS = new Set([
  'Object',
  'Array',
  'String',
  'Number',
  'Boolean',
  'Function',
  'Promise',
  'Map',
  'Set',
  'RegExp',
]);

const isId = (t, v) => t?.type === 'id' && (v === undefined || t.value === v);
const isPunct = (t, v) => t?.type === 'punct' && (v === undefined || t.value === v);
const isDot = (t) => isPunct(t, '.') || isPunct(t, '?.');
const isStaticStr = (t) => t?.type === 'string' || t?.type === 'template';

/**
 * Folds `[ 'a' + 'b' ]` into `.ab` (member access) and strips `globalThis.` prefixes on a token stream.
 */
function foldComputedStrings(rawTokens) {
  const out = [];
  for (let i = 0; i < rawTokens.length; i++) {
    const t = rawTokens[i];
    // Optional chaining `?.[...]` or `[...]` after an identifier / `)` / `]`
    const prev = out[out.length - 1];
    const afterExpr =
      prev &&
      (prev.type === 'id' || (prev.type === 'punct' && (prev.value === ')' || prev.value === ']')));
    const optBracket = isPunct(t, '?.') && isPunct(rawTokens[i + 1], '[');
    const plainBracket = afterExpr && isPunct(t, '[');
    if (optBracket || plainBracket) {
      const openIdx = optBracket ? i + 1 : i;
      let j = openIdx + 1;
      if (isStaticStr(rawTokens[j])) {
        let combined = rawTokens[j].value;
        j++;
        let ok = true;
        while (j < rawTokens.length && !isPunct(rawTokens[j], ']')) {
          if (isPunct(rawTokens[j], '+') && isStaticStr(rawTokens[j + 1])) {
            combined += rawTokens[j + 1].value;
            j += 2;
          } else {
            ok = false;
            break;
          }
        }
        if (ok && isPunct(rawTokens[j], ']')) {
          out.push(
            { type: 'punct', value: '.', line: t.line },
            { type: 'id', value: combined, line: t.line, member: true }
          );
          i = j;
          continue;
        }
      }
    }
    out.push(t);
  }
  return out;
}

function skipTypeAnnotation(tokens, startIdx) {
  let i = startIdx;
  if (!isPunct(tokens[i], ':')) return i;
  i++;
  let depth = 0;
  while (i < tokens.length) {
    const t = tokens[i];
    if (isPunct(t, '(') || isPunct(t, '[') || isPunct(t, '{') || isPunct(t, '<')) depth++;
    else if (isPunct(t, ')') || isPunct(t, ']') || isPunct(t, '}') || isPunct(t, '>')) {
      if (depth === 0) break;
      depth--;
    } else if (depth === 0 && (isPunct(t, '=') || isPunct(t, ';') || isPunct(t, ','))) {
      break;
    }
    i++;
  }
  return i;
}

/**
 * Resolves an expression starting at `idx` (`Date`, `globalThis.Date`, `alias`, `alias.now`) against `lookup`.
 * Returns `{ kind: 'root' } | { kind: 'global', name } | { kind: 'member', name, prop, endIdx } | null`.
 */
function resolveTargetExpr(tokens, idx, lookup) {
  let k = idx;
  // Unwrap simple grouping parens `(Date)`
  while (isPunct(tokens[k], '(') && isId(tokens[k + 1]) && isPunct(tokens[k + 2], ')')) {
    tokens = [
      ...tokens.slice(0, k),
      tokens[k + 1],
      ...tokens.slice(k + 3),
    ];
  }
  const first = tokens[k];
  if (!isId(first) || isDot(tokens[k - 1])) return null;

  let base = lookup(first.value);
  if (!base) {
    if (GLOBAL_ROOTS.has(first.value)) base = { kind: 'root' };
    else if (TRACKED_GLOBALS.has(first.value) || INTRINSIC_CONSTRUCTORS.has(first.value)) {
      base = { kind: 'global', name: first.value };
    } else {
      return null;
    }
  }
  let endIdx = k;
  while (isDot(tokens[endIdx + 1]) && isId(tokens[endIdx + 2])) {
    const prop = tokens[endIdx + 2].value;
    endIdx += 2;
    if (base.kind === 'root') {
      if (GLOBAL_ROOTS.has(prop)) base = { kind: 'root' };
      else base = { kind: 'global', name: prop };
    } else if (base.kind === 'global') {
      base = { kind: 'member', name: base.name, prop };
    } else {
      return null;
    }
  }
  return { ...base, endIdx };
}

/**
 * Scans `code` for alias-evasion of forbidden globals, destructuring evasion, computed string-concat
 * member access, and intrinsic prototype mutation (`Object.prototype.x = ...`, `__proto__ = ...`).
 */
export function scanAstSecurity(code, opts = {}) {
  const {
    forbidModuleLoading = false,
    forbidNetwork = false,
    deterministic = null,
    forbidPrototypeMutation = false,
  } = opts;

  const folded = foldComputedStrings(tokenize(code));
  const findings = [];
  const seen = new Set();
  const flag = (kind, line, what, label) => {
    const key = `${kind}\0${line}\0${label ?? what}`;
    if (!seen.has(key)) {
      seen.add(key);
      findings.push({ kind, line, what, label });
    }
  };

  // Lexical scope stack: each entry maps identifier -> { kind: 'root' | 'global' | 'member', name?, prop? }
  const scopes = [new Map()];
  const currentScope = () => scopes[scopes.length - 1];
  const lookup = (name) => {
    for (let s = scopes.length - 1; s >= 0; s--) {
      if (scopes[s].has(name)) return scopes[s].get(name);
    }
    return undefined;
  };

  const checkResolvedMemberOrGlobal = (resolved, tokenIdx, line, viaAlias) => {
    if (!resolved) return;
    if (resolved.kind === 'global') {
      const gName = resolved.name;
      if (forbidModuleLoading && gName === 'eval') {
        flag('dynamic-code', line, 'eval');
      }
      if (forbidModuleLoading && gName === 'require') {
        flag('module-loading', line, 'require');
      }
      if (forbidModuleLoading && gName === 'Function') {
        const prev = folded[tokenIdx - 1];
        const next = folded[resolved.endIdx + 1];
        if (isId(prev, 'new') || isPunct(next, '(')) {
          flag('dynamic-code', line, isId(prev, 'new') ? 'new Function' : 'Function()');
        }
      }
      if (forbidNetwork && NETWORK_GLOBALS.has(gName)) {
        flag('network', line, gName);
      }
      if (deterministic && viaAlias) {
        for (const d of deterministic) {
          if (d.name !== gName) continue;
          if (d.kind === 'construct' && isId(folded[tokenIdx - 1], 'new')) {
            const after = folded[resolved.endIdx + 1];
            if (!isPunct(after, '(') || isPunct(folded[resolved.endIdx + 2], ')')) {
              flag('determinism', line, `new ${gName}()`, d.label);
            }
          } else if (d.kind === 'call' && !isId(folded[tokenIdx - 1], 'new') && isPunct(folded[resolved.endIdx + 1], '(')) {
            flag('determinism', line, `${gName}()`, d.label);
          }
        }
      }
    } else if (resolved.kind === 'member') {
      const { name, prop } = resolved;
      if (forbidModuleLoading && name === 'process' && LOADER_MEMBERS.has(prop)) {
        flag('module-loading', line, `process.${prop}`);
      }
      if (forbidModuleLoading && name === 'process' && PROCESS_LOADERS.has(prop)) {
        flag('module-loading', line, `process.${prop}`);
      }
      if (deterministic) {
        for (const d of deterministic) {
          if (d.kind === 'member' && d.name === name && d.prop === prop) {
            flag('determinism', line, `${name}.${prop}`, d.label);
          }
        }
      }
    }
  };

  for (let i = 0; i < folded.length; i++) {
    const t = folded[i];

    if (isPunct(t, '{')) {
      scopes.push(new Map());
      continue;
    }
    if (isPunct(t, '}')) {
      if (scopes.length > 1) scopes.pop();
      continue;
    }

    // Prototype mutation checks: `Object.prototype.foo = ...`, `x.__proto__ = ...`, `Object.setPrototypeOf(...)`
    if (forbidPrototypeMutation) {
      if (
        isId(t) &&
        t.member === true &&
        t.value === '__proto__' &&
        isPunct(folded[i + 1], '=')
      ) {
        flag('prototype-mutation', t.line, '__proto__ assignment');
      }
      if (
        isId(t) &&
        INTRINSIC_CONSTRUCTORS.has(t.value) &&
        !isDot(folded[i - 1]) &&
        isDot(folded[i + 1]) &&
        isId(folded[i + 2], 'prototype') &&
        isDot(folded[i + 3]) &&
        isId(folded[i + 4]) &&
        isPunct(folded[i + 5], '=')
      ) {
        flag('prototype-mutation', t.line, `${t.value}.prototype.${folded[i + 4].value}`);
      }
      if (
        isId(t) &&
        (t.value === 'Object' || t.value === 'Reflect') &&
        !isDot(folded[i - 1]) &&
        isDot(folded[i + 1]) &&
        isId(folded[i + 2], 'defineProperty') &&
        isPunct(folded[i + 3], '(') &&
        isId(folded[i + 4]) &&
        INTRINSIC_CONSTRUCTORS.has(folded[i + 4].value) &&
        isDot(folded[i + 5]) &&
        isId(folded[i + 6], 'prototype')
      ) {
        flag('prototype-mutation', t.line, `${t.value}.defineProperty(${folded[i + 4].value}.prototype, ...)`);
      }
    }

    // Track `const` / `let` / `var` simple & destructuring alias declarations
    if (isId(t) && !isDot(folded[i - 1]) && (t.value === 'const' || t.value === 'let' || t.value === 'var')) {
      let cursor = i + 1;
      while (cursor < folded.length) {
        // Case 1: Simple identifier binding `const D = Date` or `const f: any = Date.now`
        if (isId(folded[cursor])) {
          const localName = folded[cursor].value;
          const afterType = skipTypeAnnotation(folded, cursor + 1);
          if (isPunct(folded[afterType], '=')) {
            const rhsIdx = afterType + 1;
            const resolved = resolveTargetExpr(folded, rhsIdx, lookup);
            if (resolved && !isPunct(folded[resolved.endIdx + 1], '(')) {
              const { endIdx: _e, ...binding } = resolved;
              currentScope().set(localName, binding);
              checkResolvedMemberOrGlobal(resolved, rhsIdx, folded[rhsIdx].line, true);
              cursor = resolved.endIdx + 1;
              if (isPunct(folded[cursor], ',')) {
                cursor++;
                continue;
              }
            }
          }
          break;
        }

        // Case 2: Object destructuring `const { now, random: r } = Math`
        if (isPunct(folded[cursor], '{')) {
          const pairs = [];
          let j = cursor + 1;
          let validDestruct = true;
          while (j < folded.length && !isPunct(folded[j], '}')) {
            if (isPunct(folded[j], ',')) {
              j++;
              continue;
            }
            if (!isId(folded[j])) {
              validDestruct = false;
              break;
            }
            const propName = folded[j].value;
            let localName = propName;
            j++;
            if (isPunct(folded[j], ':') && isId(folded[j + 1])) {
              localName = folded[j + 1].value;
              j += 2;
            }
            // Skip optional default `= ...`
            if (isPunct(folded[j], '=')) {
              while (j < folded.length && !isPunct(folded[j], ',') && !isPunct(folded[j], '}')) j++;
            }
            pairs.push({ propName, localName, line: folded[cursor].line });
          }
          if (validDestruct && isPunct(folded[j], '}')) {
            const afterType = skipTypeAnnotation(folded, j + 1);
            if (isPunct(folded[afterType], '=')) {
              const rhsIdx = afterType + 1;
              const resolvedObj = resolveTargetExpr(folded, rhsIdx, lookup);
              if (resolvedObj) {
                for (const p of pairs) {
                  let bound = null;
                  if (resolvedObj.kind === 'root') {
                    bound = GLOBAL_ROOTS.has(p.propName)
                      ? { kind: 'root' }
                      : { kind: 'global', name: p.propName };
                  } else if (resolvedObj.kind === 'global') {
                    bound = { kind: 'member', name: resolvedObj.name, prop: p.propName };
                  }
                  if (bound) {
                    currentScope().set(p.localName, bound);
                    checkResolvedMemberOrGlobal({ ...bound, endIdx: rhsIdx }, rhsIdx, p.line, true);
                  }
                }
              }
            }
          }
          break;
        }
        break;
      }
      continue;
    }

    // Evaluate identifier usages against lexical alias bindings or folded computed-string chains
    if (isId(t) && !isDot(folded[i - 1])) {
      const viaAlias = lookup(t.value) !== undefined;
      const resolved = resolveTargetExpr(folded, i, lookup);
      if (resolved && (viaAlias || resolved.endIdx > i)) {
        checkResolvedMemberOrGlobal(resolved, i, t.line, true);
      }
    }
  }

  return findings;
}
