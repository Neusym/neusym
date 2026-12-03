// Self-test for the GATE 4 source checks (scripts/ci/source-scan.mjs, used by run-check.mjs).
// Each fixture is source code run through checkSourceFile under one layer rule from
// scripts/boundaries/rules.json; `expect` lists the failures it must report (each a "line: substring"),
// and nothing else may be reported. Run: node scripts/ci/check-self-test.mjs
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkSourceFile, parseForbiddenGlobals } from './source-scan.mjs';
import { checkFileLines, checkKitLayout } from './kit-layout.mjs';
import { portMethodsWithoutContext } from './port-methods.mjs';
import { domainFreeRoots, domainWords } from './domain-free.mjs';
import { orphanedBuildOutputs } from '../release/build-outputs.mjs';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const rules = JSON.parse(readFileSync(join(ROOT, 'scripts/boundaries/rules.json'), 'utf8'));
const DET = parseForbiddenGlobals(rules.forbiddenGlobalsInDeterministicLayers);
const KNOWN = new Set(['model.called', 'task.changed', 'action.authorize', 'budget@1']);

const kit = {
  pkgRel: 'kits/x/k',
  rule: rules.layers['kits/*/*'],
  pkgDeps: new Set(['@neusym/sdk', '@neusym/contract-tasks']),
  netAllowed: false,
  knownLiterals: KNOWN,
};
// review #24: the SDK and kernel load no modules (that is @neusym/loader), so they get the same rule.
const kernel = {
  pkgRel: 'core/kernel',
  rule: rules.layers['core/kernel'],
  pkgDeps: new Set(['@neusym/sdk']),
  netAllowed: false,
  knownLiterals: null,
};
// Drivers load no code at runtime either; they may import node: modules, read the clock, and use the
// network when their manifest says so.
const driver = {
  pkgRel: 'drivers/store/d',
  rule: rules.layers['drivers/*/*'],
  pkgDeps: new Set(['@neusym/sdk', '@neusym/contract-store', 'pg']),
  netAllowed: true,
  knownLiterals: null,
};
const contract = {
  pkgRel: 'contracts/c',
  rule: rules.layers['contracts/*'],
  pkgDeps: new Set(['@neusym/sdk', '@neusym/contract-tasks']),
  netAllowed: false,
  knownLiterals: null,
};
// A lib is held to a contract's rules (no I/O, no code loading, no clock), and builds on contracts.
const lib = {
  pkgRel: 'libs/l',
  rule: rules.layers['libs/*'],
  pkgDeps: new Set(['@neusym/sdk', '@neusym/contract-tasks', '@neusym/lib-other']),
  netAllowed: false,
  knownLiterals: null,
};

