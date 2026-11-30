import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseYaml } from '@neusym/loader';
import { levelBaseline, loadKitCatalog } from '../src/catalog.js';
import { draftKitIds, readDraft, renderDraft, toggleKit, withKits, writeDraft } from '../src/draft.js';
import { planDraft, planErrors } from '../src/plan.js';

const ROOT = fileURLToPath(new URL('../../../..', import.meta.url));
const catalog = loadKitCatalog(ROOT, [ROOT]);
const ids = (kits: readonly { id: string }[]) => kits.map((k) => k.id).sort();
const scratch = mkdtempSync(join(tmpdir(), 'neusym-build-core-'));
after(() => rmSync(scratch, { recursive: true, force: true }));

describe('kit catalog', () => {
  it('lists every installed kit with its section, edition and grant requests', () => {
    assert.equal(catalog.kits.length, 61);
    const harness = catalog.byId('harness')!;
    assert.equal(harness.section, 'runtime');
    assert.equal(harness.edition, 'oss');
    assert.ok(harness.provides.includes('executor@1'));
    assert.equal(catalog.byId('policy-engine')!.edition, 'ee');
    assert.deepEqual(catalog.byId('worker-pool')!.grants, ['contextIssuer']);
    assert.deepEqual(catalog.byId('tenancy')!.grants, ['systemStore']);
    assert.equal(catalog.bySpec('@neusym/kit-budget@0.1.0')?.id, 'budget');
    assert.equal(catalog.bySpec('@neusym/kit-budget')?.id, 'budget');
  });

  it('builds each level from the kits the docs list for it', () => {
    const review = ['budget', 'injection-guard', 'secrets', 'tasks', 'tenancy', 'tool-gateway'];
    const draft = [...review, 'artifacts', 'completion-gate', 'goals', 'validators'];
    const execute = [...draft, 'action-gate', 'audit-ledger', 'operation-journal'];
    const commit = [...execute, 'approvals'];
    assert.deepEqual(ids(levelBaseline(catalog, 'review').kits), review.sort());
    assert.deepEqual(ids(levelBaseline(catalog, 'draft').kits), draft.sort());
    assert.deepEqual(ids(levelBaseline(catalog, 'execute').kits), execute.sort());
    assert.deepEqual(ids(levelBaseline(catalog, 'commit').kits), commit.sort());
    const b = levelBaseline(catalog, 'review', ['harness']);
    assert.ok(b.kits.some((k) => k.id === 'harness'));
    assert.deepEqual(b.grants, { systemStore: ['tenancy'] });
    assert.deepEqual(b.unmet, []);
    assert.ok(b.reasons.budget!.some((r) => r.includes('budget@1')));
  });
});

describe('draft file', () => {
  it('starts empty, writes YAML that plans, and toggles kits with their grants', async () => {
    const dir = join(scratch, 'fresh');
    let d = readDraft(dir);
    assert.equal(d.existed, false);
    assert.equal((await planDraft(d, ROOT)).ok, false);
    d = withKits(d, catalog, ids(levelBaseline(catalog, 'review', ['harness']).kits));
    writeDraft(d, catalog, false);
    const text = readFileSync(d.file, 'utf8');
    assert.match(text, /^level: review$/m);
    assert.match(text, /# runtime\n {2}- "@neusym\/kit-harness@0\.1\.0"/);
    assert.match(text, /systemStore: \[tenancy\]/);
    const plan = await planDraft(readDraft(dir), ROOT);
    assert.ok(plan.ok, JSON.stringify(plan));

    d = toggleKit(readDraft(dir), catalog, 'worker-pool');
    assert.deepEqual(d.grants.contextIssuer, ['worker-pool']);
    d = toggleKit(toggleKit(d, catalog, 'worker-pool'), catalog, 'budget');
    assert.equal(d.grants.contextIssuer, undefined);
    writeDraft(d, catalog, true);
    const refused = await planDraft(readDraft(dir), ROOT);
    assert.equal(refused.ok, false);
    assert.ok(!refused.ok && refused.errors.some((e) => e.startsWith('[Z5]') && e.includes('budget@1')), JSON.stringify(refused));
  });

  it('keeps the fields it does not own and backs up a file it did not write', () => {
    const dir = join(scratch, 'existing');
    const original = [
      '# hand-written',
      'level: draft',
      'profile: ./profiles/mine.json',
      'packs: [./pack]',
      'kits:',
      '  - "@neusym/kit-tasks@0.1.0"',
      '  - "@acme/kit-custom@1.0.0"',
      'grants:',
      '  systemStore: [tenancy, custom]',
      'kitConfigs:',
      '  budget:',
      '    defaultLimits: { maxCostUsd: 2.5 }',
      'observe: { capture: metadata, "odd key": "a: b" }',
      '',
    ].join('\n');
    writeDraftFile(dir, original);
    const d = readDraft(dir);
    assert.equal(d.level, 'draft');
    assert.deepEqual(draftKitIds(d, catalog), ['tasks']);
    const next = toggleKit(d, catalog, 'secrets');
    assert.ok(next.kits.includes('@acme/kit-custom@1.0.0'), 'an unknown kit stays');
    // `custom` is not installed here, so its grant stays; `tenancy` is installed but not in the list.
    assert.deepEqual(next.grants.systemStore, ['custom']);
    const { backup } = writeDraft(next, catalog, false);
    assert.equal(readFileSync(backup!, 'utf8'), original);
    const back = parseYaml(readFileSync(d.file, 'utf8')) as Record<string, unknown>;
    assert.deepEqual(back.packs, ['./pack']);
    assert.deepEqual(back.kitConfigs, { budget: { defaultLimits: { maxCostUsd: 2.5 } } });
    assert.deepEqual(back.observe, { capture: 'metadata', 'odd key': 'a: b' });
    assert.equal(back.profile, './profiles/mine.json');
    assert.equal(writeDraft(next, catalog, true).backup, undefined);
  });

  it('writes JSON when the workspace file is JSON', () => {
    const dir = join(scratch, 'json');
    writeDraftFile(dir, JSON.stringify({ level: 'review', profile: 'test', kits: [], observe: { sessions: false } }), 'workspace.json');
    const d = toggleKit(readDraft(dir), catalog, 'tasks');
    assert.equal(d.format, 'json');
    const parsed = JSON.parse(renderDraft(d, catalog)) as Record<string, unknown>;
    assert.deepEqual(parsed.kits, ['@neusym/kit-tasks@0.1.0']);
    assert.deepEqual(parsed.observe, { sessions: false });
  });

  it('splits a composition failure into one error per line', () => {
    assert.deepEqual(planErrors('Workspace composition failed with 2 error(s):\n  [Z5] a\n  [Z4] b'), ['[Z5] a', '[Z4] b']);
    assert.deepEqual(planErrors('Kit "x" not found.'), ['Kit "x" not found.']);
  });
});

function writeDraftFile(dir: string, text: string, name = 'workspace.yaml'): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, name), text);
}
