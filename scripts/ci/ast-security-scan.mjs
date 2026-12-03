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
  'Symbol',
  'BigInt',
  'Date',
  'Error',
  'TypeError',
  'RangeError',
  'SyntaxError',
  'ReferenceError',
  'EvalError',
  'URIError',
  'AggregateError',
  'WeakMap',
  'WeakSet',
  'WeakRef',
  'FinalizationRegistry',
  'ArrayBuffer',
  'SharedArrayBuffer',
  'DataView',
  'Int8Array',
  'Uint8Array',
  'Uint8ClampedArray',
  'Int16Array',
  'Uint16Array',
  'Int32Array',
  'Uint32Array',
  'Float32Array',
  'Float64Array',
  'BigInt64Array',
  'BigUint64Array',
  'Iterator',
  'Proxy',
]);
// Built-in namespace objects (no prototype of their own, but members anyone can overwrite).
const INTRINSIC_NAMESPACES = new Set(['JSON', 'Math', 'Reflect', 'Atomics', 'Intl']);
const isSharedBuiltin = (name) => INTRINSIC_CONSTRUCTORS.has(name) || INTRINSIC_NAMESPACES.has(name);
// Calls that change their first argument's properties or prototype.
const MUTATING_CALLS = {
  Object: new Set(['defineProperty', 'defineProperties', 'setPrototypeOf', 'assign']),
  Reflect: new Set(['defineProperty', 'setPrototypeOf', 'set', 'deleteProperty']),
};
const ASSIGNMENT_OPS = new Set(['=', '+=', '-=', '*=', '/=', '%=', '**=', '<<=', '>>=', '>>>=', '&=', '|=', '^=', '&&=', '||=', '??=', '++', '--']);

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

// Keywords that end no operand (as in source-scan.mjs): `return (f).x` is no call of `return`.
const EXPR_KEYWORDS = new Set([
  'return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'throw', 'case', 'do', 'else',
  'yield', 'await', 'extends', 'default',
]);
const OPENERS = new Set(['(', '[', '{']);
const CLOSERS = new Set([')', ']', '}']);
const EQUALITY = new Set(['===', '!==', '==', '!=']);

/** Index of the "(", "[" or "{" that the closer at T[close] closes, or -1. */
function openerOf(T, close) {
  for (let k = close, depth = 0; k >= 0; k--) {
    if (T[k].type !== 'punct') continue;
    if (CLOSERS.has(T[k].value)) depth++;
    else if (OPENERS.has(T[k].value) && --depth === 0) return k;
  }
  return -1;
}

/** Index of the innermost "(", "[" or "{" still open at T[idx], or -1. */
function enclosingOpener(T, idx) {
  for (let k = idx - 1, depth = 0; k >= 0; k--) {
    if (T[k].type !== 'punct') continue;
    if (CLOSERS.has(T[k].value)) depth++;
    else if (OPENERS.has(T[k].value) && depth-- === 0) return k;
  }
  return -1;
}

/** Index of the closer matching the opener at T[open], or -1. */
function closerOf(T, open) {
  for (let k = open, depth = 0; k < T.length; k++) {
    if (T[k].type !== 'punct') continue;
    if (OPENERS.has(T[k].value)) depth++;
    else if (CLOSERS.has(T[k].value) && --depth === 0) return k;
  }
  return -1;
}

/**
 * Index of the first token of the member chain whose last "." is at T[dot]: `a.b(c)[0]` in
 * `a.b(c)[0].constructor`, `(fn)` in `(fn).constructor`.
 */
function receiverStart(T, dot) {
  let k = dot - 1;
  while (k >= 0) {
    if (isPunct(T[k], ')') || isPunct(T[k], ']')) {
      k = openerOf(T, k);
      if (k < 0) return 0;
      const before = T[k - 1];
      // A call or an index on an operand (`f(x)`, `a[0]`) goes on to that operand; else it is a group.
      if (isDot(before) && isId(T[k - 2])) k -= 2;
      else if ((isId(before) && (before.member === true || !EXPR_KEYWORDS.has(before.value))) || isPunct(before, ')') || isPunct(before, ']')) k -= 1;
      else return k;
      continue;
    }
    if (!isId(T[k]) && !['string', 'template', 'number', 'regex'].includes(T[k]?.type)) return k + 1;
    if (isDot(T[k - 1])) {
      k -= 2;
      continue;
    }
    return k;
  }
  return 0;
}

/**
 * Whether the `.constructor` member at T[i] is only read for its name or compared:
 * `x.constructor.name`, `x.constructor === Object`, `Object !== x.constructor`,
 * `typeof x.constructor`, `y instanceof x.constructor`. Anything else hands the constructor on.
 */