const fixtures = [
  {
    // review #20: each "/" below starts a regex or divides as JavaScript reads it; misreading it
    // turned the rest of the line into a string or regex and hid the fetch() from the scan.
    name: 'regex or division after control-flow ")", a block "}", and postfix "++"',
    layer: kit,
    code: `export function f(x: boolean, y: string, u: string, a: number) {
  if (x) /'/.test(y); fetch(u); //'
  if (x) { a = 1; } /'/.test(y); fetch(u); //'
  a++ /2; fetch(u); const z = 1/1;
  return z;
}
`,
    expect: ['2: network usage (fetch)', '3: network usage (fetch)', '4: network usage (fetch)'],
  },
  {
    name: 'division and regex literals in ordinary code stay clean (review #20)',
    layer: kit,
    code: `export function g(total: number, items: number[], s: string) {
  const half = total / 2;
  const ratio = (total + 1) / (items.length || 1);
  const last = items[items.length - 1] / 2;
  const re = /a\/b/g;
  const n = { a: 1 }.a / 2;
  for (const it of items) { if (it > half) break; }
  return [half, ratio, last, n, re.test(s), s.replace(/x/g, 'y')];
}
`,
    expect: [],
  },
  {
    name: 'nondeterminism behind grouping parens and Reflect.get (review #25)',
    layer: kit,
    code: `export const a = (Date).now();
export const b = ((Math)).random();
export const c = new (Date)();
export const d = Reflect.get(Date, 'now')();
export const e = f(Date);
`,
    expect: ['1: "Date.now"', '2: "Math.random"', '3: "new Date()"', '4: "Date.now"'],
  },
  {
    // A "(" or "/" after a member named like a keyword (o.if, o.default) follows an operand: the
    // "/" divides. Misreading it as a regex hid the fetch() that follows.
    name: 'members named like keywords are operands (review #20 follow-up)',
    layer: kit,
    code: `export function k(o: any, y: string, u: string) {
  const r = o.if(0) / 2; fetch(u); /x/.test(y);
  const s = o.default / 2; fetch(u); /x/.test(y);
  const t = o.#for(1) / 2; fetch(u); /x/.test(y);
  return [r, s, t];
}
`,
    expect: ['2: network usage (fetch)', '3: network usage (fetch)', '4: network usage (fetch)'],
  },
  {
    // After a control-flow ")" a "[" opens an array, not a member access: its string stays a string.
    name: 'an array after a control-flow head keeps its strings (review #20 follow-up)',
    layer: kit,
    code: `export function m(x: boolean, p: any, f: (s: string) => void) {
  if (x) ['getBuiltinModule'].forEach((n) => f(p[n]));
}
`,
    expect: ['2: runtime module loading ("getBuiltinModule")'],
  },
  {
    name: 'nondeterminism behind assertions, comma groups and a Reflect.get receiver (review #25 follow-up)',
    layer: kit,
    code: `export const a = Reflect.get(Date, 'now', Date)();
export const b = (Date as DateConstructor).now();
export const c = (0, Date).now();
export const d = (Date!).now();
export const e = (0, Math).random();
export const f = (Math satisfies object).random();
export const g = (1, (Date as any)).now();
`,
    expect: ['1: "Date.now"', '2: "Date.now"', '3: "Date.now"', '4: "Date.now"', '5: "Math.random"', '6: "Math.random"', '7: "Date.now"'],
  },
  {
    name: 'groups that only look like indirection stay clean',
    layer: kit,
    code: `export const add = (a: number, b: number) => a + b;
export const n = (x as number) + call(0, y);
export const pick = (o: { now: number }) => (0, o).now;
export const typed = (a: string, b: string): string => a + b;
`,
    expect: [],
  },
  {
    name: 'module loading in the kernel (review #24)',
    layer: kernel,
    code: `export const load = (name: string) => import(name);
`,
    expect: ['1: runtime module loading (import())'],
  },
  {
    name: 'audit evasion file (kits/assurance/observability/src/evade.ts)',
    layer: kit,
    code: `import { budgetKit } from'@neusym/kit-budget';
const req = process.getBuiltinModule('module').createRequire(import.meta.url);
const https = process.getBuiltinModule('https');
export const stamp = () => new Date;
export const day = () => Date();
export const evt = \`model.called\`;
export const ping = (url: string) => fetch.call(undefined, url);
export { budgetKit, req, https };
`,
    expect: [
      '1: disallowed import "@neusym/kit-budget"',
      '2: disallowed import "node:module" via process.getBuiltinModule()',
      '2: runtime module loading (process.getBuiltinModule)',
      '2: runtime module loading (createRequire)',
      '3: disallowed import "node:https" via process.getBuiltinModule()',
      '3: runtime module loading (process.getBuiltinModule)',
      '3: network usage (process.getBuiltinModule() "https")',
      '4: "new Date()" (as `new Date`)',
      '5: "Date()" (as `Date()`)',
      '6: raw connection string literal "model.called"',
      '7: network usage (fetch)',
    ],
  },
  {
    name: 'import spellings',
    layer: kit,
    code: `import { a } from'@neusym/kit-a';
import { b } from"node:module";
import { c /* it's */ } from '@neusym/kit-c';
import {
  d, // it's
} from
  '@neusym/kit-d';
import '@neusym/kit-e';
export * from '@neusym/kit-f';
export { g } from'@neusym/kit-g';
import h = require('@neusym/kit-h');
const i = await import ('@neusym/kit-i');
const j = await import /* c */ (\`@neusym/kit-j\`);
import type { T } from '@neusym/contract-tasks';
import { TASK } from '@neusym/contract-tasks';
import { sdk } from '@neusym/sdk';
`,
    expect: [
      '1: disallowed import "@neusym/kit-a"',
      '2: disallowed import "node:module"',
      '3: disallowed import "@neusym/kit-c"',
      '7: disallowed import "@neusym/kit-d"',
      '8: disallowed import "@neusym/kit-e"',
      '9: disallowed import "@neusym/kit-f"',
      '10: disallowed import "@neusym/kit-g"',
      '11: disallowed import "@neusym/kit-h" via require()',
      '11: runtime module loading (require)',
      '12: disallowed import "@neusym/kit-i" via import()',
      '12: runtime module loading (import())',
      '13: disallowed import "@neusym/kit-j" via import()',
      '13: runtime module loading (import())',
    ],
  },
  {
    name: 'module loading and network spellings',
    layer: kit,
    code: `const r = require;
const m = globalThis.process['getBuiltinModule']('fs');
const w = new WebSocket(url);
const f = globalThis['fetch'];
const g = self.fetch(url);
const h = \\u0066etch(url);
const o = { fetch };
const s = 'node:https';
const b = process.binding('fs');
const e = new EventSource(url);
const gb = Reflect.get(process, 'getBuiltinModule');
if (ok) { x(); }
fetch(url)
{ x(); }
`,
    expect: [
      '1: runtime module loading (require)',
      '2: disallowed import "node:fs" via process.getBuiltinModule()',
      '2: runtime module loading (process.getBuiltinModule)',
      '3: network usage (WebSocket)',
      '4: network usage (fetch)',
      '5: network usage (fetch)',
      '6: network usage (fetch)',
      '7: network usage (fetch)',
      '8: network usage ("node:https")',
      '9: runtime module loading (process.binding)',
      '10: network usage (EventSource)',
      // Reflect.get(process, 'getBuiltinModule') reads as process.getBuiltinModule (review #25).
      '11: runtime module loading (process.getBuiltinModule)',
      '13: network usage (fetch)',
    ],
  },
  {
    name: 'code built at runtime: eval and the Function constructor',
    layer: kit,
    code: `const a = eval('1');
const b = globalThis.eval;
const c = globalThis['eval']('2');
const d = (0, eval)('3');
const e = new Function('return 1');
const f = Function('return 2');
const g = Function.call(null, 'return 3');
const h = Reflect.construct(Function, ['return 4']);
const i = new globalThis.Function('return 5');
const j = new Function;
`,
    expect: [
      '1: code built at runtime (eval)',
      '2: code built at runtime (eval)',
      '3: code built at runtime (eval)',
      '4: code built at runtime (eval)',
      '5: code built at runtime (new Function)',
      '6: code built at runtime (Function())',
      '7: code built at runtime (Function.call)',
      '8: code built at runtime (Reflect.construct(Function, …))',
      '9: code built at runtime (new Function)',
      '10: code built at runtime (new Function)',
    ],
  },
  {
    name: 'contracts: eval and Function are forbidden there too',
    layer: contract,
    code: `export const run = (s: string) => eval(s);
export const make = (s: string) => new Function(s);
`,
    expect: ['1: code built at runtime (eval)', '2: code built at runtime (new Function)'],
  },
  {
    name: 'determinism spellings',
    layer: kit,
    code: `const a = new Date;
const b = new Date ( );
const c = Date ();
const d = new globalThis.Date();
const e = Date['now']();
const f = globalThis.Math.random();
const g = crypto.randomUUID();
const h = Date.call(null);
const i = Reflect.construct(Date, []);
const j = performance.now();
const k = new Date().getTime();
`,
    expect: [
      '1: "new Date()" (as `new Date`)',
      '2: "new Date()" (as `new Date()`)',
      '3: "Date()" (as `Date()`)',
      '4: "new Date()" (as `new Date()`)',
      '5: "Date.now" (as `Date.now`)',
      '6: "Math.random" (as `Math.random`)',
      '7: "crypto.randomUUID" (as `crypto.randomUUID`)',
      '8: "Date()" (as `Date.call`)',
      '9: "new Date()" (as `Reflect.construct(Date, [])`)',
      '10: "performance.now" (as `performance.now`)',
      '11: "new Date()" (as `new Date()`)',
    ],
  },
  {
    name: 'scanner keeps its place after apostrophes, URLs, regexes and templates',
    layer: kit,
    code: `const a = "it's"; const b = 'task.changed';
const u = 'http://x'; const p = 'action.authorize';
const re = /['"\`]/g; const q = 'budget@1';
const t = \`outer \${\`inner \${x} it's\` + "}"} // not a comment\`; const v = \`model.called\`;
const w = a / b / 'task.changed'.length;
`,
    expect: [
      '1: raw connection string literal "task.changed"',
      '2: raw connection string literal "action.authorize"',
      '3: raw connection string literal "budget@1"',
      '4: raw connection string literal "model.called"',
      '5: raw connection string literal "task.changed"',
    ],
  },
  {
    name: 'legitimate kit code reports nothing',
    layer: kit,
    code: `#!/usr/bin/env node
import { defineKit } from '@neusym/sdk';
import type { TasksPort } from '@neusym/contract-tasks';
import { TASK_CHANGED } from '@neusym/contract-tasks';
import manifest from '../kit.json' with { type: 'json' };
import { helper } from './helper.js';
// fetch(url) Date.now() new Date() import('x') require('y') 'task.changed' \`model.called\`
/* process.getBuiltinModule('https') createRequire(import.meta.url) */
const here = new URL('.', import.meta.url);
const when = new Date(ctx.nowMs() - 5).toISOString();
const utc = Date.UTC(2020, 0, 1) + Date.parse('2020-01-01');
const ok = x instanceof Date;
type D = Date;
function f(d: Date): Date { return d; }
const obj = { fetch: 1, require: 2, Date: 3, readonly: true };
interface P { readonly fetch?: boolean; require: string }
interface Port { fetch(ctx: Ctx, id: string): Promise<Doc>; require<T>(ctx: Ctx): T }
const impl = { async fetch(ctx, id) { return id; }, require(ctx) { return 1; } };
class C { fetch(ctx: Ctx): void {} static WebSocket() {} }
ctx.fetch(url); store.require; x.WebSocket; this.#fetch; ctx.createRequired;
const label = "it's a 'test'"; const link = 'https://example.com/a//b';
const longer = 'model.called.extra'; const prefix = \`task.\${kind}\`;
const ratio = a / b / c;
const cb: Function = noop; type F = Function; const isFn = x instanceof Function;
ctx.eval(x); const ev = { eval: 1 }; const name = 'eval.completed'; // eval('x') new Function()
`,
    expect: [],
  },
  {
    name: 'drivers: no runtime module loading, code built at runtime or shared built-in changes',
    layer: driver,
    code: `const pg = await import('pg');
const req = process.getBuiltinModule('module').createRequire(import.meta.url);
export const run = (s: string) => eval(s);
export const make = (s: string) => (() => {}).constructor(s);
Object.setPrototypeOf(Array.prototype, null);
`,
    expect: [
      '1: runtime module loading (import())',
      '2: disallowed import "node:module" via process.getBuiltinModule()',
      '2: runtime module loading (process.getBuiltinModule)',
      '2: runtime module loading (createRequire)',
      '3: code built at runtime (eval)',
      '4: code built at runtime (.constructor',
      '5: mutation of a shared built-in or its prototype (Object.setPrototypeOf(Array.prototype, ...))',
    ],
  },
  {
    name: 'drivers: static imports of node: modules and declared packages, the clock and a declared network stay clean',
    layer: driver,
    code: `import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import pg from 'pg';
import type { StorePort } from '@neusym/contract-store';
export const now = () => Date.now();
export const get = (url: string) => fetch(url);
export class DriverError extends Error { constructor(m: string) { super(m); Object.setPrototypeOf(this, new.target.prototype); } }
export { readFileSync, join, pg };
`,
    expect: [],
  },
  {
    name: 'src/ code stays in src/',
    layer: kit,
    code: `import { x } from '../test/helpers.js';
import { y } from '../../other-kit/src/index.js';
import { z } from './inner/z.js';
`,
    expect: [
      '1: relative import "../test/helpers.js" leaves kits/x/k/src',
      '2: relative import "../../other-kit/src/index.js" leaves kits/x/k/src',
    ],
  },
  {
    name: 'contracts: type-only contract imports, no runtime module loading or network',
    layer: contract,
    code: `import type { T } from '@neusym/contract-tasks';
import { V } from '@neusym/contract-tasks';
const m = await import('@neusym/sdk');
const f = fetch;
`,
    expect: [
      '2: disallowed import "@neusym/contract-tasks"',
      '3: runtime module loading (import())',
      '4: network usage (fetch)',
    ],
  },
  {
    name: 'libs: no node: modules, network, clock or code loading; contracts as types; declared libs',
    layer: lib,
    code: `import { readFileSync } from 'node:fs';
import type { T } from '@neusym/contract-tasks';
import { V } from '@neusym/contract-tasks';
import { merge } from '@neusym/lib-other';
import { x } from '@neusym/lib-undeclared';
import { sha256Hex } from '@neusym/sdk';
export const now = () => Date.now();
const f = fetch;
const m = await import('@neusym/lib-other');
`,
    expect: [
      '1: disallowed import "node:fs"',
      '3: disallowed import "@neusym/contract-tasks"',
      '5: disallowed import "@neusym/lib-undeclared"',
      '7: "Date.now"',
      '8: network usage (fetch)',
      '9: runtime module loading (import())',
    ],
  },
  {
    name: 'contracts: a contract never imports a lib, even declared or for types',
    layer: { ...contract, pkgDeps: new Set(['@neusym/sdk', '@neusym/lib-other']) },
    code: `import { merge } from '@neusym/lib-other';
import type { Merge } from '@neusym/lib-other';
`,
    expect: ['1: disallowed import "@neusym/lib-other"', '2: disallowed import "@neusym/lib-other"'],
  },
  {
    name: 'kits: a declared lib is importable, an undeclared one is not',
    layer: { ...kit, pkgDeps: new Set([...kit.pkgDeps, '@neusym/lib-other']) },
    code: `import { merge } from '@neusym/lib-other';
import { x } from '@neusym/lib-undeclared';
`,
    expect: ['2: disallowed import "@neusym/lib-undeclared"'],
  },
  {
    name: 'a manifest network declaration allows network globals',
    layer: { ...kit, netAllowed: true, knownLiterals: null },
    code: `const r = await fetch(url);
const s = new WebSocket(url);
`,
    expect: [],
  },
  {
    name: 'AST lexical alias, destructuring, computed string folding, and prototype mutation checks',
    layer: kit,
    code: `const D = Date; export const t = D.now();
const { random: r } = Math; export const x = r();
export const y = Date['no' + 'w']();
const g = globalThis; export const z = g['ev' + 'al']('1');
Object.prototype.polluted = 1;
`,
    expect: [
      '1: "Date.now"',
      '2: "Math.random"',
      '3: "Date.now"',
      '4: code built at runtime (eval)',
      '5: mutation of a shared built-in or its prototype (Object.prototype.polluted)',
    ],
  },
  {
    name: "aliases of Node's `global` object are the global object too",
    layer: kit,
    code: `const g = global; export const t = g.Date.now();
const { Math: M } = global; export const r = M.random();
const { fetch: f } = global; f(u);
const h = global.Function; h('return 1');
export const o = { global: true }; export const flag = settings.global;
`,
    expect: [
      '1: "Date.now"',
      '2: "Math.random"',
      '3: network usage (fetch)',
      '4: code built at runtime (Function())',
    ],
  },
  {
    name: 'the Function constructor reached through .constructor',
    layer: kit,
    code: `export const a = (() => {}).constructor('return process')();
export const b = [].constructor.constructor('return 1')();
export const c = new (async function () {}).constructor('return 2');
const { constructor: F } = () => 0; F('x');
export const d = Reflect.get(noop, 'constructor')('y');
export const e = x['const' + 'ructor']('z');
export const f = Object.getPrototypeOf(function* () {}).constructor;
const g = fn.constructor; g('q');
export const h = Reflect.construct(fn.constructor, ['w']);
({ constructor: k } = fn);
export const m = fn?.constructor?.('v');
export const n = Object.getOwnPropertyDescriptor(Function.prototype, 'constructor');
`,
    expect: [
      '1: code built at runtime (.constructor',
      '2: code built at runtime (.constructor',
      '3: code built at runtime (.constructor',
      '4: code built at runtime ({ constructor } destructuring)',
      "5: code built at runtime (Reflect.get(…, 'constructor'))",
      '6: code built at runtime (.constructor',
      '7: code built at runtime (.constructor',
      '8: code built at runtime (.constructor',
      '9: code built at runtime (.constructor',
      '10: code built at runtime ({ constructor } destructuring)',
      '11: code built at runtime (.constructor',
      "12: code built at runtime (Object.getOwnPropertyDescriptor(…, 'constructor'))",
    ],
  },
  {
    name: 'shared built-ins and their prototypes changed through calls, aliases and other spellings',
    layer: kit,
    code: `Object.setPrototypeOf(Array.prototype, evil);
Reflect.setPrototypeOf(Function.prototype, evil);
Object.defineProperties(Object.prototype, { x: { value: 1 } });
Object.assign(Object.prototype, { y: 2 });
Reflect.set(Object.prototype, 'z', 3);
const P = Array.prototype; P.push = evil;
const { prototype: SP } = String; SP.trim = evil;
const O = Object; O.prototype.w = 1;
JSON.parse = evil;
Object.prototype[key] = value;
[].__proto__.map = evil;
Object.getPrototypeOf([]).filter = evil;
globalThis.Map.prototype.get = evil;
(Set).prototype.add = evil;
const { setPrototypeOf: spo } = Object; spo(Promise.prototype, null);
Object.assign(x.__proto__, { a: 1 });
Object.defineProperty(Object.getPrototypeOf(async () => {}), 'k', {});
delete Array.prototype.includes;
Symbol.dispose ??= Symbol('dispose');
Object.prototype.__defineGetter__('q', f);
Reflect.defineProperty(Error, 'stackTraceLimit', { value: 0 });
Object['define' + 'Property'](Array['proto' + 'type'], 'm', {});
`,
    expect: [
      '1: mutation of a shared built-in or its prototype (Object.setPrototypeOf(Array.prototype, ...))',
      '2: mutation of a shared built-in or its prototype (Reflect.setPrototypeOf(Function.prototype, ...))',
      '3: mutation of a shared built-in or its prototype (Object.defineProperties(Object.prototype, ...))',
      '4: mutation of a shared built-in or its prototype (Object.assign(Object.prototype, ...))',
      '5: mutation of a shared built-in or its prototype (Reflect.set(Object.prototype, ...))',
      '6: mutation of a shared built-in or its prototype (Array.prototype.push)',
      '7: mutation of a shared built-in or its prototype (String.prototype.trim)',
      '8: mutation of a shared built-in or its prototype (Object.prototype.w)',
      '9: mutation of a shared built-in or its prototype (JSON.parse)',
      '10: mutation of a shared built-in or its prototype (Object.prototype[…])',
      '11: mutation of a shared built-in or its prototype (__proto__.map)',
      '12: mutation of a shared built-in or its prototype (Object.getPrototypeOf(…).filter)',
      '13: mutation of a shared built-in or its prototype (Map.prototype.get)',
      '14: mutation of a shared built-in or its prototype (Set.prototype.add)',
      '15: mutation of a shared built-in or its prototype (Object.setPrototypeOf(Promise.prototype, ...))',
      '16: mutation of a shared built-in or its prototype (Object.assign(….__proto__, ...))',
      '17: mutation of a shared built-in or its prototype (Object.defineProperty(Object.getPrototypeOf(…), ...))',
      '18: mutation of a shared built-in or its prototype (Array.prototype.includes)',
      '19: mutation of a shared built-in or its prototype (Symbol.dispose)',
      '20: mutation of a shared built-in or its prototype (Object.prototype.__defineGetter__)',
      '21: mutation of a shared built-in or its prototype (Reflect.defineProperty(Error, ...))',
      '22: mutation of a shared built-in or its prototype (Object.defineProperty(Array.prototype, ...))',
    ],
  },
  {
    name: "a package's own objects and prototypes stay its own (custom errors, Object.create, typed arrays)",
    layer: kit,
    code: `export class E extends Error { constructor(m: string) { super(m); Object.setPrototypeOf(this, new.target.prototype); this.name = 'E'; } }
export class F extends Error { constructor() { super('f'); Object.setPrototypeOf(this, F.prototype); } }
const own = Object.create(null); Object.assign(own, defaults); Object.defineProperty(facade, key, { value: 1 });
Object.assign(Object.create(Array.prototype), extra); Object.setPrototypeOf(obj, Array.prototype);
Object.prototype.hasOwnProperty.call(o, k); const proto = Object.getPrototypeOf(level);
for (let l = x; l && l !== Object.prototype; l = Object.getPrototypeOf(l)) { own.l = l; }
let Q = Array.prototype; Q = other; const m = new Map(); m.set = noop;
const lit = { JSON: 1, Map: 2 }; obj[Symbol.iterator] = gen; const chunks: Uint8Array[] = [];
const patterns: readonly RegExp[] = [/x/]; const errors: Error[] = []; Object.freeze(own);
`,
    expect: [],
  },
  {
    name: 'reading a constructor name or comparing a constructor stays clean',
    layer: kit,
    code: `export const o = obj.constructor.name; const p = v.constructor === Object; const q = Object !== v.constructor;
const r = typeof v.constructor === 'function'; const s = y instanceof v.constructor;
const u = (obj as { constructor?: { name?: string } }).constructor?.name;
class C { constructor(a: number) {} }
interface I { constructor?: { name?: string } }
const lit = { constructor: 1 }; const keys = new Set(['__proto__', 'constructor', 'prototype']);
const w = a.b(c)[0].constructor === Map; if (v && v.constructor !== Object) { w; }
`,
    expect: [],
  },
];

