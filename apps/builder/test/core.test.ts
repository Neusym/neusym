import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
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
    // Every kit folder in the checkout: all of them in the monorepo, the open-source ones in the public export.
    const kitsRoot = join(ROOT, 'kits');
    const kitDirs = readdirSync(kitsRoot)
      .filter((section) => statSync(join(kitsRoot, section)).isDirectory())
      .flatMap((section) => readdirSync(join(kitsRoot, section)).filter((id) => existsSync(join(kitsRoot, section, id, 'kit.json'))));
    assert.equal(catalog.kits.filter((k) => kitDirs.includes(k.id)).length, kitDirs.length);
    // Any other package that exports a kit.json is a kit too: here, the demo product's example kit.
    const example = catalog.kits.filter((k) => !kitDirs.includes(k.id));
    assert.deepEqual(example.map((k) => [k.packageName, k.section]), [['@neusym/example-status-report', 'other']]);
    const harness = catalog.byId('harness')!;
    assert.equal(harness.section, 'runtime');
    assert.equal(harness.edition, 'oss');
    assert.ok(harness.provides.includes('executor@1'));
    // EE kits are not in the open-source checkout; there, every kit must read as open source.
    const policyEngine = catalog.byId('policy-engine');
    if (policyEngine) assert.equal(policyEngine.edition, 'ee');
    // (The example kit is no edition's package: it is checked above.)
    else assert.deepEqual(catalog.kits.filter((k) => kitDirs.includes(k.id) && k.edition !== 'oss').map((k) => k.id), []);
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
    assert.match(text, /^level: review +# the agent may read, search and answer/m);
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
      '  tasks:',
      '    allowedCreateRoles: [eval]',
      '  custom:',
      '    mode: fast',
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
    // Settings of a kit that is in stay, settings of an installed kit that is not in go (plan would
    // refuse them), settings of a kit not installed here stay.
    assert.deepEqual(back.kitConfigs, { tasks: { allowedCreateRoles: ['eval'] }, custom: { mode: 'fast' } });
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

describe('environment repository', () => {
  it('writes YAML the loader reads back to the same value', async () => {
    const { toYaml } = await import('../src/yaml-out.js');
    const value = {
      plain: 'claude-opus-5-5',
      tricky: ['yes', 'a: b', '#x', ' lead', '0755', 'true', 'x, y', 'multi\nline', ''],
      nested: { list: [{ a: 1, b: [true, null] }, [1, 2]], empty: {}, none: [] },
      'odd key': 2.5,
    };
    assert.deepEqual(parseYaml(toYaml(value)), value);
  });

  it('writes a pack the plan accepts, reads it back, and keeps README notes in the README', async () => {
    const { parsePackArgs } = await import('../src/tools.js');
    const { readPack, packEntry } = await import('../src/pack.js');
    const { readNotes } = await import('../src/repo.js');
    const { modelBinding } = await import('../src/models.js');
    const { DraftSession } = await import('../src/session.js');
    const { withBinding, withPack } = await import('../src/draft.js');
    const dir = join(scratch, 'repo');
    const { pack, problems } = parsePackArgs({
      id: 'support-docs',
      workKind: 'support',
      terms: [{ canonical: 'Refund', aliases: ['money back'] }],
      skills: [{ id: 'answer', title: 'Answer from the docs', triggers: ['how'], body: '1. Search.\n2. Quote.' }],
      agentInstructions: 'You answer from the docs only.',
      agentMaxSteps: 6,
      trials: [{ name: 'refund-window', prompt: 'How long can I ask for a refund?', outputIncludes: ['30 days'] }],
    });
    assert.deepEqual(problems, []);
    assert.deepEqual(parsePackArgs({ id: 'Bad Id', trials: [{ name: 'x' }] }).problems.length, 2);
    const session = new DraftSession(dir, catalog, ROOT, { gitInit: false });
    const kits = [...ids(levelBaseline(catalog, 'review', ['harness']).kits), 'ontology', 'skills', 'evals'];
    const notes = { title: 'Support bot', purpose: 'Answers from the docs --> never "<" changes.', kitReasons: { harness: 'runs it' }, todo: ['Load the docs.'] };
    const plan = await session.update(
      (p) => ({ draft: withPack(withBinding(withKits(p.draft, catalog, kits), 'model', modelBinding({ source: 'subscription' })), packEntry('support-docs')), pack: pack!, notes }),
      'builder'
    );
    assert.ok(plan.ok, JSON.stringify(plan));
    assert.deepEqual(readPack(dir, 'support-docs'), pack);
    assert.deepEqual(readNotes(dir), notes);
    const readme = readFileSync(join(dir, 'README.md'), 'utf8');
    for (const want of ['# Support bot', '`review`', 'claude-opus-5-5 through the claude CLI', '| `harness` |', '**Trial cases**', '## Still To Do', '- Load the docs.']) {
      assert.ok(readme.includes(want), want);
    }
    const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { dependencies: Record<string, string> };
    assert.equal(pkg.dependencies['@neusym/kit-evals'], '^0.1.0');
    assert.equal(pkg.dependencies['@neusym/driver-model-claude-cli'], '^0.1.0');
    assert.equal(readFileSync(join(dir, '.gitignore'), 'utf8'), 'node_modules/\n.neusym/\n*.bak\n');
    assert.ok([...session.changedFiles].includes('packs/support-docs/domain/agents/default.md'));
    // A new session finds the pack and the notes again.
    const again = new DraftSession(dir, catalog, ROOT, { gitInit: false });
    assert.deepEqual(again.project.pack, pack);
    assert.deepEqual(again.project.notes, notes);
    // A README the person wrote is never replaced.
    writeFileSync(join(dir, 'README.md'), '# Mine\n');
    await again.update((p) => ({ ...p, notes: { ...p.notes, title: 'Other' } }), 'builder');
    assert.equal(readFileSync(join(dir, 'README.md'), 'utf8'), '# Mine\n');
  });
});

describe('environment repository edges', () => {
  it('starts git in the new folder even when GIT_DIR points at another repository', async () => {
    const { writeRepoFiles } = await import('../src/repo.js');
    const other = mkdtempSync(join(tmpdir(), 'neusym-build-other-git-'));
    const dir = mkdtempSync(join(tmpdir(), 'neusym-build-git-'));
    const saved = process.env.GIT_DIR;
    process.env.GIT_DIR = join(other, '.git');
    try {
      const res = writeRepoFiles(readDraft(dir), catalog, {}, undefined, undefined);
      assert.equal(res.gitInit, true);
      assert.ok(existsSync(join(dir, '.git', 'HEAD')), 'the new folder got its repository');
      assert.ok(!existsSync(join(other, '.git')), 'the repository GIT_DIR names was not touched');
    } finally {
      if (saved === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = saved;
      rmSync(other, { recursive: true, force: true });
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('opens a folder whose pack is broken, so the pack can be written again', async () => {
    const { DraftSession } = await import('../src/session.js');
    const dir = join(scratch, 'broken-pack');
    mkdirSync(join(dir, 'packs', 'p'), { recursive: true });
    writeFileSync(join(dir, 'workspace.yaml'), 'level: review\nprofile: test\npacks: ["./packs/p/pack.yaml"]\nkits: []\n');
    writeFileSync(join(dir, 'packs', 'p', 'pack.yaml'), '# The p domain pack, written by neusym-build.\nid: p\nversion: "0.1.0"\ndomain:\n  skillFiles: ["./domain/skills/gone.md"]\n');
    const session = new DraftSession(dir, catalog, ROOT, { gitInit: false });
    assert.equal(session.project.pack, undefined);
    assert.match(session.loadProblems[0] ?? '', /Could not read the pack in packs\/p/);
  });

  it('says so when readme_write cannot change a README the person wrote', async () => {
    const { DraftSession } = await import('../src/session.js');
    const { builderTools } = await import('../src/tools.js');
    const dir = join(scratch, 'own-readme');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'README.md'), '# Mine\n');
    const session = new DraftSession(dir, catalog, ROOT, { gitInit: false });
    const tool = builderTools(session).find((t) => t.name === 'readme_write')!;
    const res = (await tool.execute({ title: 'T' }, { ctx: {} } as never)) as { data: Record<string, unknown> };
    assert.equal(res.data.written, false);
    assert.match(String(res.data.why), /person's own/);
    assert.equal(readFileSync(join(dir, 'README.md'), 'utf8'), '# Mine\n');
  });

  it('binds the scripted model by name, so the local profile does not fall back to its real model', async () => {
    const { modelBinding, describeModel } = await import('../src/models.js');
    const { withBinding } = await import('../src/draft.js');
    const dir = join(scratch, 'scripted-local');
    const d = withBinding(withKits({ ...readDraft(dir), profile: 'local' }, catalog, ids(levelBaseline(catalog, 'review', ['harness']).kits)), 'model', modelBinding({ source: 'scripted' }));
    writeDraft(d, catalog, false);
    const plan = await planDraft(readDraft(dir), ROOT);
    assert.ok(plan.ok && plan.drivers.model === 'model-scripted', JSON.stringify(plan));
    assert.equal(describeModel(d).real, false);
  });
});