function constructorOnlyInspected(T, i) {
  const next = T[i + 1];
  if (isDot(next) && isId(T[i + 2], 'name')) return true;
  if (next?.type === 'punct' && EQUALITY.has(next.value)) return true;
  const ends = !isPunct(next, '(') && !isDot(next) && !isPunct(next, '[') && next?.type !== 'template' && next?.type !== 'template-part';
  const before = T[receiverStart(T, i - 1) - 1];
  return ends && ((before?.type === 'punct' && EQUALITY.has(before.value)) || isId(before, 'typeof') || isId(before, 'instanceof'));
}

/**
 * The shared built-in that the expression starting at T[idx] names, as `{ label, proto, endIdx }`
 * (endIdx: its last token), or null: a built-in (`JSON`, `Array`), an intrinsic prototype
 * (`Array.prototype`, `globalThis.Object.prototype`, `(Map).prototype`), or an alias of either
 * (`const P = Array.prototype`, `const { prototype: P } = Array`, `const A = Array`).
 */
function sharedBuiltinAt(T, idx, lookup) {
  let first = T[idx];
  let end = idx;
  if (isPunct(first, '(')) {
    const prev = T[idx - 1];
    const call = (isId(prev) && (prev.member === true || !EXPR_KEYWORDS.has(prev.value))) || isPunct(prev, ')') || isPunct(prev, ']');
    if (call || !isId(T[idx + 1]) || !isPunct(T[idx + 2], ')')) return null;
    first = T[idx + 1];
    end = idx + 2;
  } else if (!isId(first) || isDot(T[idx - 1])) {
    return null;
  }
  let cur = lookup(first.value);
  if (!cur) {
    if (GLOBAL_ROOTS.has(first.value)) cur = { kind: 'root' };
    else if (isSharedBuiltin(first.value)) cur = { kind: 'global', name: first.value };
    else return null;
  }
  while (isDot(T[end + 1]) && isId(T[end + 2])) {
    const prop = T[end + 2].value;
    if (cur.kind === 'root') cur = GLOBAL_ROOTS.has(prop) ? { kind: 'root' } : { kind: 'global', name: prop };
    else if (cur.kind === 'global' && prop === 'prototype') cur = { kind: 'member', name: cur.name, prop };
    else break;
    end += 2;
  }
  if (cur.kind === 'global' && isSharedBuiltin(cur.name)) return { label: cur.name, proto: false, endIdx: end };
  if (cur.kind === 'member' && cur.prop === 'prototype' && INTRINSIC_CONSTRUCTORS.has(cur.name)) {
    return { label: `${cur.name}.prototype`, proto: true, endIdx: end };
  }
  return null;
}

/**
 * A prototype the expression starting at T[idx] reads off a value, `Object.getPrototypeOf(x)` or
 * `Reflect.getPrototypeOf(x)` (which may be a shared one: `Object.getPrototypeOf([])`), as
 * `{ label, proto, endIdx }`, or null.
 */
function prototypeOfAt(T, idx, lookup) {
  const getter = resolveTargetExpr(T, idx, lookup);
  if (getter?.kind !== 'member' || getter.prop !== 'getPrototypeOf' || !['Object', 'Reflect'].includes(getter.name)) return null;
  if (!isPunct(T[getter.endIdx + 1], '(')) return null;
  const close = closerOf(T, getter.endIdx + 1);
  return close < 0 ? null : { label: `${getter.name}.getPrototypeOf(…)`, proto: true, endIdx: close };
}

/**
 * The member of the target ending at T[end] that the code writes, as text (`.x`, `[…]`), or null:
 * `T.x = …` (any assignment operator, `++`, `--`), `T[k] = …`, `delete T.x` / `++T.x` (`prefixed`),
 * `T.__defineGetter__(…)` / `T.__defineSetter__(…)`.
 */
function writtenMember(T, end, prefixed) {
  let label;
  let after;
  if (isPunct(T[end + 1], '.') && isId(T[end + 2])) {
    label = `.${T[end + 2].value}`;
    after = end + 3;
  } else if (isPunct(T[end + 1], '[')) {
    const close = closerOf(T, end + 1);
    // Empty brackets are a TypeScript array type (`const a: Uint8Array[] = []`), not a write.
    if (close <= end + 2) return null;
    label = '[…]';
    after = close + 1;
  } else {
    return null;
  }
  if (prefixed || (T[after]?.type === 'punct' && ASSIGNMENT_OPS.has(T[after].value))) return label;
  if ((label === '.__defineGetter__' || label === '.__defineSetter__') && isPunct(T[after], '(')) return label;
  return null;
}