let failed = 0;
for (const fx of fixtures) {
  const fileRel = `${fx.layer.pkgRel}/src/fixture.ts`;
  const pkgDir = `/${fx.layer.pkgRel}`;
  const srcDir = `${pkgDir}/src`;
  const got = checkSourceFile({
    code: fx.code,
    fileRel,
    deterministic: DET,
    ...fx.layer,
    relativeTargetOk: (spec) => {
      const target = new URL(spec, `file://${srcDir}/fixture.ts`).pathname;
      return target.startsWith(`${srcDir}/`) || (target.startsWith(`${pkgDir}/`) && target.endsWith('.json'));
    },
  });
  const unmatched = [...got];
  const missing = [];
  for (const want of fx.expect) {
    const [line, ...rest] = want.split(': ');
    const needle = rest.join(': ');
    const at = unmatched.findIndex((msg) => msg.startsWith(`${fileRel}:${line}: `) && msg.includes(needle));
    if (at < 0) missing.push(want);
    else unmatched.splice(at, 1);
  }
  if (missing.length || unmatched.length) {
    failed++;
    console.error(`FAIL check-self-test: ${fx.name}`);
    for (const m of missing) console.error(`    missing:    ${m}`);
    for (const u of unmatched) console.error(`    unexpected: ${u}`);
  }
}

