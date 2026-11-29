import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  BUILTIN_POLYGLOT_DRIVERS,
  checkSymbolWriteScope,
  extractExportedSymbols,
  mergeStructured3Way,
  type StructuredLanguageDriver,
} from '../src/structured-merge.js';

describe('WP 4.1: Polyglot AST 3-Way Merge & Symbol Locking (Python, Go, Rust, YAML, SQL)', () => {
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
});