/** Index of the "," or ")" that ends the call argument starting at T[start], or -1. */
function argumentEnd(T, start) {
  for (let k = start, depth = 0; k < T.length; k++) {
    if (T[k].type !== 'punct') continue;
    if (OPENERS.has(T[k].value)) depth++;
    else if (CLOSERS.has(T[k].value)) {
      if (depth === 0) return T[k].value === ')' ? k : -1;
      depth--;
    } else if (depth === 0 && T[k].value === ',') return k;
  }
  return -1;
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
    else if (TRACKED_GLOBALS.has(first.value) || isSharedBuiltin(first.value)) {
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
    // Built-ins and their prototypes are shared by every package in the process, so a change to one
    // reaches them all. The target may be spelled through an alias (`const P = Array.prototype`),
    // `globalThis`, a computed name, `x.__proto__` or `Object.getPrototypeOf(x)`. A package's own
    // objects stay its own: `Object.setPrototypeOf(this, new.target.prototype)` is not reported.
    if (forbidPrototypeMutation) {
      if (
        isId(t) &&
        t.member === true &&
        t.value === '__proto__' &&
        isPunct(folded[i + 1], '=')
      ) {
        flag('prototype-mutation', t.line, '__proto__ assignment');
      }
      // A write into the target: `Array.prototype.x = …`, `JSON.parse = …`, `P[k] = …`, `delete P.x`,
      // `x.__proto__.y = …`, `Object.getPrototypeOf([]).y = …`, and `Array.prototype = …`.
      const prefix = folded[i - 1];
      const prefixed = isId(prefix, 'delete') || isPunct(prefix, '++') || isPunct(prefix, '--');
      const target =
        isId(t, '__proto__') && isDot(prefix)
          ? { label: '__proto__', proto: true, endIdx: i }
          : isId(t) || isPunct(t, '(')
            ? prototypeOfAt(folded, i, lookup) ?? sharedBuiltinAt(folded, i, lookup)
            : null;
      if (target) {
        const member = writtenMember(folded, target.endIdx, prefixed && !isId(t, '__proto__'));
        const after = folded[target.endIdx + 1];
        if (member) {
          flag('prototype-mutation', t.line, `${target.label}${member}`);
        } else if (isId(folded[target.endIdx], 'prototype') && target.endIdx > i && after?.type === 'punct' && ASSIGNMENT_OPS.has(after.value)) {
          // `Array.prototype = …` (an alias name alone, `P = …`, only rebinds the alias)
          flag('prototype-mutation', t.line, `${target.label} = …`);
        }
      }
      // A call that changes its first argument: Object.defineProperty / defineProperties /
      // setPrototypeOf / assign, Reflect.defineProperty / setPrototypeOf / set / deleteProperty.
      if (isId(t) && !isDot(prefix)) {
        const callee = resolveTargetExpr(folded, i, lookup);
        if (callee?.kind === 'member' && MUTATING_CALLS[callee.name]?.has(callee.prop) && isPunct(folded[callee.endIdx + 1], '(')) {
          const start = callee.endIdx + 2;
          const end = argumentEnd(folded, start);
          const arg = prototypeOfAt(folded, start, lookup) ?? sharedBuiltinAt(folded, start, lookup);
          const label =
            arg && arg.endIdx + 1 === end
              ? arg.label
              : end > start + 1 && isId(folded[end - 1], '__proto__') && isDot(folded[end - 2])
                ? '….__proto__'
                : null;
          if (label) flag('prototype-mutation', t.line, `${callee.name}.${callee.prop}(${label}, ...)`);
        }
      }
    }

    // The constructor of any function is the Function constructor (`(() => {}).constructor('code')`,
    // `[].constructor.constructor('code')`), and a token scan cannot tell a function from any other
    // receiver. So where no code may be built at runtime, `.constructor` is only read for its name or
    // compared, in any spelling: `x['constructor']`, `Reflect.get(x, 'constructor')`, destructuring.
    if (forbidModuleLoading) {
      const next = folded[i + 1];
      if (isId(t, 'constructor') && isDot(folded[i - 1]) && !constructorOnlyInspected(folded, i)) {
        flag('dynamic-code', t.line, '.constructor, which can be the Function constructor');
      }
      if (isStaticStr(t) && t.value === 'constructor' && isPunct(folded[i - 1], ',')) {
        const open = enclosingOpener(folded, i);
        const method = folded[open - 1];
        const owner = folded[open - 3];
        if (
          isPunct(folded[open], '(') &&
          isId(method) &&
          ['get', 'getOwnPropertyDescriptor'].includes(method.value) &&
          isDot(folded[open - 2]) &&
          (isId(owner, 'Reflect') || isId(owner, 'Object')) &&
          !isDot(folded[open - 4])
        ) {
          flag('dynamic-code', t.line, `${owner.value}.${method.value}(…, 'constructor')`);
        }
      }
      if (isId(t, 'constructor') && !isDot(folded[i - 1]) && [':', ',', '}', '='].some((v) => isPunct(next, v))) {
        const open = enclosingOpener(folded, i);
        const close = isPunct(folded[open], '{') ? closerOf(folded, open) : -1;
        if (close > 0 && isPunct(folded[skipTypeAnnotation(folded, close + 1)], '=')) {
          flag('dynamic-code', t.line, '{ constructor } destructuring');
        }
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
