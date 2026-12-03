import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { KitMigration } from '@neusym/sdk';
import { CODE_KIT_MIGRATION_MISSING, CODE_KIT_SCHEMA_DOWNGRADE_FORBIDDEN, resolveMigrationChain } from '../src/index.js';

const step = (fromVersion: number, toVersion: number): KitMigration => ({
  fromVersion,
  toVersion,
  migrate: () => undefined,
});

const path = (chain: readonly KitMigration[]): string[] => chain.map((m) => `${m.fromVersion}->${m.toVersion}`);

describe('resolveMigrationChain: the shortest path of declared steps from the stored version to the target', () => {
  it('walks consecutive steps', () => {
    assert.deepEqual(path(resolveMigrationChain('k', 1, 3, [step(2, 3), step(1, 2)])), ['1->2', '2->3']);
    assert.deepEqual(resolveMigrationChain('k', 2, 2, [step(1, 2)]), []);
  });

  it('does not take a jump past the target when smaller steps reach it', () => {
    assert.deepEqual(path(resolveMigrationChain('k', 1, 3, [step(1, 4), step(1, 2), step(2, 3), step(3, 4)])), ['1->2', '2->3']);
  });

  it('does not take a jump into a dead end when another step leads on', () => {
    assert.deepEqual(path(resolveMigrationChain('k', 1, 4, [step(1, 3), step(1, 2), step(2, 4)])), ['1->2', '2->4']);
  });

  it('takes the fewest steps, a direct jump over a longer walk', () => {
    assert.deepEqual(path(resolveMigrationChain('k', 1, 4, [step(1, 2), step(2, 3), step(3, 4), step(1, 4)])), ['1->4']);
    assert.deepEqual(path(resolveMigrationChain('k', 2, 5, [step(2, 3), step(3, 5), step(2, 4), step(4, 5), step(1, 5)])), [
      '2->4',
      '4->5',
    ]);
  });

  it('refuses a target no path reaches, a downgrade, and a step that does not move forward', () => {
    assert.throws(() => resolveMigrationChain('k', 1, 4, [step(1, 2), step(3, 4)]), { code: CODE_KIT_MIGRATION_MISSING });
    assert.throws(() => resolveMigrationChain('k', 1, 3, [step(1, 4)]), { code: CODE_KIT_MIGRATION_MISSING });
    assert.throws(() => resolveMigrationChain('k', 3, 2, [step(2, 3)]), { code: CODE_KIT_SCHEMA_DOWNGRADE_FORBIDDEN });
    assert.throws(() => resolveMigrationChain('k', 1, 3, [step(1, 3), step(2, 2)]), { code: CODE_KIT_MIGRATION_MISSING });
    assert.throws(() => resolveMigrationChain('k', 1, 3, [step(1, 1.5)]), { code: CODE_KIT_MIGRATION_MISSING });
  });
});