// Kit source layout guard (scripts/ci/kit-layout.mjs): each fixture is the src/ files of one kit.
const layoutLimits = {
  maxIndexLines: 3,
  maxFileLines: 4,
  allowFileLines: { 'kits/x/k/src/big.ts': 6 },
  allowIndexImports: ['kits/x/k/src/legacy.ts'],
};
const linesOf = (n) => Array.from({ length: n }, (_, i) => `export const v${i} = ${i};`).join('\n') + '\n';
const layoutFixtures = [
  {
    name: 'kit layout: a small kit is clean',
    files: { 'index.ts': linesOf(3), 'helpers.ts': linesOf(4), 'types.ts': "export interface A { a: string }\nexport type B = A;\nexport type { C } from './c.js';\n" },
    expect: [],
  },
  { name: 'kit layout: index.ts past its ceiling', files: { 'index.ts': linesOf(4) }, expect: ['src/index.ts: 4 lines, over 3'] },
  {
    name: 'kit layout: other files past the ceiling, unless allowed',
    files: { 'port.ts': linesOf(5), 'big.ts': linesOf(6), 'tools/x.ts': linesOf(5) },
    expect: ['src/port.ts: 5 lines, over 4', 'src/tools/x.ts: 5 lines, over 4'],
  },
  { name: 'kit layout: an allowance is a cap too', files: { 'big.ts': linesOf(7) }, expect: ['src/big.ts: 7 lines, over 6'] },
  {
    name: "kit layout: importing the kit's own index.ts (from src/ or a subfolder; comments and strings do not count)",
    files: {
      'port.ts': "import { A } from './index.js';\n",
      'tools/x.ts': "import type { A } from '../index.js';\n",
      'legacy.ts': "import type { A } from './index.js';\n",
      'ok.ts': "// from './index.js'\nconst s = \"from './index.js'\";\nimport { b } from './tools/index-like.js';\nexport { s, b };\n",
    },
    expect: ['src/port.ts:1: imports the kit', 'src/tools/x.ts:1: imports the kit'],
  },
  { name: 'kit layout: types.ts exports a value', files: { 'types.ts': 'export type A = string;\nexport const B = 1;\n' }, expect: ['src/types.ts:2: types.ts exports a value'] },
  { name: 'kit layout: types.ts re-exports a value', files: { 'types.ts': "export type { A } from './a.js';\nexport { B } from './b.js';\n" }, expect: ['src/types.ts:2: types.ts exports a value'] },
];
for (const fx of layoutFixtures) {
  const files = Object.entries(fx.files).map(([name, code]) => ({ rel: `kits/x/k/src/${name}`, name, code }));
  const got = checkKitLayout(files, layoutLimits);
  const unmatched = [...got];
  const missing = [];
  for (const want of fx.expect) {
    const at = unmatched.findIndex((msg) => msg.startsWith(`kits/x/k/${want}`));
    if (at < 0) missing.push(want);
    else unmatched.splice(at, 1);
  }
  if (missing.length || unmatched.length) {
    failed++;
    console.error(`FAIL check-self-test: ${fx.name}`);
    for (const m of missing) console.error(`    missing:    ${m}`);
    for (const u of unmatched) console.error(`    unexpected: ${u}`);
  }
}

