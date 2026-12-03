// Source scanner for the boundary checks in run-check.mjs (GATE 4).
//
// typescript@7 ships no JavaScript compiler API, so this is a small tokenizer instead of regexes over
// raw text: it skips comments, reads '…', "…" and template literals (with nested ${…}), regex
// literals and identifiers (decoding \u escapes), so no spacing, comment, quote or escape trick hides
// an import, a module load, a network call, a non-deterministic global or a raw contract literal.
// Every check below reads tokens, never raw text.

import { scanAstSecurity } from './ast-security-scan.mjs';

const EXPR_KEYWORDS = new Set([
  'return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'throw', 'case', 'do', 'else',
  'yield', 'await', 'extends', 'default',
]);
// review #20: what a "(" or "{" opened decides whether a "/" after its closer starts a regex.
const CONTROL_KEYWORDS = new Set(['if', 'while', 'for', 'with']);
const BLOCK_AFTER_KEYWORDS = new Set(['else', 'try', 'finally', 'do']);
const ID_START = /[\p{ID_Start}$_]/u;
const ID_CONTINUE = /[\p{ID_Continue}$\u200C\u200D]/u;
const NUMBER = /(?:0[xX][\da-fA-F_]+|0[oO][0-7_]+|0[bB][01_]+|(?:\d[\d_]*(?:\.[\d_]*)?|\.\d[\d_]*)(?:[eE][+-]?\d[\d_]*)?)n?/y;
const PUNCT = /\?\.(?!\d)|\.\.\.|=>|\+\+|--|>>>=?|<<=?|>>=?|\*\*=?|\?\?=?|&&=?|\|\|=?|[=!]={0,2}|[<>]=?|[-+*%&|^/]=?|[{}()[\];,~?:.@#]/y;
const SIMPLE_ESCAPES = { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', v: '\v' };

/**
 * Splits source into tokens `{ type, value, line }`: `id` (escapes decoded), `punct`, `string`
 * (cooked value), `template` (a whole template literal without substitutions, cooked), `template-part`
 * (one literal part of a template with substitutions), `regex`, `number`. Comments are dropped.
 */
export function tokenize(src) {
  const toks = [];
  const stack = []; // '{' for a brace, '${' for an open template substitution
  const n = src.length;
  let i = 0;
  let line = 1;
  const add = (type, value, ln, extra) => toks.push({ type, value, line: ln, ...extra });
  // review #20: for each open "(" whether it is a control-flow head (if/while/for/with), and for each
  // open "{" whether it is a block statement, so the closer knows what may follow it.
  const parens = [];
  const blocks = [];
  /** Whether a token ends an operand (a value), so a following "/" divides and "++" is postfix. */
  const endsOperand = (t) =>
    t !== undefined &&
    ((t.type === 'id' && (t.member === true || !EXPR_KEYWORDS.has(t.value))) ||
      t.type === 'number' ||
      t.type === 'string' ||
      t.type === 'template' ||
      t.type === 'regex' ||
      (t.type === 'punct' &&
        ((t.value === ')' && !t.closesControl) || t.value === ']' || (t.value === '}' && !t.closesBlock) || t.postfix === true)));
  /**
   * Whether a "{" after `prev` surely opens a statement block (a control-flow body, an else/try/
   * finally/do body, or a block at the start of a statement), after which a "/" starts a regex. A
   * function body is left out: a function expression can be an operand (`function () {} / 2`).
   */
  const opensBlock = (prev) =>
    prev === undefined ||
    (prev.type === 'punct' && (prev.value === ';' || prev.value === '{' || prev.value === '}' || (prev.value === ')' && prev.closesControl === true))) ||
    (prev.type === 'id' && prev.member !== true && BLOCK_AFTER_KEYWORDS.has(prev.value));
  const addPunct = (value, ln) => {
    const prev = toks[toks.length - 1];
    if (value === '(') {
      // A member named like a keyword (`o.if(0)`) is a call, not a control-flow head.
      parens.push(prev?.type === 'id' && prev.member !== true && CONTROL_KEYWORDS.has(prev.value));
      add('punct', value, ln);
    } else if (value === ')') {
      add('punct', value, ln, parens.pop() === true ? { closesControl: true } : undefined);
    } else if (value === '++' || value === '--') {
      add('punct', value, ln, endsOperand(prev) ? { postfix: true } : undefined);
    } else {
      add('punct', value, ln);
    }
  };

  // One escape sequence; j points just after the backslash. Returns [cooked text, next index].
  function escape(j) {
    const e = src[j];
    if (e === undefined) return ['', j];
    if (e === '\n') return line++, ['', j + 1];
    if (e === '\r') return src[j + 1] === '\n' ? (line++, ['', j + 2]) : ['', j + 1];
    if (e === '\u2028' || e === '\u2029') return ['', j + 1];
    if (e in SIMPLE_ESCAPES) return [SIMPLE_ESCAPES[e], j + 1];
    if (e === 'x') {
      const h = /^[\da-fA-F]{2}/.exec(src.slice(j + 1, j + 3));
      return h ? [String.fromCharCode(parseInt(h[0], 16)), j + 3] : ['x', j + 1];
    }
    if (e === 'u') {
      if (src[j + 1] === '{') {
        const close = src.indexOf('}', j + 2);
        const hex = close < 0 ? '' : src.slice(j + 2, close);
        if (/^[\da-fA-F]{1,6}$/.test(hex) && parseInt(hex, 16) <= 0x10ffff) {
          return [String.fromCodePoint(parseInt(hex, 16)), close + 1];
        }
        return ['u', j + 1];
      }
      const h = /^[\da-fA-F]{4}/.exec(src.slice(j + 1, j + 5));
      return h ? [String.fromCharCode(parseInt(h[0], 16)), j + 5] : ['u', j + 1];
    }
    if (e >= '0' && e <= '7') {
      let digits = /^[0-7]{1,3}/.exec(src.slice(j, j + 3))[0];
      if (parseInt(digits, 8) > 255) digits = digits.slice(0, 2);
      return [String.fromCharCode(parseInt(digits, 8)), j + digits.length];
    }
    return [e, j + 1];
  }

  function readString(q) {
    const ln = line;
    let val = '';
    let j = i + 1;
    while (j < n) {
      const c = src[j];
      if (c === q) {
        j++;
        break;
      }
      if (c === '\\') {
        const [s, k] = escape(j + 1);
        val += s;
        j = k;
        continue;
      }
      if (c === '\n') break; // unterminated: the newline goes back to the main loop
      val += c;
      j++;
    }
    i = j;
    add('string', val, ln);
  }

  // i points just after the opening '`' (fresh) or after the '}' that closes a substitution.
  function readTemplate(fresh) {
    const ln = line;
    let val = '';
    while (i < n) {
      const c = src[i];
      if (c === '`') {
        i++;
        add(fresh ? 'template' : 'template-part', val, ln, { opensExpr: false });
        return;
      }
      if (c === '$' && src[i + 1] === '{') {
        i += 2;
        stack.push('${');
        add('template-part', val, ln, { opensExpr: true });
        return;
      }
      if (c === '\\') {
        const [s, k] = escape(i + 1);
        val += s;
        i = k;
        continue;
      }
      if (c === '\n') line++;
      val += c;
      i++;
    }
    add(fresh ? 'template' : 'template-part', val, ln, { opensExpr: false });
  }

  function readIdent() {
    const ln = line;
    let val = '';
    while (i < n) {
      if (src[i] === '\\' && src[i + 1] === 'u') {
        const [s, k] = escape(i + 1);
        val += s;
        i = k;
        continue;
      }
      const ch = String.fromCodePoint(src.codePointAt(i));
      if (!(val === '' ? ID_START : ID_CONTINUE).test(ch)) break;
      val += ch;
      i += ch.length;
    }
    // A name after ".", "?." or "#" is a member, never a keyword: `o.default / 2` divides.
    const prev = toks[toks.length - 1];
    const member = prev?.type === 'punct' && (prev.value === '.' || prev.value === '?.' || prev.value === '#');
    add('id', val, ln, member ? { member: true } : undefined);
  }

  // A '/' starts a regex unless the previous token ends an operand.
  function regexAllowed() {
    const prev = toks[toks.length - 1];
    if (!prev) return true;
    if (prev.type === 'punct') {
      if (prev.value === ')') return prev.closesControl === true; // `if (x) /re/`
      if (prev.value === '}') return prev.closesBlock === true; // `{ ... } /re/` after a block
      if (prev.value === '++' || prev.value === '--') return prev.postfix !== true; // `a++ / b` divides
      return prev.value !== ']';
    }
    if (prev.type === 'id') return prev.member !== true && EXPR_KEYWORDS.has(prev.value);
    if (prev.type === 'template-part') return prev.opensExpr;
    return false;
  }

  function readRegex() {
    let j = i + 1;
    let inClass = false;
    while (j < n) {
      const c = src[j];
      if (c === '\n' || c === '\r') return false;
      if (c === '\\') {
        j += 2;
        continue;
      }
      if (inClass) {
        if (c === ']') inClass = false;
      } else if (c === '[') {
        inClass = true;
      } else if (c === '/') {
        j++;
        while (j < n && /[\w$]/.test(src[j])) j++;
        add('regex', src.slice(i, j), line);
        i = j;
        return true;
      }
      j++;
    }
    return false;
  }

  if (src.startsWith('#!')) while (i < n && src[i] !== '\n') i++;

  while (i < n) {
    const c = src[i];
    if (c === '\n') {
      line++;
      i++;
      continue;
    }
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    if (c === '/' && src[i + 1] === '/') {
      while (i < n && src[i] !== '\n') i++;
      continue;
    }
    if (c === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2);
      const stop = end < 0 ? n : end + 2;
      for (let k = i; k < stop; k++) if (src[k] === '\n') line++;
      i = stop;
      continue;
    }
    if (c === "'" || c === '"') {
      readString(c);
      continue;
    }
    if (c === '`') {
      i++;
      readTemplate(true);
      continue;
    }
    if (c === '{') {
      stack.push('{');
      blocks.push(opensBlock(toks[toks.length - 1]));
      add('punct', '{', line);
      i++;
      continue;
    }
    if (c === '}') {
      i++;
      if (stack.pop() === '${') readTemplate(false);
      else add('punct', '}', line, blocks.pop() === true ? { closesBlock: true } : undefined);
      continue;
    }
    if ((c === '\\' && src[i + 1] === 'u') || ID_START.test(String.fromCodePoint(src.codePointAt(i)))) {
      readIdent();
      continue;
    }
    if ((c >= '0' && c <= '9') || (c === '.' && src[i + 1] >= '0' && src[i + 1] <= '9')) {
      NUMBER.lastIndex = i;
      const m = NUMBER.exec(src);
      add('number', m[0], line);
      i += m[0].length;
      continue;
    }
    if (c === '/' && regexAllowed() && readRegex()) continue;
    PUNCT.lastIndex = i;
    const p = PUNCT.exec(src);
    if (p) {
      addPunct(p[0], line);
      i += p[0].length;
    } else {
      i++;
    }
  }
  return toks;
}

// ---------------------------------------------------------------------------------------------------
// Normalized token stream: obj['x'] reads as obj.x, and globalThis.x / window.x / self.x / global.x
// read as a bare x, so `globalThis['fetch']` is the same token as `fetch`.
// ---------------------------------------------------------------------------------------------------
const GLOBAL_OBJECTS = new Set(['globalThis', 'global', 'window', 'self']);
const isPunct = (t, v) => t?.type === 'punct' && t.value === v;
const isId = (t, v) => t?.type === 'id' && (v === undefined || t.value === v);
const isStaticString = (t) => t?.type === 'string' || t?.type === 'template';
const isDot = (t) => isPunct(t, '.') || isPunct(t, '?.');
const isMemberName = (prev) => isDot(prev) || isPunct(prev, '#');
// A ")" closing a control-flow head (`if (x) [...]`) ends no operand: what follows starts a statement.
const endsOperand = (t) =>
  (t?.type === 'id' && (t.member === true || !EXPR_KEYWORDS.has(t.value))) ||
  (isPunct(t, ')') && t.closesControl !== true) ||
  isPunct(t, ']') ||
  isStaticString(t);

function normalize(raw) {
  const out = [];
  // The string in obj['x'] becomes the member name x (and is marked, so it is not also read as a string).
  const nameFrom = (str) => {
    str.memberName = true;
    return { type: 'id', value: str.value, line: str.line, member: true };
  };
  const computedAt = (j) => isPunct(raw[j], '[') && isStaticString(raw[j + 1]) && isPunct(raw[j + 2], ']');
  for (let k = 0; k < raw.length; k++) {
    const t = raw[k];
    const prev = out[out.length - 1];
    // globalThis.x, globalThis?.x, globalThis['x'], globalThis?.['x'] -> x
    if (isId(t) && GLOBAL_OBJECTS.has(t.value) && !isMemberName(prev)) {
      const j = isDot(raw[k + 1]) ? k + 2 : k + 1;
      if (j === k + 2 && isId(raw[j])) {
        k = j - 1; // the loop goes on at x, now bare
        continue;
      }
      if (computedAt(j)) {
        out.push(nameFrom(raw[j + 1]));
        k = j + 2;
        continue;
      }
    }
    // obj['x'], obj?.['x'] -> obj.x
    if (computedAt(k) && (isPunct(prev, '?.') || endsOperand(prev))) {
      if (!isPunct(prev, '?.')) out.push({ type: 'punct', value: '.', line: t.line });
      out.push(nameFrom(raw[k + 1]));
      k += 2;
      continue;
    }
    out.push(t);
  }
  return unwrapIndirectMembers(out);
}

// Index of the ")" closing the "(" at T[open], or -1.
function closeParen(T, open) {
  for (let j = open, depth = 0; j < T.length; j++) {
    if (isPunct(T[j], '(')) depth++;
    else if (isPunct(T[j], ')') && --depth === 0) return j;
  }
  return -1;
}

/**
 * The name a grouping `( … )` opened at T[open] evaluates to, and the index of its ")", or null. Its
 * last comma-separated element must be a bare name, `X!`, or `X as T` / `X satisfies T`; a group
 * with commas that is an arrow's parameter list (`(a, b) =>`, `(a, b): T =>`) is none.
 */
function groupedName(T, open) {
  const close = closeParen(T, open);
  if (close < 0) return null;
  let start = open + 1;
  for (let j = open + 1, depth = 0; j < close; j++) {
    if (isPunct(T[j], '(') || isPunct(T[j], '[') || isPunct(T[j], '{')) depth++;
    else if (isPunct(T[j], ')') || isPunct(T[j], ']') || isPunct(T[j], '}')) depth--;
    else if (depth === 0 && isPunct(T[j], ',')) start = j + 1;
  }
  if (start > open + 1 && (isPunct(T[close + 1], '=>') || isPunct(T[close + 1], ':'))) return null;
  const name = T[start];
  if (!isId(name) || EXPR_KEYWORDS.has(name.value)) return null;
  const rest = start + 1;
  const plain = rest === close;
  const nonNull = isPunct(T[rest], '!') && rest + 1 === close;
  const asserted = (isId(T[rest], 'as') || isId(T[rest], 'satisfies')) && rest + 1 < close;
  return plain || nonNull || asserted ? { name, close } : null;
}

/**
 * review #25: spellings that reach the same member with other syntax. A grouping (its "(" does not
 * follow an operand, so it is no call) reads as the name it evaluates to, repeatedly: `(X)`, `(X!)`,
 * `(X as T)` and `(0, X)`, so `(Date).now`, `((Math)).random`, `(0, Date).now` and `new (Date)()` are
 * seen. `Reflect.get(X, 'm')` with a static name (and any receiver) reads as `X.m`. Indirection
 * beyond this (aliases, computed names) stays outside what a token scan can see.
 */
function unwrapIndirectMembers(tokens) {
  let out = tokens;
  for (let changed = true; changed; ) {
    changed = false;
    const next = [];
    for (let k = 0; k < out.length; k++) {
      const t = out[k];
      const prev = next[next.length - 1];
      const group = isPunct(t, '(') && !endsOperand(prev) && !isId(prev, 'function') ? groupedName(out, k) : null;
      if (group) {
        next.push(group.name);
        k = group.close;
        changed = true;
        continue;
      }
      const reflectClose =
        isId(t, 'Reflect') &&
        !isMemberName(prev) &&
        isDot(out[k + 1]) &&
        isId(out[k + 2], 'get') &&
        isPunct(out[k + 3], '(') &&
        isId(out[k + 4]) &&
        isPunct(out[k + 5], ',') &&
        isStaticString(out[k + 6])
          ? isPunct(out[k + 7], ')')
            ? k + 7
            : isPunct(out[k + 7], ',')
              ? closeParen(out, k + 3)
              : -1
          : -1;
      if (reflectClose > 0) {
        out[k + 6].memberName = true;
        next.push(out[k + 4], { type: 'punct', value: '.', line: t.line }, { type: 'id', value: out[k + 6].value, line: t.line, member: true });
        k = reflectClose;
        changed = true;
        continue;
      }
      next.push(t);
    }
    out = next;
  }
  return out;
}

const MODIFIERS = new Set(['readonly', 'async', 'get', 'set', 'static', 'public', 'private', 'protected', 'override', 'abstract', 'declare']);

// Index of the token closing the bracket opened at N[open] ('(' or '<'), or -1.
function closeOf(N, open) {
  const weight = N[open].value === '(' ? { '(': 1, ')': -1 } : { '<': 1, '>': -1, '>>': -2, '>>>': -3 };
  for (let j = open, depth = 0; j < N.length; j++) {
    if (N[j].type === 'punct' && N[j].value in weight) depth += weight[N[j].value];
    if (depth <= 0) return j;
  }
  return -1;
}

// A name being declared as a property or method, not a reference to the global:
// `{ fetch: … }`, `fetch?: T`, `fetch(ctx): T`, `async fetch(ctx) {`, `fetch<T>(…): T`.
function isPropertyName(N, k) {
  const prev = N[k - 1];
  const keyed = ['{', ',', ';', '}'].some((v) => isPunct(prev, v)) || (isId(prev) && MODIFIERS.has(prev.value));
  if (!keyed) return false;
  let j = k + 1;
  if (isPunct(N[j], '?')) j++;
  if (isPunct(N[j], ':')) return true;
  if (isPunct(N[j], '<')) j = closeOf(N, j) + 1;
  if (j <= 0 || !isPunct(N[j], '(')) return false;
  const close = closeOf(N, j);
  // At statement level `f(…) {` on one line and `f(…):` are syntax errors, so this is a method.
  return close > 0 && (isPunct(N[close + 1], ':') || (isPunct(N[close + 1], '{') && N[close + 1].line === N[close].line));
}

// Index of the '(' that calls the expression ending at k, or -1: `f(`, `f?.(`.
function callOpen(N, k) {
  if (isPunct(N[k + 1], '(')) return k + 1;
  if (isPunct(N[k + 1], '?.') && isPunct(N[k + 2], '(')) return k + 2;
  return -1;
}

// The first argument of the call opened at N[open], when it is a string or plain template literal.
function staticFirstArg(N, open) {
  if (open < 0) return null;
  const a = N[open + 1];
  return isStaticString(a) && (isPunct(N[open + 2], ')') || isPunct(N[open + 2], ',')) ? a.value : null;
}

/**
 * Parses rules.json `forbiddenGlobalsInDeterministicLayers`:
 *   "A.b"     reading member b of global A, in any spelling (A.b, A?.b, A['b'], globalThis.A.b)
 *   "new A()" constructing A with no arguments (new A, new A(), new globalThis.A(), Reflect.construct(A, []))
 *   "A()"     calling A as a function (A(), A?.(), A.call/apply/bind, Reflect.apply(A, …))
 */
export function parseForbiddenGlobals(list) {
  return list.map((label) => {
    let m;
    if ((m = /^new ([A-Za-z_$][\w$]*)\(\)$/.exec(label))) return { label, kind: 'construct', name: m[1] };
    if ((m = /^([A-Za-z_$][\w$]*)\(\)$/.exec(label))) return { label, kind: 'call', name: m[1] };
    if ((m = /^([A-Za-z_$][\w$]*)\.([A-Za-z_$][\w$]*)$/.exec(label))) return { label, kind: 'member', name: m[1], prop: m[2] };
    throw new Error(`scripts/boundaries/rules.json: cannot read forbidden global "${label}" (write "A.b", "new A()" or "A()")`);
  });
}

// N[k] is the first argument of Reflect.<method>(…).
const reflectArg = (N, k, method) =>
  isPunct(N[k - 1], '(') && isId(N[k - 2], method) && isDot(N[k - 3]) && isId(N[k - 4], 'Reflect') && !isMemberName(N[k - 5]);

// How the bare global at N[k] is called or constructed (with any arguments), or null when it is not:
// new F, F(), F?.(), F.call/apply/bind, Reflect.construct(F, …), Reflect.apply(F, …).
function invocation(N, k) {
  const name = N[k].value;
  if (isId(N[k - 1], 'new') && !isMemberName(N[k - 2])) return `new ${name}`;
  if (callOpen(N, k) >= 0) return `${name}()`;
  if (isDot(N[k + 1]) && ['call', 'apply', 'bind'].some((m) => isId(N[k + 2], m))) return `${name}.${N[k + 2].value}`;
  if (reflectArg(N, k, 'construct')) return `Reflect.construct(${name}, …)`;
  if (reflectArg(N, k, 'apply')) return `Reflect.apply(${name}, …)`;
  return null;
}

function matchDeterminism(N, k, g) {
  const t = N[k];
  const prev = N[k - 1];
  const reflect = (method) => reflectArg(N, k, method);
  if (g.kind === 'member') {
    return isDot(N[k + 1]) && isId(N[k + 2], g.prop) ? `${t.value}.${g.prop}` : null;
  }
  if (g.kind === 'construct') {
    if (isId(prev, 'new') && !isMemberName(N[k - 2])) {
      const after = N[k + 1];
      if (isPunct(after, '(')) return isPunct(N[k + 2], ')') ? `new ${t.value}()` : null;
      if (isDot(after) || isPunct(after, '[') || isPunct(after, '<')) return null;
      return `new ${t.value}`;
    }
    if (reflect('construct') && (isPunct(N[k + 1], ')') || (isPunct(N[k + 1], ',') && isPunct(N[k + 2], '[') && isPunct(N[k + 3], ']')))) {
      return `Reflect.construct(${t.value}, [])`;
    }
    return null;
  }
  // g.kind === 'call'
  if (isId(prev, 'new')) return null;
  if (callOpen(N, k) >= 0) return `${t.value}()`;
  if (isDot(N[k + 1]) && ['call', 'apply', 'bind'].some((m) => isId(N[k + 2], m))) return `${t.value}.${N[k + 2].value}`;
  if (reflect('apply')) return `Reflect.apply(${t.value}, …)`;
  return null;
}

const NETWORK_GLOBALS = new Set(['fetch', 'WebSocket', 'EventSource', 'XMLHttpRequest']);
// A network module named anywhere as a node: string, or loaded under any name.
const NETWORK_NODE_STRING = /^node:(?:http|http2|https|net|tls|dgram|dns)(?:\/|$)/;
const NETWORK_MODULE = /^(?:node:)?(?:http|http2|https|net|tls|dgram|dns)(?:\/|$)|^(?:undici|ws)(?:\/|$)/;
const LOADER_MEMBERS = new Set(['getBuiltinModule', 'createRequire']);
const PROCESS_LOADERS = new Set(['binding', '_linkedBinding', 'dlopen']);

/**
 * Scans one source file. Returns `imports` (every module the file names: static import/export,
 * import(), require(), process.getBuiltinModule(); `{ spec, line, typeOnly, via }`) and `findings`
 * (`{ kind, line, what, label? }`, kind: module-loading | dynamic-code | network | determinism | raw-literal) for the checks
 * switched on in `opts`:
 *   forbidModuleLoading  import(), require, createRequire, process.getBuiltinModule, process.binding/dlopen;
 *                        and code built at runtime: eval, the Function constructor
 *   forbidNetwork        fetch / WebSocket / EventSource / XMLHttpRequest, network modules
 *   deterministic        parsed forbiddenGlobalsInDeterministicLayers (parseForbiddenGlobals)
 *   knownLiterals        Set of port / point / event names that must come from a contract constant
 */
export function scanSource(code, opts = {}) {
  const { forbidModuleLoading = false, forbidNetwork = false, deterministic = null, knownLiterals = null } = opts;
  const raw = tokenize(code);
  const N = normalize(raw);
  const imports = [];
  const findings = [];
  const seen = new Set();
  const flag = (kind, line, what, label) => {
    const key = `${kind}\0${line}\0${what}\0${label}`;
    if (!seen.has(key)) {
      seen.add(key);
      findings.push({ kind, line, what, label });
    }
  };

  for (let k = 0; k < N.length; k++) {
    const t = N[k];
    if (t.type !== 'id') continue;
    const member = isMemberName(N[k - 1]);

    // import … from '…', import '…', import(…), import.meta
    if (t.value === 'import' && !member) {
      const next = N[k + 1];
      if (isPunct(next, '(')) {
        if (forbidModuleLoading) flag('module-loading', t.line, 'import()');
        const spec = staticFirstArg(N, k + 1);
        if (spec !== null) imports.push({ spec, line: t.line, typeOnly: false, via: 'import()' });
      } else if (!isDot(next)) {
        const typeOnly = isId(next, 'type') && !isId(N[k + 2], 'from') && !isPunct(N[k + 2], ',') && !isPunct(N[k + 2], '=');
        let depth = 0;
        for (let j = k + 1; j < N.length; j++) {
          const a = N[j];
          if (isPunct(a, '{')) depth++;
          else if (isPunct(a, '}')) depth--;
          else if (depth > 0) continue;
          else if (isStaticString(a)) {
            imports.push({ spec: a.value, line: a.line, typeOnly, via: 'import' });
            break;
          } else if (!isId(a) && !isPunct(a, '*') && !isPunct(a, ',')) break;
          if (depth < 0) break;
        }
      }
      continue;
    }

    // export * from '…', export * as ns from '…', export { … } from '…', export type { … } from '…'
    if (t.value === 'export' && !member) {
      let j = k + 1;
      const typeOnly = isId(N[j], 'type') && (isPunct(N[j + 1], '{') || isPunct(N[j + 1], '*'));
      if (typeOnly) j++;
      if (isPunct(N[j], '*')) {
        j++;
        if (isId(N[j], 'as')) j += 2;
      } else if (isPunct(N[j], '{')) {
        let depth = 0;
        for (; j < N.length; j++) {
          if (isPunct(N[j], '{')) depth++;
          else if (isPunct(N[j], '}') && --depth === 0) break;
        }
        j++;
      } else {
        continue;
      }
      if (isId(N[j], 'from') && isStaticString(N[j + 1])) {
        imports.push({ spec: N[j + 1].value, line: N[j + 1].line, typeOnly, via: 'export' });
      }
      continue;
    }

    if (t.value === 'require' && !member && !isPropertyName(N, k)) {
      if (forbidModuleLoading) flag('module-loading', t.line, 'require');
      const spec = staticFirstArg(N, callOpen(N, k));
      if (spec !== null) imports.push({ spec, line: t.line, typeOnly: false, via: 'require()' });
    }

    if (LOADER_MEMBERS.has(t.value) && !isPropertyName(N, k)) {
      const what = t.value === 'getBuiltinModule' ? 'process.getBuiltinModule' : 'createRequire';
      if (forbidModuleLoading) flag('module-loading', t.line, what);
      if (t.value === 'getBuiltinModule') {
        const spec = staticFirstArg(N, callOpen(N, k));
        if (spec !== null) {
          const node = spec.startsWith('node:') ? spec : `node:${spec}`;
          imports.push({ spec: node, rawSpec: spec, line: t.line, typeOnly: false, via: 'process.getBuiltinModule()' });
        }
      }
    }

    if (forbidModuleLoading && t.value === 'process' && !member && isDot(N[k + 1]) && isId(N[k + 2]) && PROCESS_LOADERS.has(N[k + 2].value)) {
      flag('module-loading', t.line, `process.${N[k + 2].value}`);
    }

    // eval runs a string as code wherever it is referenced (even aliased); Function only when invoked,
    // since `Function` alone is also a type name.
    if (forbidModuleLoading && !member) {
      if (t.value === 'eval' && !isPropertyName(N, k)) flag('dynamic-code', t.line, 'eval');
      if (t.value === 'Function') {
        const what = invocation(N, k);
        if (what) flag('dynamic-code', t.line, what);
      }
    }

    if (forbidNetwork && NETWORK_GLOBALS.has(t.value) && !member && !isPropertyName(N, k)) {
      flag('network', t.line, t.value);
    }

    if (deterministic && !member) {
      for (const g of deterministic) {
        if (g.name !== t.value) continue;
        const what = matchDeterminism(N, k, g);
        if (what) flag('determinism', t.line, what, g.label);
      }
    }
  }

  if (forbidNetwork) {
    for (const imp of imports) {
      const name = imp.rawSpec ?? imp.spec;
      if (!name.startsWith('node:') && NETWORK_MODULE.test(name)) flag('network', imp.line, `${imp.via} "${name}"`);
    }
  }

  for (const t of raw) {
    if (t.type !== 'string' && t.type !== 'template' && t.type !== 'template-part') continue;
    if (forbidNetwork && NETWORK_NODE_STRING.test(t.value)) flag('network', t.line, `"${t.value}"`);
    // A loader named in a string the normalizer did not already read as a member (Reflect.get(process, '…')).
    if (forbidModuleLoading && LOADER_MEMBERS.has(t.value) && !t.memberName) flag('module-loading', t.line, `"${t.value}"`);
    if (knownLiterals?.has(t.value)) flag('raw-literal', t.line, t.value);
  }

  findings.sort((a, b) => a.line - b.line);
  return { imports, findings };
}

/** True when `spec` matches the layer's allowImports (see scripts/boundaries/rules.json). */
export function isImportAllowed(spec, allowImports, pkgDeps, typeOnly) {
  for (const pat of allowImports) {
    if (pat === spec) return true;
    if (pat === 'contracts/*' && spec.startsWith('@neusym/contract-')) return true;
    if (pat === 'declared:deps' && pkgDeps.has(spec)) return true;
    if (pat.startsWith('declared-type:')) {
      const prefix = pat.slice('declared-type:'.length).replace(/\*$/, '');
      if (spec.startsWith(prefix) && pkgDeps.has(spec) && typeOnly) return true;
      continue;
    }
    if (pat.startsWith('declared:')) {
      const prefix = pat.slice('declared:'.length).replace(/\*$/, '');
      if (spec.startsWith(prefix) && pkgDeps.has(spec)) return true;
    }
  }
  return false;
}

/**
 * Applies one layer rule to one source file and returns the failure messages.
 *   relativeTargetOk(spec) -> true when a relative import may point where it does (run-check
 *   keeps src/ code inside src/, plus the package's own JSON manifests).
 */
export function checkSourceFile({ code, fileRel, pkgRel, rule, pkgDeps, netAllowed, deterministic, knownLiterals, relativeTargetOk }) {
  const { imports, findings } = scanSource(code, {
    forbidModuleLoading: rule.dynamicImport === false,
    forbidNetwork: !netAllowed,
    deterministic: rule.allowNonDeterminism === false ? deterministic : null,
    knownLiterals,
  });
  const astFindings = scanAstSecurity(code, {
    forbidModuleLoading: rule.dynamicImport === false,
    forbidNetwork: !netAllowed,
    deterministic: rule.allowNonDeterminism === false ? deterministic : null,
    forbidPrototypeMutation: rule.allowNonDeterminism === false || rule.dynamicImport === false,
  });
  const existingKeys = new Set(findings.map((f) => `${f.kind}\0${f.line}\0${f.label ?? f.what}`));
  for (const af of astFindings) {
    // Skip if scanSource already reported the exact same kind + line (e.g. direct `Date.now()` vs alias)
    const sameKindAndLine = findings.some(
      (f) => f.kind === af.kind && f.line === af.line && (f.label === af.label || f.what === af.what)
    );
    const key = `${af.kind}\0${af.line}\0${af.label ?? af.what}`;
    if (!sameKindAndLine && !existingKeys.has(key)) {
      existingKeys.add(key);
      findings.push(af);
    }
  }
  findings.sort((a, b) => a.line - b.line);
  const out = [];
  for (const imp of imports) {
    const via = imp.via === 'import' || imp.via === 'export' ? '' : ` via ${imp.via}`;
    if (imp.spec.startsWith('./') || imp.spec.startsWith('../')) {
      if (!relativeTargetOk(imp.spec)) {
        out.push(`${fileRel}:${imp.line}: relative import "${imp.spec}"${via} leaves ${pkgRel}/src (only the package's own .json manifests are reachable outside it)`);
      }
    } else if (!isImportAllowed(imp.spec, rule.allowImports, pkgDeps, imp.typeOnly)) {
      out.push(`${fileRel}:${imp.line}: disallowed import "${imp.spec}"${via} (not in allow-list for ${pkgRel})`);
    }
  }
  for (const f of findings) {
    if (f.kind === 'module-loading') {
      out.push(`${fileRel}:${f.line}: runtime module loading (${f.what}) is not allowed in ${pkgRel}`);
    } else if (f.kind === 'dynamic-code') {
      out.push(`${fileRel}:${f.line}: code built at runtime (${f.what}) is not allowed in ${pkgRel}`);
    } else if (f.kind === 'network') {
      out.push(`${fileRel}:${f.line}: network usage (${f.what}) without manifest network declaration in ${pkgRel}`);
    } else if (f.kind === 'determinism') {
      out.push(`${fileRel}:${f.line}: forbidden non-deterministic global "${f.label}" (as \`${f.what}\`) in deterministic layer (${pkgRel})`);
    } else if (f.kind === 'raw-literal') {
      out.push(`${fileRel}:${f.line}: raw connection string literal "${f.what}" in kit code (import constant from @neusym/contract-* instead; Rule 3)`);
    } else if (f.kind === 'prototype-mutation') {
      out.push(`${fileRel}:${f.line}: mutation of a shared built-in or its prototype (${f.what}) is forbidden in ${pkgRel}`);
    }
  }
  return out;
}
