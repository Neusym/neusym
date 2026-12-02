import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  BUILTIN_POLYGLOT_DRIVERS,
  checkSymbolWriteScope,
  extractExportedSymbols,
  mergeStructured3Way,
  type StructuredLanguageDriver,
} from '../src/structured-merge.js';

describe('Polyglot AST 3-Way Merge & Symbol Locking (Python, Go, Rust, YAML, SQL)', () => {
  it('merges disjoint Python functions + unions imports, rejects same-function conflict, and enforces symbol locks', () => {
    const base = [
      'from decimal import Decimal',
      '',
      'def compute_subtotal(items):',
      '    return sum(items)',
      '',
    ].join('\n');
    const ours = [
      'from decimal import Decimal, ROUND_HALF_UP',
      '',
      'def compute_subtotal(items):',
      '    return sum(items)',
      '',
      'def apply_discount(amount, pct):',
      '    return amount * (1 - pct)',
      '',
    ].join('\n');
    const theirs = [
      'from decimal import Decimal, ROUND_DOWN',
      '',
      'def compute_subtotal(items):',
      '    return sum(items)',
      '',
      'class TaxCalculator:',
      '    def rate(self):',
      '        return Decimal("0.08")',
      '',
    ].join('\n');

    const res = mergeStructured3Way('billing/calc.py', base, ours, theirs);
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.strategyUsed, 'python-entity-3way');
      assert.ok(res.merged.includes('ROUND_HALF_UP'));
      assert.ok(res.merged.includes('ROUND_DOWN'));
      assert.ok(res.merged.includes('def apply_discount(amount, pct):'));
      assert.ok(res.merged.includes('class TaxCalculator:'));
    }

    const syms = extractExportedSymbols('billing/calc.py', res.ok ? res.merged : '');
    assert.deepEqual(
      syms.map((s) => s.name).sort(),
      ['TaxCalculator', 'apply_discount', 'compute_subtotal']
    );

    // Symbol write scope: editing apply_discount + additive import allowed; touching compute_subtotal denied
    assert.deepEqual(checkSymbolWriteScope('billing/calc.py', base, ours, new Set(['apply_discount'])), []);
    assert.deepEqual(checkSymbolWriteScope('billing/calc.py', base, ours, new Set(['compute_subtotal'])), [
      'billing/calc.py#<imports>',
      'billing/calc.py#apply_discount',
    ]);

    // Conflicting edits to compute_subtotal fail closed
    const conflictOurs = base.replace('sum(items)', 'sum(items) + 1');
    const conflictTheirs = base.replace('sum(items)', 'sum(items) + 2');
    const conflict = mergeStructured3Way('billing/calc.py', base, conflictOurs, conflictTheirs);
    assert.equal(conflict.ok, false);
  });

  it('merges disjoint Go structs/methods + import (...) block union and enforces Uppercase symbol scope', () => {
    const base = [
      'package ledger',
      '',
      'import (',
      '\t"fmt"',
      ')',
      '',
      'type Account struct {',
      '\tID string',
      '}',
      '',
      'func (a *Account) Summary() string {',
      '\treturn fmt.Sprintf("acct:%s", a.ID)',
      '}',
      '',
    ].join('\n');
    const ours = [
      'package ledger',
      '',
      'import (',
      '\t"fmt"',
      '\t"strings"',
      ')',
      '',
      'type Account struct {',
      '\tID string',
      '}',
      '',
      'func (a *Account) Summary() string {',
      '\treturn fmt.Sprintf("acct:%s", a.ID)',
      '}',
      '',
      'func NormalizeCode(raw string) string {',
      '\treturn strings.TrimSpace(raw)',
      '}',
      '',
    ].join('\n');
    const theirs = [
      'package ledger',
      '',
      'import (',
      '\t"fmt"',
      '\t"time"',
      ')',
      '',
      'type Account struct {',
      '\tID string',
      '}',
      '',
      'func (a *Account) Summary() string {',
      '\treturn fmt.Sprintf("acct:%s", a.ID)',
      '}',
      '',
      'func CurrentEpoch() int64 {',
      '\treturn time.Now().Unix()',
      '}',
      '',
    ].join('\n');

    const res = mergeStructured3Way('pkg/ledger/account.go', base, ours, theirs);
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.strategyUsed, 'go-entity-3way');
      assert.ok(res.merged.includes('"strings"'));
      assert.ok(res.merged.includes('"time"'));
      assert.ok(res.merged.includes('func NormalizeCode'));
      assert.ok(res.merged.includes('func CurrentEpoch'));
    }

    const syms = extractExportedSymbols('pkg/ledger/account.go', res.ok ? res.merged : '');
    assert.deepEqual(
      syms.map((s) => s.name).sort(),
      ['Account', 'Account.Summary', 'CurrentEpoch', 'NormalizeCode']
    );
    assert.deepEqual(checkSymbolWriteScope('pkg/ledger/account.go', base, ours, new Set(['NormalizeCode'])), []);
    assert.deepEqual(checkSymbolWriteScope('pkg/ledger/account.go', base, ours, new Set(['Account'])), [
      'pkg/ledger/account.go#<imports>',
      'pkg/ledger/account.go#NormalizeCode',
    ]);
  });

  it('merges disjoint Rust structs/functions/impls and enforces pub symbol locks', () => {
    const base = [
      'use std::collections::HashMap;',
      '',
      'pub struct Invoice {',
      '    pub total_cents: i64,',
      '}',
      '',
    ].join('\n');
    const ours = [
      'use std::collections::HashMap;',
      'use std::fmt;',
      '',
      'pub struct Invoice {',
      '    pub total_cents: i64,',
      '}',
      '',
      'pub fn format_cents(cents: i64) -> String {',
      '    format!("{}", cents)',
      '}',
      '',
    ].join('\n');
    const theirs = [
      'use std::collections::HashMap;',
      '',
      'pub struct Invoice {',
      '    pub total_cents: i64,',
      '}',
      '',
      'pub enum Currency {',
      '    Usd,',
      '    Eur,',
      '}',
      '',
    ].join('\n');

    const res = mergeStructured3Way('crates/core/src/lib.rs', base, ours, theirs);
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.strategyUsed, 'rust-entity-3way');
      assert.ok(res.merged.includes('use std::fmt;'));
      assert.ok(res.merged.includes('pub fn format_cents'));
      assert.ok(res.merged.includes('pub enum Currency'));
    }
    assert.deepEqual(checkSymbolWriteScope('crates/core/src/lib.rs', base, ours, new Set(['format_cents'])), []);
  });

  it('merges YAML nested key-paths preserving scalar types and flags conflicting scalar edits', () => {
    const base = [
      'service:',
      '  name: payments',
      '  replicas: 2',
      '  enabled: true',
      'features:',
      '  - audit',
      '',
    ].join('\n');
    const ours = [
      'service:',
      '  name: payments',
      '  replicas: 4',
      '  enabled: true',
      'features:',
      '  - audit',
      '  - metrics',
      '',
    ].join('\n');
    const theirs = [
      'service:',
      '  name: payments',
      '  replicas: 2',
      '  enabled: true',
      '  timeoutMs: 5000',
      'features:',
      '  - audit',
      '  - tracing',
      '',
    ].join('\n');

    const res = mergeStructured3Way('deploy/config.yaml', base, ours, theirs);
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.strategyUsed, 'yaml-3way');
      assert.ok(res.merged.includes('replicas: 4'));
      assert.ok(res.merged.includes('timeoutMs: 5000'));
      assert.ok(res.merged.includes('- metrics'));
      assert.ok(res.merged.includes('- tracing'));
    }

    const conflictTheirs = base.replace('replicas: 2', 'replicas: 8');
    const conflict = mergeStructured3Way('deploy/config.yaml', base, ours, conflictTheirs);
    assert.equal(conflict.ok, false);
    if (!conflict.ok) {
      assert.equal(conflict.conflicts[0]?.entityId, '#/service/replicas');
    }

    assert.deepEqual(checkSymbolWriteScope('deploy/config.yaml', base, ours, new Set(['service', 'features'])), []);
    assert.deepEqual(checkSymbolWriteScope('deploy/config.yaml', base, ours, new Set(['service'])), [
      'deploy/config.yaml#features',
    ]);
  });

  it('merges disjoint SQL CREATE TABLE / CREATE INDEX statements, enforces table symbol locks, and supports custom driver hooks', () => {
    const base = [
      'CREATE TABLE accounts (',
      '  id TEXT PRIMARY KEY,',
      '  balance_cents BIGINT NOT NULL',
      ');',
      '',
    ].join('\n');
    const ours =
      base +
      [
        'CREATE TABLE transfers (',
        '  id TEXT PRIMARY KEY,',
        '  amount_cents BIGINT NOT NULL',
        ');',
        '',
      ].join('\n');
    const theirs =
      base +
      [
        'CREATE INDEX idx_accounts_balance ON accounts (balance_cents);',
        '',
      ].join('\n');

    const res = mergeStructured3Way('db/schema.sql', base, ours, theirs);
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.strategyUsed, 'sql-entity-3way');
      assert.ok(res.merged.includes('CREATE TABLE transfers'));
      assert.ok(res.merged.includes('CREATE INDEX idx_accounts_balance'));
    }
    assert.deepEqual(checkSymbolWriteScope('db/schema.sql', base, ours, new Set(['transfers'])), []);
    assert.deepEqual(checkSymbolWriteScope('db/schema.sql', base, ours, new Set(['accounts'])), [
      'db/schema.sql#transfers',
    ]);

    assert.equal(BUILTIN_POLYGLOT_DRIVERS.length, 5);
    const customDriver: StructuredLanguageDriver = {
      id: 'custom-dsl',
      strategyName: 'external-ast-3way',
      extensions: ['.dsl'],
      extractExportedSymbols: () => [],
      merge3Way: (_b, o, t) => ({ ok: true, merged: `${o.trim()}\n${t.trim()}\n`, strategyUsed: 'external-ast-3way' }),
      checkSymbolWriteScope: () => [],
    };
    const customRes = mergeStructured3Way('rules/policy.dsl', 'rule base', 'rule a', 'rule b', [customDriver]);
    assert.equal(customRes.ok, true);
    if (customRes.ok) {
      assert.equal(customRes.strategyUsed, 'external-ast-3way');
    }
  });
  it('keeps comments, docstrings and blank lines exactly, in every entity driver', () => {
    const cases: { path: string; base: string; ours: string; theirs: string; merged: string }[] = [
      {
        path: 'calc.py',
        base: '# Module header.\n\n# Helper a.\ndef a():\n    """Doc a."""\n    return 1\n\n# Helper b.\ndef b():\n    return 1\n# Trailer.\n',
        ours: '# Module header.\n\n# Helper a.\ndef a():\n    """Doc a."""\n    return 2\n\n# Helper b.\ndef b():\n    return 1\n# Trailer.\n',
        theirs: '# Module header.\n\n# Helper a.\ndef a():\n    """Doc a."""\n    return 1\n\n# Helper b, revised.\ndef b():\n    return 3\n# Trailer.\n',
        merged: '# Module header.\n\n# Helper a.\ndef a():\n    """Doc a."""\n    return 2\n\n# Helper b, revised.\ndef b():\n    return 3\n# Trailer.\n',
      },
      {
        path: 'calc.go',
        base: 'package calc\n\n// A does a.\nfunc A() int { return 1 }\n\n/* B does b. */\nfunc B() int { return 1 }\n',
        ours: 'package calc\n\n// A does a.\nfunc A() int { return 2 }\n\n/* B does b. */\nfunc B() int { return 1 }\n',
        theirs: 'package calc\n\n// A does a.\nfunc A() int { return 1 }\n\n/* B does b. */\nfunc B() int { return 3 }\n',
        merged: 'package calc\n\n// A does a.\nfunc A() int { return 2 }\n\n/* B does b. */\nfunc B() int { return 3 }\n',
      },
      {
        path: 'calc.rs',
        base: '//! Crate docs.\n\n/// Docs for a.\npub fn a() -> i32 { 1 }\n\n// About b.\npub fn b() -> i32 { 1 }\n',
        ours: '//! Crate docs.\n\n/// Docs for a.\npub fn a() -> i32 { 2 }\n\n// About b.\npub fn b() -> i32 { 1 }\n',
        theirs: '//! Crate docs.\n\n/// Docs for a.\npub fn a() -> i32 { 1 }\n\n// About b.\npub fn b() -> i32 { 3 }\n',
        merged: '//! Crate docs.\n\n/// Docs for a.\npub fn a() -> i32 { 2 }\n\n// About b.\npub fn b() -> i32 { 3 }\n',
      },
      {
        path: 'schema.sql',
        base: '-- Users.\nCREATE TABLE users (id int);\n\n/* Orders. */\nCREATE TABLE orders (id int);\n',
        ours: '-- Users.\nCREATE TABLE users (id int, name text);\n\n/* Orders. */\nCREATE TABLE orders (id int);\n',
        theirs: '-- Users.\nCREATE TABLE users (id int);\n\n/* Orders. */\nCREATE TABLE orders (id int, total int);\n',
        merged: '-- Users.\nCREATE TABLE users (id int, name text);\n\n/* Orders. */\nCREATE TABLE orders (id int, total int);\n',
      },
    ];
    for (const c of cases) {
      const res = mergeStructured3Way(c.path, c.base, c.ours, c.theirs);
      assert.ok(res.ok, `${c.path}: ${JSON.stringify(!res.ok && res.conflicts)}`);
      assert.equal(res.merged, c.merged, c.path);
    }

    // A comment edit is a change: one side's comment edit and the other's body edit both land.
    const py = mergeStructured3Way(
      'm.py',
      '# Old note.\ndef f():\n    return 1\n',
      '# New note.\ndef f():\n    return 1\n',
      '# Old note.\ndef f():\n    return 2\n'
    );
    assert.ok(py.ok);
    assert.equal(py.merged, '# New note.\ndef f():\n    return 2\n');
  });

  it('splits Rust raw strings and Postgres dollar quotes only at their real ends', () => {
    const rust = mergeStructured3Way(
      'q.rs',
      'pub fn q() -> &\'static str { r#"select "} ; { "# }\npub fn n() -> i32 { 1 }\n',
      'pub fn q() -> &\'static str { r#"select "} ; { "# }\npub fn n() -> i32 { 2 }\n',
      'pub fn q() -> &\'static str { r##"select "#} ; { "## }\npub fn n() -> i32 { 1 }\n'
    );
    assert.ok(rust.ok, JSON.stringify(!rust.ok && rust.conflicts));
    assert.equal(rust.merged, 'pub fn q() -> &\'static str { r##"select "#} ; { "## }\npub fn n() -> i32 { 2 }\n');

    const sql = mergeStructured3Way(
      'f.sql',
      'CREATE FUNCTION f() RETURNS int AS $body$ SELECT 1; $body$ LANGUAGE sql;\nCREATE TABLE t (id int);\n',
      'CREATE FUNCTION f() RETURNS int AS $body$ SELECT 1; $body$ LANGUAGE sql;\nCREATE TABLE t (id int, a int);\n',
      'CREATE FUNCTION f() RETURNS int AS $body$ SELECT $1; $$; $body$ LANGUAGE sql;\nCREATE TABLE t (id int);\n'
    );
    assert.ok(sql.ok, JSON.stringify(!sql.ok && sql.conflicts));
    assert.equal(
      sql.merged,
      'CREATE FUNCTION f() RETURNS int AS $body$ SELECT $1; $$; $body$ LANGUAGE sql;\nCREATE TABLE t (id int, a int);\n'
    );
  });

  it('merges commented YAML by top-level key, keeping every comment; a non-mapping document merges by lines', () => {
    const res = mergeStructured3Way(
      'svc.yaml',
      '# Service config.\nname: svc  # the name\n\n# Network.\nport: 80\n',
      '# Service config.\nname: svc  # the name\n\n# Network.\nport: 81\n',
      '# Service config.\nname: svc  # the name\n\n# Network.\nport: 80\n\n# Scale.\nreplicas: 2\n'
    );
    assert.ok(res.ok, JSON.stringify(!res.ok && res.conflicts));
    assert.equal(res.strategyUsed, 'yaml-3way');
    assert.equal(res.merged, '# Service config.\nname: svc  # the name\n\n# Network.\nport: 81\n\n# Scale.\nreplicas: 2\n');

    // Two documents in one file: not a single mapping, so a line merge (comments kept as they are).
    const multi = mergeStructured3Way(
      'multi.yaml',
      '# a\nx: 1\n---\ny: 1\n',
      '# a\nx: 2\n---\ny: 1\n',
      '# a\nx: 1\n---\ny: 3\n'
    );
    assert.ok(multi.ok);
    assert.equal(multi.strategyUsed, 'text-merge-3way');
    assert.equal(multi.merged, '# a\nx: 2\n---\ny: 3\n');
  });
});