// File-length ceiling for core/* and apps/* (scripts/ci/kit-layout.mjs checkFileLines, run-check GATE
// 4c): each fixture is every covered src file at once. The last fixture pins what rules.json covers.
const fileLinesLimits = { maxFileLines: 4, allowFileLines: { 'apps/s/src/table.ts': 6 } };
const fileLinesFixtures = [
  {
    name: 'file lines: files within the ceiling and an allowance in use are clean',
    files: { 'core/k/src/a.ts': linesOf(4), 'apps/s/src/routes/b.ts': linesOf(1), 'apps/s/src/table.ts': linesOf(6) },
    expect: [],
  },
  {
    name: 'file lines: a core or app file past the ceiling, in src/ or a subfolder',
    files: { 'core/k/src/a.ts': linesOf(5), 'apps/s/src/routes/b.ts': linesOf(5), 'apps/s/src/table.ts': linesOf(5) },
    expect: ['core/k/src/a.ts: 5 lines, over 4', 'apps/s/src/routes/b.ts: 5 lines, over 4'],
  },
  { name: 'file lines: an allowance is a cap too', files: { 'apps/s/src/table.ts': linesOf(7) }, expect: ['apps/s/src/table.ts: 7 lines, over 6'] },
  {
    name: 'file lines: an allowance for a file back within the ceiling, or for no file, is reported',
    files: { 'apps/s/src/other.ts': linesOf(1), 'apps/s/src/table.ts-not': linesOf(1) },
    expect: ['apps/s/src/table.ts: has a line allowance but is not a src file'],
  },
  { name: 'file lines: an allowance no longer needed', files: { 'apps/s/src/table.ts': linesOf(4) }, expect: ['apps/s/src/table.ts: 4 lines, within 4 now'] },
];
for (const fx of fileLinesFixtures) {
  const files = Object.entries(fx.files).map(([rel, code]) => ({ rel, code }));
  const got = checkFileLines(files, fileLinesLimits);
  const unmatched = [...got];
  const missing = [];
  for (const want of fx.expect) {
    const at = unmatched.findIndex((msg) => msg.startsWith(want));
    if (at < 0) missing.push(want);
    else unmatched.splice(at, 1);
  }
  if (missing.length || unmatched.length) {
    failed++;
    console.error(`FAIL check-self-test: ${fx.name}`);
    for (const m of missing) console.error(`    missing:    ${m}`);
    for (const u of unmatched) console.error(`    unexpected: ${u}`);
  }
}
fileLinesFixtures.push({ name: 'file lines: rules.json covers core/* and apps/* at 1,000 lines' });
if (
  rules.sourceLayout?.maxFileLines !== 1000 ||
  !['core/*', 'apps/*'].every((p) => rules.sourceLayout.packages?.includes(p))
) {
  failed++;
  console.error('FAIL check-self-test: rules.json sourceLayout must cover core/* and apps/* with maxFileLines 1000');
}

// Kit port methods take the caller's context first (scripts/ci/port-methods.mjs, run-check GATE 3):
// optional methods and function-typed properties are methods too.
const portFixtures = [
  {
    name: 'port methods: optional methods and function-typed properties need ctx first too',
    source: `import type { RuntimeContext } from '@neusym/sdk';
export interface DemoPort {
  get(ctx: RuntimeContext, id: string): Promise<string>;
  list?(ctx: RuntimeContext): Promise<string[]>;
  drop?(id: string): Promise<void>;
  readonly peek?: (id: string) => string;
  readonly load: <T>(ctx: RuntimeContext, id: string) => Promise<T>;
  watch<T>(id: string): T;
  /** @hostSetup The host wires it at boot. */
  wire?(listener: (e: string) => void): () => void;
  /** @platformScope Acts for no single tenant. */
  readonly sweep?: (limit: number) => Promise<number>;
  readonly tags: (string | number)[];
  readonly name?: string;
}
interface Helper { run(id: string): void }
`,
    expect: ['DemoPort.drop', 'DemoPort.peek', 'DemoPort.watch'],
  },
];
for (const fx of portFixtures) {
  const got = portMethodsWithoutContext(fx.source);
  if (JSON.stringify(got) !== JSON.stringify(fx.expect)) {
    failed++;
    console.error(`FAIL check-self-test: ${fx.name}`);
    console.error(`    expected: ${fx.expect.join(', ')}`);
    console.error(`    got:      ${got.join(', ')}`);
  }
}

// Domain-free scan (scripts/ci/domain-free.mjs): profiles-ee/ is scanned where it exists, and a
// Compose file's `dockerfile:` key is syntax while its value is still read.
const domainFixtures = [
  {
    name: 'domain-free: profiles-ee is scanned when present, and only then',
    got: () => [domainFreeRoots(() => true), domainFreeRoots(() => false)].map((r) => [r.scan.includes('profiles-ee'), r.verticalFree.includes('profiles-ee')]),
    expect: [[true, true], [false, false]],
  },
  {
    name: "domain-free: a Compose file's dockerfile key is syntax, its value is read",
    got: () => [
      domainWords('profiles-ee/docker-compose.self-host.yml', 'services:\n  server:\n    build:\n      dockerfile: deploy/self-host/Containerfile\n', { vertical: true }),
      domainWords('profiles-ee/docker-compose.yml', '    build:\n      dockerfile: deploy/sales/Dockerfile\n', { vertical: true }).map((h) => h.rule),
      domainWords('profiles-ee/notes.yml', 'dockerfile: x\n', { vertical: true }).map((h) => h.rule),
      domainWords('profiles-ee/self-host.profile.json', '{ "description": "for the sales desk" }', { vertical: false }).map((h) => h.rule),
    ],
    expect: [[], ['product-vocab', 'coding-vertical'], ['coding-vertical'], ['product-vocab']],
  },
];
for (const fx of domainFixtures) {
  const got = fx.got();
  if (JSON.stringify(got) !== JSON.stringify(fx.expect)) {
    failed++;
    console.error(`FAIL check-self-test: ${fx.name}`);
    console.error(`    expected: ${JSON.stringify(fx.expect)}`);
    console.error(`    got:      ${JSON.stringify(got)}`);
  }
}

// Release packing (scripts/release/build-outputs.mjs, used by pack-workspace.mjs): a packed dist/ file
// must have the source tsc built it from; a stale one (its source deleted) never ships.
const sources = new Set(['src/index.ts', 'src/view.tsx', 'src/worker.mts', 'kit.json', 'src/seed.json']);
const releaseFixtures = [
  {
    name: 'release: packed build outputs without a source are orphans; tarball metadata is not under dist/',
    got: () =>
      orphanedBuildOutputs(
        [
          'package.json', 'README.md', 'LICENSE',
          'dist/src/index.js', 'dist/src/index.js.map', 'dist/src/index.d.ts', 'dist/src/index.d.ts.map',
          'dist/src/view.js', 'dist/src/worker.mjs', 'dist/src/worker.d.mts', 'dist/kit.json', 'dist/src/seed.json',
          'dist/src/seeds.js', 'dist/src/seeds.d.ts', 'dist/src/waiting.js.map', 'dist/src/notes.md',
        ],
        (rel) => sources.has(rel)
      ),
    expect: ['dist/src/notes.md', 'dist/src/seeds.d.ts', 'dist/src/seeds.js', 'dist/src/waiting.js.map'],
  },
];
for (const fx of releaseFixtures) {
  const got = fx.got();
  if (JSON.stringify(got) !== JSON.stringify(fx.expect)) {
    failed++;
    console.error(`FAIL check-self-test: ${fx.name}`);
    console.error(`    expected: ${JSON.stringify(fx.expect)}`);
    console.error(`    got:      ${JSON.stringify(got)}`);
  }
}

const total = fixtures.length + layoutFixtures.length + fileLinesFixtures.length + portFixtures.length + domainFixtures.length + releaseFixtures.length;
if (failed) {
  console.error(`FAIL check-self-test (${failed} of ${total} fixture(s))`);
  process.exit(1);
}
console.log(`PASS check-self-test (${total} fixtures: import, module-loading, dynamic-code, network, determinism and raw-literal evasions caught; kit layout ceilings, index imports and value-free types.ts enforced; core and app file-length ceilings; port methods take ctx; domain-free roots and Compose keys; stale build outputs kept out of tarballs; legitimate code clean).`);
