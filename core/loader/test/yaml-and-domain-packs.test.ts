import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  CODE_DOMAIN_FILE_DIGEST_MISMATCH,
  CODE_PACKAGE_NOT_IN_LOCK,
  collectWorkspaceDomainLockFiles,
  computeWorkspaceDigestLock,
  createDigestLockVerifier,
  loadPackManifest,
  loadWorkspaceConfig,
  loadWorkspacePackManifests,
  MAX_YAML_NODES,
  PACK_MANIFEST_SCHEMA,
  parseMarkdownFrontmatter,
  parseYaml,
  planWorkspacePacks,
  readConfigFile,
  resolveWorkspaceDomain,
  verifyWorkspaceDomainLock,
  verifyWorkspacePackPackages,
} from '../src/index.js';
import { PLATFORM_LEVEL_POLICY } from '@neusym/contract-levels';
import { eventRoutesTaker, repoKits } from './repo-kits.js';

describe('@neusym/loader YAML parser & declarative Domain Packs', () => {
  it('parses block mappings, compact sequences, multiline flow collections, block scalars, and colons in values', () => {
    const doc = parseYaml(`
# Workspace config in YAML
level: review
profile: test
url: https://api.example.com/v1
secretRef: vault?:MODEL_API_KEY
port: tools@1
enabled: true
disabled: false
nothing: null
count: 42
ratio: 1.25
tags:
  - legal
  - compliance
flowList: [
  "a, b",
  'c''d',
  10,
  { nested: [true, false] }
]
rules:
  - id: r1
    when:
      argIn:
        contract.jurisdiction: [US-DE, UK]
      argGte:
        contract.valueUsd: 50000
    notes: |-
      Line one
      Line two
  - id: r2
    summary: >-
      Folded
      paragraph
      text
`) as Record<string, unknown>;

    assert.equal(doc.level, 'review');
    assert.equal(doc.url, 'https://api.example.com/v1');
    assert.equal(doc.secretRef, 'vault?:MODEL_API_KEY');
    assert.equal(doc.port, 'tools@1');
    assert.equal(doc.enabled, true);
    assert.equal(doc.disabled, false);
    assert.equal(doc.nothing, null);
    assert.equal(doc.count, 42);
    assert.equal(doc.ratio, 1.25);
    assert.deepEqual(doc.tags, ['legal', 'compliance']);
    assert.deepEqual(doc.flowList, ['a, b', "c'd", 10, { nested: [true, false] }]);
    const rules = doc.rules as Record<string, unknown>[];
    assert.equal(rules.length, 2);
    assert.equal(rules[0]!.notes, 'Line one\nLine two');
    assert.equal(rules[1]!.summary, 'Folded paragraph text');
  });

  it('reads plain scalars as the YAML 1.2 core schema does, and refuses numbers YAML tools read differently', () => {
    assert.deepEqual(
      parseYaml(`
nulls: [null, Null, NULL, ~]
trues: [true, True, TRUE]
falses: [false, False, FALSE]
enabled: False
numbers: [0, -0.5, +1, 1., .5, 1e3, 0x1F, 0o17]
strings: [yes, no, on, off, 1_000, 0x, 0o8, Truely, nullable, 1.2.3, '0755', "True"]
`),
      {
        nulls: [null, null, null, null],
        trues: [true, true, true],
        falses: [false, false, false],
        enabled: false,
        numbers: [0, -0.5, 1, 1, 0.5, 1000, 31, 15],
        strings: ['yes', 'no', 'on', 'off', '1_000', '0x', '0o8', 'Truely', 'nullable', '1.2.3', '0755', 'True'],
      }
    );
    assert.throws(() => parseYaml('mode: 0755'), /ambiguous number "0755".*octal/);
    assert.throws(() => parseYaml('list: [1, -007]'), /ambiguous number "-007"/);
    assert.throws(() => parseYaml('limit: .inf'), /not a finite number/);
    assert.throws(() => parseYaml('limit: -.Inf'), /not a finite number/);
    assert.throws(() => parseYaml('x: .NaN'), /not a finite number/);
    assert.throws(() => parseYaml('id: 123456789012345678901'), /cannot be held exactly/);
    assert.throws(() => parseYaml('big: 1e999'), /cannot be held exactly/);
  });

  it('reads a compact sequence item whose content starts further right than the next column', () => {
    assert.deepEqual(parseYaml('items:\n  -   name: a\n      kind: x\n  -   name: b\n'), {
      items: [{ name: 'a', kind: 'x' }, { name: 'b' }],
    });
    assert.deepEqual(parseYaml('-  a: 1\n   b: 2\n'), [{ a: 1, b: 2 }]);
    assert.deepEqual(parseYaml('-   - x\n    - y\n- - z\n'), [['x', 'y'], ['z']]);
    // Keys that do not line up with the first one are still refused.
    assert.throws(() => parseYaml('-   a: 1\n  b: 2\n'), /line 2/);
    // A long run of nested compact items reads in linear time.
    const nested = Array.from({ length: 50_000 }, (_, i) => `- - x${i}`).join('\n');
    const started = Date.now();
    assert.equal((parseYaml(nested) as unknown[]).length, 50_000);
    assert.ok(Date.now() - started < 2_000, `took ${Date.now() - started} ms`);
  });

  it('reads comments, keys and brackets past an apostrophe, and quotes that span lines of a flow collection', () => {
    // An apostrophe inside a plain scalar does not open a quote that hides what follows.
    assert.deepEqual(parseYaml("note: it's fine # a comment\n"), { note: "it's fine" });
    assert.deepEqual(parseYaml("it's: here\n"), { "it's": 'here' });
    assert.deepEqual(parseYaml("tags: [it's, fine]\n"), { tags: ["it's", 'fine'] });
    assert.deepEqual(parseYaml("key: 'a # b' # c\n"), { key: 'a # b' });
    // A quoted scalar that continues on the next line keeps its "#"; a comment after it is dropped.
    assert.deepEqual(parseYaml('key: ["a\n  # b", c # comment\n  ]\n'), { key: ['a # b', 'c'] });
    assert.deepEqual(parseYaml("key: ['it''s\n  fine', x # comment\n  ]\n"), { key: ["it's fine", 'x'] });
    assert.deepEqual(parseYaml('key: [\n  "a # not a comment",\n  b, # a comment\n  # a comment line\n  c\n]\n'), {
      key: ['a # not a comment', 'b', 'c'],
    });
    // A long flow collection reads in linear time.
    const long = 'key: [\n' + Array.from({ length: 50_000 }, (_, i) => `  item${i}, # note ${i}`).join('\n') + '\n]\n';
    const started = Date.now();
    assert.equal(((parseYaml(long) as { key: unknown[] }).key).length, 50_000);
    assert.ok(Date.now() - started < 2_000, `took ${Date.now() - started} ms`);
  });

  it('refuses a document with more values than the cap, in block and flow style alike', () => {
    const items = (n: number) => Array.from({ length: n }, (_, i) => `- v${i}`).join('\n');
    assert.equal((parseYaml(items(100), 'ok.yaml', { maxNodes: 100 }) as unknown[]).length, 100);
    assert.throws(() => parseYaml(items(101), 'big.yaml', { maxNodes: 100 }), /big\.yaml:101: the document holds more than 100 values/);
    assert.throws(() => parseYaml(`a: [${'1, '.repeat(100)}1]`, undefined, { maxNodes: 100 }), /more than 100 values/);
    assert.throws(() => parseYaml(Array.from({ length: 101 }, (_, i) => `k${i}: 1`).join('\n'), undefined, { maxNodes: 100 }), /more than 100 values/);
    assert.equal(MAX_YAML_NODES, 1_000_000);
  });

  it('reads one document: a second document or content after "..." is refused', () => {
    assert.deepEqual(parseYaml('---\na: 1\n...\n'), { a: 1 });
    assert.deepEqual(parseYaml('# head\n---\na: 1\n...\n# tail\n'), { a: 1 });
    assert.equal(parseYaml('---\n'), null);
    assert.deepEqual(parseYaml('text: |\n  ---\n  ...\n'), { text: '---\n...\n' });
    assert.throws(() => parseYaml('a: 1\n---\nb: 2\n', 'two.yaml'), /two\.yaml:2: a second YAML document/);
    assert.throws(() => parseYaml('---\na: 1\n---\na: 2\n'), /line 3: a second YAML document/);
    assert.throws(() => parseYaml('a: 1\n...\nb: 2\n'), /line 3: content after the document end marker/);
    assert.throws(() => parseYaml('a: 1\n...\n---\nb: 2\n'), /a second YAML document/);
  });

  it('refuses tabs, duplicate keys, prototype keys, and anchors/aliases/tags', () => {
    assert.throws(() => parseYaml('a:\n\tb: 1'), /tabs/i);
    assert.throws(() => parseYaml('a: 1\na: 2'), /duplicate mapping key/i);
    assert.throws(() => parseYaml('__proto__: { polluted: true }'), /forbidden mapping key/i);
    assert.throws(() => parseYaml('a: &anchor 1'), /anchor\/alias\/tag/i);
    assert.throws(() => parseYaml('a: *alias'), /anchor\/alias\/tag/i);
    assert.throws(() => parseYaml('a: !!js/function foo'), /anchor\/alias\/tag/i);
  });

  it('refuses prototype keys in JSON config files too, at any depth', () => {
    const dir = mkdtempSync(join(tmpdir(), 'neusym-json-proto-'));
    try {
      const write = (name: string, text: string): string => {
        writeFileSync(join(dir, name), text);
        return join(dir, name);
      };
      const nested = write('nested.json', '{"kitConfigs": {"__proto__": {"isAdmin": true}}}');
      assert.throws(() => readConfigFile(nested), /nested\.json: forbidden key "__proto__"/);
      assert.throws(() => readConfigFile(write('ctor.json', '{"a": [{"constructor": {"prototype": {}}}]}')), /forbidden key "(constructor|prototype)"/);
      assert.throws(() => readConfigFile(write('top.json', '{"prototype": 1}')), /forbidden key "prototype"/);
      assert.deepEqual(readConfigFile(write('ok.json', '{"level": "review", "kits": ["a"], "proto": 1}')), {
        level: 'review',
        kits: ['a'],
        proto: 1,
      });
      assert.equal(({} as Record<string, unknown>).isAdmin, undefined);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('parses Markdown documents with YAML frontmatter', () => {
    const parsed = parseMarkdownFrontmatter(`---
name: contract-analyst
model: gpt-legal
toolAllowlist:
  - dms.read
  - dms.search
maxSteps: 6
activate: true
---
Review contracts carefully and cite clause numbers.
`);
    assert.equal(parsed.frontmatter.name, 'contract-analyst');
    assert.deepEqual(parsed.frontmatter.toolAllowlist, ['dms.read', 'dms.search']);
    assert.equal(parsed.frontmatter.maxSteps, 6);
    assert.equal(parsed.frontmatter.activate, true);
    assert.equal(parsed.body, 'Review contracts carefully and cite clause numbers.');
  });

  it('ends frontmatter at a line that is "---" alone, and reads empty frontmatter as no fields', () => {
    assert.deepEqual(parseMarkdownFrontmatter('---\n---\nJust a body.\n'), { frontmatter: {}, body: 'Just a body.' });
    assert.deepEqual(parseMarkdownFrontmatter('---\n# nothing yet\n\n---\nBody'), { frontmatter: {}, body: 'Body' });
    // A block scalar may hold "---" (indented, so it never ends the frontmatter); a closing line may have trailing spaces.
    const doc = parseMarkdownFrontmatter('---\nname: notes\ntemplate: |\n  ---\n  title: x\n  ---\n--- \n# Body\n');
    assert.deepEqual(doc.frontmatter, { name: 'notes', template: '---\ntitle: x\n---\n' });
    assert.equal(doc.body, '# Body');
    assert.deepEqual(parseMarkdownFrontmatter('---\nname: x\n---').frontmatter, { name: 'x' });
    assert.throws(() => parseMarkdownFrontmatter('---\nname: x\n'), /missing closing YAML frontmatter delimiter/);
    assert.throws(() => parseMarkdownFrontmatter('---\n- a\n---\n'), /must be a mapping object/);
    assert.throws(() => parseMarkdownFrontmatter('---\nnull\n---\n'), /must be a mapping object/);
  });

  it('loads workspace.yaml, refuses ambiguous json+yaml directories, and rejects escaping/duplicate/dead domain assets', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'neusym-yaml-ws-'));
    try {
      const wsDir = join(tmp, 'ws');
      const packDir = join(wsDir, 'packs', 'legal');
      const outside = join(tmp, 'outside.yaml');
      mkdirSync(join(packDir, 'rules'), { recursive: true });
      mkdirSync(join(packDir, 'skills'), { recursive: true });
      writeFileSync(outside, 'terms: []\n', 'utf8');

      writeFileSync(
        join(wsDir, 'workspace.yaml'),
        `level: review
profile: test
packs:
  - ./packs/legal/pack.yaml
kits:
  - "@neusym/kit-ontology"
  - "@neusym/kit-rules"
  - "@neusym/kit-skills"
`,
        'utf8'
      );
      writeFileSync(
        join(packDir, 'pack.yaml'),
        `id: legal-pack
version: 0.1.0
minLevel: review
needsPorts:
  - tools@1
connectors: {}
line:
  - review
domain:
  ontologyFiles:
    - ./ontology.yaml
  ruleFiles:
    - ./rules/controls.yaml
  skillFiles:
    - ./skills/nda.md
`,
        'utf8'
      );
      writeFileSync(
        join(packDir, 'ontology.yaml'),
        `strictEntityTypes: true
terms:
  - canonical: Contract
    aliases: [MSA, NDA]
    requiredFields: [contractId]
    fieldTypes:
      valueUsd: number
`,
        'utf8'
      );
      writeFileSync(
        join(packDir, 'rules', 'controls.yaml'),
        `id: legal-controls
domain: law
rules:
  - id: cap
    point: action.authorize
    decision: require_approval
    code: LEGAL_APPROVAL
    reason: High value contract requires partner sign-off.
    when:
      argGte:
        contract.valueUsd: 50000
`,
        'utf8'
      );
      writeFileSync(
        join(packDir, 'skills', 'nda.md'),
        `---
id: nda-review
workKind: legal
title: NDA Review
triggers:
  - nda
  - confidentiality
---
Check mutual obligations and survival term.
`,
        'utf8'
      );

      const ws = loadWorkspaceConfig(wsDir);
      assert.equal(ws.level, 'review');
      const packs = loadWorkspacePackManifests(wsDir, ws.packs);
      assert.equal(packs.length, 1);
      assert.equal(loadPackManifest(join(packDir, 'pack.yaml')).id, 'legal-pack');

      const resolved = resolveWorkspaceDomain({
        workspaceDir: wsDir,
        workspace: ws,
        packs,
        kits: repoKits('ontology', 'rules', 'skills'),
      });
      assert.equal((resolved.kitConfigs.ontology?.terms as unknown[]).length, 1);
      assert.equal((resolved.kitConfigs.rules?.tables as unknown[]).length, 1);
      assert.equal((resolved.kitConfigs.skills?.markdownPackages as unknown[]).length, 1);

      // Missing target kit fails closed (no dead domain config)
      assert.throws(
        () =>
          resolveWorkspaceDomain({
            workspaceDir: wsDir,
            workspace: ws,
            packs,
            kits: repoKits('ontology'),
          }),
        /domain\.rules is configured, but no kit this workspace loads takes it/i
      );

      // Path traversal outside packDir is refused
      assert.throws(
        () =>
          resolveWorkspaceDomain({
            workspaceDir: wsDir,
            workspace: { ...ws, domain: { ontologyFiles: ['../outside.yaml'] } },
            kits: repoKits('ontology'),
          }),
        /escapes/i
      );

      // Symlink pointing outside baseDir is refused
      symlinkSync(outside, join(wsDir, 'escape-link.yaml'));
      assert.throws(
        () =>
          resolveWorkspaceDomain({
            workspaceDir: wsDir,
            workspace: { ...ws, domain: { ontologyFiles: ['./escape-link.yaml'] } },
            kits: repoKits('ontology'),
          }),
        /points outside/i
      );

      // Ambiguous workspace.json + workspace.yaml fails closed
      writeFileSync(join(wsDir, 'workspace.json'), '{"level":"empty","profile":"test","kits":[]}', 'utf8');
      assert.throws(() => loadWorkspaceConfig(wsDir), /multiple workspace config files/i);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("pins a path pack's files outside the workspace folder, and leaves an npm pack's files to its package digest wherever it is installed", () => {
    const tmp = mkdtempSync(join(tmpdir(), 'neusym-outside-pack-lock-'));
    try {
      const repo = join(tmp, 'repo');
      const wsDir = join(repo, 'workspaces', 'team');
      const teamPack = join(repo, 'packs', 'dev');
      const npmPack = join(repo, 'packs', 'acme');
      for (const d of [wsDir, join(teamPack, 'skills'), join(npmPack, 'skills'), join(repo, 'node_modules', '@acme')]) {
        mkdirSync(d, { recursive: true });
      }
      writeFileSync(
        join(teamPack, 'team.pack.yaml'),
        'id: team\nversion: 0.1.0\nconnectors: {}\ndomain:\n  skillFiles:\n    - ./skills/team.md\n',
        'utf8'
      );
      writeFileSync(join(teamPack, 'skills', 'team.md'), '---\nid: team-way\ntriggers: [team]\n---\nWork the team way.\n', 'utf8');
      // An npm pack linked from a folder outside node_modules, as a monorepo installs its own packages.
      writeFileSync(
        join(npmPack, 'package.json'),
        JSON.stringify({ name: '@acme/pack-x', version: '1.0.0', type: 'module', exports: { './pack.yaml': './pack.yaml' } }),
        'utf8'
      );
      writeFileSync(
        join(npmPack, 'pack.yaml'),
        'id: acme-x\nversion: 1.0.0\nconnectors: {}\ndomain:\n  skillFiles:\n    - ./skills/acme.md\n',
        'utf8'
      );
      writeFileSync(join(npmPack, 'skills', 'acme.md'), '---\nid: acme-way\ntriggers: [acme]\n---\nWork the acme way.\n', 'utf8');
      symlinkSync(npmPack, join(repo, 'node_modules', '@acme', 'pack-x'), 'dir');
      writeFileSync(
        join(wsDir, 'workspace.yaml'),
        'level: review\nprofile: test\npacks:\n  - ../../packs/dev/team.pack.yaml\n  - "@acme/pack-x@1.0.0"\nkits:\n  - "@neusym/kit-skills"\n',
        'utf8'
      );

      const repoRoot = join(import.meta.dirname, '../../../..');
      const lock = computeWorkspaceDigestLock({ workspaceDir: wsDir, levelPolicy: PLATFORM_LEVEL_POLICY, fallbackDirs: [repoRoot] });
      assert.deepEqual(Object.keys(lock.domainFiles ?? {}), [
        '../../packs/dev/skills/team.md',
        '../../packs/dev/team.pack.yaml',
        'workspace.yaml',
      ]);
      assert.ok(lock.packages['@acme/pack-x@1.0.0'], "the npm pack's files are pinned by its package digest");

      const ws = loadWorkspaceConfig(wsDir);
      const packs = loadWorkspacePackManifests(wsDir, ws.packs, [repoRoot]);
      const resolved = resolveWorkspaceDomain({ workspaceDir: wsDir, workspace: ws, packs, kits: repoKits('skills') });
      const lockFiles = () => collectWorkspaceDomainLockFiles(wsDir, ws, packs, resolved.files);
      verifyWorkspaceDomainLock(lock, wsDir, lockFiles());
      writeFileSync(join(teamPack, 'skills', 'team.md'), '---\nid: team-way\ntriggers: [team]\n---\nTAMPERED.\n', 'utf8');
      assert.throws(
        () => verifyWorkspaceDomainLock(lock, wsDir, lockFiles()),
        (err: unknown) =>
          (err as { code?: unknown; path?: unknown }).code === CODE_DOMAIN_FILE_DIGEST_MISMATCH &&
          (err as { path?: unknown }).path === '../../packs/dev/skills/team.md'
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('pins a profile given by path, inside or outside the workspace folder', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'neusym-path-profile-lock-'));
    try {
      const repoRoot = join(import.meta.dirname, '../../../..');
      const wsDir = join(tmp, 'workspaces', 'team');
      mkdirSync(join(tmp, 'profiles'), { recursive: true });
      mkdirSync(wsDir, { recursive: true });
      const profileText = readFileSync(join(repoRoot, 'profiles', 'test.profile.json'), 'utf8');
      writeFileSync(join(tmp, 'profiles', 'team.profile.json'), profileText, 'utf8');
      writeFileSync(join(wsDir, 'own.profile.json'), profileText, 'utf8');
      const lockWith = (profile: string) => {
        writeFileSync(join(wsDir, 'workspace.yaml'), `level: review\nprofile: ${profile}\nkits:\n  - "@neusym/kit-skills"\n`, 'utf8');
        return computeWorkspaceDigestLock({ workspaceDir: wsDir, levelPolicy: PLATFORM_LEVEL_POLICY, fallbackDirs: [repoRoot] });
      };

      assert.deepEqual(Object.keys(lockWith('../../profiles/team.profile.json').domainFiles ?? {}), [
        '../../profiles/team.profile.json',
        'workspace.yaml',
      ]);
      assert.deepEqual(Object.keys(lockWith('./own.profile.json').domainFiles ?? {}), ['own.profile.json', 'workspace.yaml']);
      // A named profile is a platform package, not a workspace file.
      assert.deepEqual(Object.keys(lockWith('test').domainFiles ?? {}), ['workspace.yaml']);

      const lock = lockWith('../../profiles/team.profile.json');
      const ws = loadWorkspaceConfig(wsDir);
      const files = () => collectWorkspaceDomainLockFiles(wsDir, ws, [], []);
      verifyWorkspaceDomainLock(lock, wsDir, files());
      writeFileSync(join(tmp, 'profiles', 'team.profile.json'), profileText.replace('"test"', '"test" '), 'utf8');
      assert.throws(
        () => verifyWorkspaceDomainLock(lock, wsDir, files()),
        (err: unknown) => (err as { code?: unknown }).code === CODE_DOMAIN_FILE_DIGEST_MISMATCH
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('loads npm-packaged Domain Packs, hashes them in digest locks, and refuses tampered local domainFiles', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'neusym-npm-domain-pack-'));
    try {
      const wsDir = join(tmp, 'ws');
      const pkgDir = join(wsDir, 'node_modules', '@acme', 'pack-compliance');
      mkdirSync(join(pkgDir, 'rules'), { recursive: true });
      mkdirSync(join(wsDir, 'local-skills'), { recursive: true });

      writeFileSync(
        join(pkgDir, 'package.json'),
        JSON.stringify(
          {
            name: '@acme/pack-compliance',
            version: '1.2.0',
            type: 'module',
            exports: {
              './pack.yaml': './pack.yaml',
            },
          },
          null,
          2
        ),
        'utf8'
      );
      writeFileSync(
        join(pkgDir, 'pack.yaml'),
        `id: acme-compliance
version: 1.2.0
minLevel: review
needsPorts:
  - tools@1
connectors: {}
domain:
  ruleFiles:
    - ./rules/controls.yaml
`,
        'utf8'
      );
      writeFileSync(
        join(pkgDir, 'rules', 'controls.yaml'),
        `id: compliance-controls
domain: finance
rules:
  - id: cap
    point: action.authorize
    decision: require_approval
    code: FINANCE_CAP
    reason: Transfers >= 10000 require approval.
    when:
      argGte:
        amount: 10000
`,
        'utf8'
      );
      writeFileSync(
        join(wsDir, 'local-skills', 'audit.md'),
        `---
id: audit-checklist
triggers: [audit]
---
Verify ledger reconciliation.
`,
        'utf8'
      );
      writeFileSync(
        join(wsDir, 'workspace.yaml'),
        `level: review
profile: test
packs:
  - "@acme/pack-compliance@1.2.0"
kits:
  - "@neusym/kit-rules"
  - "@neusym/kit-skills"
domain:
  skillFiles:
    - ./local-skills/audit.md
`,
        'utf8'
      );

      const ws = loadWorkspaceConfig(wsDir);
      const loadedPacks = loadWorkspacePackManifests(wsDir, ws.packs);
      assert.equal(loadedPacks.length, 1);
      assert.equal(loadedPacks[0]!.isPath, false);
      assert.equal(loadedPacks[0]!.packageName, '@acme/pack-compliance');
      assert.equal(loadedPacks[0]!.manifest.id, 'acme-compliance');

      // Wrong version spec fails closed
      assert.throws(() => loadWorkspacePackManifests(wsDir, ['@acme/pack-compliance@9.0.0']), /version 1\.2\.0/i);

      // planWorkspacePacks resolves npm pack manifests cleanly
      const planned = planWorkspacePacks({
        workspaceDir: wsDir,
        level: 'review',
        portProviders: new Set(['tools@1']),
        packs: ws.packs,
      });
      assert.equal(planned.packs[0]!.id, 'acme-compliance');

      // Resolved domain merges npm pack rules + workspace local skills
      const resolved = resolveWorkspaceDomain({
        workspaceDir: wsDir,
        workspace: ws,
        packs: loadedPacks,
        kits: repoKits('rules', 'skills'),
      });
      assert.equal((resolved.kitConfigs.rules?.tables as unknown[]).length, 1);
      assert.equal((resolved.kitConfigs.skills?.markdownPackages as unknown[]).length, 1);

      // Digest lock pins BOTH the npm pack package AND local workspace domainFiles
      const repoRoot = join(import.meta.dirname, '../../../..');
      const lock = computeWorkspaceDigestLock({
        workspaceDir: wsDir,
        levelPolicy: PLATFORM_LEVEL_POLICY,
        fallbackDirs: [repoRoot],
      });
      assert.ok(lock.packages['@acme/pack-compliance@1.2.0'], 'npm domain pack must be in lock.packages');
      assert.ok(lock.domainFiles?.['local-skills/audit.md'], 'local domain skill must be in lock.domainFiles');
      assert.ok(lock.domainFiles?.['workspace.yaml'], 'workspace.yaml with inline domain must be in lock.domainFiles');

      // Pack verification passes with lock, refuses without lock entry
      await verifyWorkspacePackPackages(loadedPacks, createDigestLockVerifier(lock));
      await assert.rejects(
        () => verifyWorkspacePackPackages(loadedPacks, createDigestLockVerifier({ packages: {} })),
        (err: unknown) => (err as { code?: unknown })?.code === CODE_PACKAGE_NOT_IN_LOCK
      );

      // Domain file lock passes cleanly, then refuses tampering
      const lockFiles = collectWorkspaceDomainLockFiles(wsDir, ws, loadedPacks, resolved.files);
      verifyWorkspaceDomainLock(lock, wsDir, lockFiles);

      writeFileSync(
        join(wsDir, 'local-skills', 'audit.md'),
        `---
id: audit-checklist
triggers: [audit]
---
TAMPERED INSTRUCTIONS
`,
        'utf8'
      );
      assert.throws(
        () => verifyWorkspaceDomainLock(lock, wsDir, lockFiles),
        (err: unknown) => (err as { code?: unknown })?.code === CODE_DOMAIN_FILE_DIGEST_MISMATCH
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('resolves domain.eventRouteFiles and inline domain.eventRoutes into kitConfigs["event-router"].routes and rejects duplicates or unloaded kit', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'neusym-event-routes-'));
    try {
      const wsDir = join(tmp, 'ws');
      mkdirSync(join(wsDir, 'routes'), { recursive: true });
      writeFileSync(
        join(wsDir, 'routes', 'ops.yaml'),
        `routes:
  - id: billing-triage
    description: Inspect unexpected billing events
    mode: hybrid
    on: external.event.received
    where:
      payload.eventType: billing.alert
    target:
      promptTemplate: "Triage {{routeId}} for {{id}}"
      workerRole: triage
`,
        'utf8'
      );
      writeFileSync(
        join(wsDir, 'workspace.yaml'),
        `level: review
profile: test
kits:
  - "@neusym/kit-event-router"
domain:
  eventRouteFiles:
    - ./routes/ops.yaml
  eventRoutes:
    - id: schedule-check
      description: Periodic review trigger
      mode: rule
      on: schedule.tick
      target:
        promptTemplate: "Run periodic check {{id}}"
`,
        'utf8'
      );

      const ws = loadWorkspaceConfig(wsDir);
      const resolved = resolveWorkspaceDomain({
        workspaceDir: wsDir,
        workspace: ws,
        kits: [eventRoutesTaker()],
      });
      const routes = resolved.kitConfigs['event-router']?.routes as Array<{ id: string }>;
      assert.equal(routes.length, 2);
      assert.deepEqual(
        routes.map((r) => r.id),
        ['billing-triage', 'schedule-check']
      );

      // Missing event-router kit fails closed
      assert.throws(
        () =>
          resolveWorkspaceDomain({
            workspaceDir: wsDir,
            workspace: ws,
            kits: repoKits('intake'),
          }),
        /domain\.eventRoutes is configured, but no kit this workspace loads takes it/i
      );

      // Duplicate route id across file + inline fails closed
      const dupWs = {
        ...ws,
        domain: {
          ...ws.domain,
          eventRoutes: [
            {
              id: 'billing-triage',
              description: 'Duplicate id',
              mode: 'rule',
              on: 'schedule.tick',
              target: { promptTemplate: 'Dup' },
            },
          ],
        },
      };
      assert.throws(
        () =>
          resolveWorkspaceDomain({
            workspaceDir: wsDir,
            workspace: dupWs,
            kits: [eventRoutesTaker()],
          }),
        /Duplicate event-router route id/i
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('resolves domain.seeds.trialSuiteFiles and inline trialSuites, pins the file in the lock, and rejects malformed or duplicate suites', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'neusym-trial-suites-'));
    try {
      const wsDir = join(tmp, 'ws');
      mkdirSync(join(wsDir, 'trials'), { recursive: true });
      writeFileSync(
        join(wsDir, 'trials', 'basics.yaml'),
        `trialSuites:
  - suite: basics
    description: Starting cases
    heldOut: true
    cases:
      - name: "  totals-match  "
        input:
          prompt: Add the three figures and report the total.
          procedureInput:
            world: ledger-small
        check:
          expect:
            status: completed
      - name: checked-by-verifier
        input:
          prompt: Close the period.
          workerRole: eval
        check:
          verify:
            procedureInput:
              archiveArtifactId:
                $fromTrial: artifactId
          evidence:
            - path: passed
              equals: true
`,
        'utf8'
      );
      writeFileSync(
        join(wsDir, 'workspace.yaml'),
        `level: review
profile: test
kits:
  - "@neusym/kit-evals"
domain:
  seeds:
    trialSuiteFiles:
      - ./trials/basics.yaml
    trialSuites:
      - suite: inline-suite
        cases:
          - name: one
            input:
              prompt: Say done.
            check:
              expect:
                status: completed
`,
        'utf8'
      );

      const ws = loadWorkspaceConfig(wsDir);
      const resolved = resolveWorkspaceDomain({ workspaceDir: wsDir, workspace: ws, kits: [] });
      assert.deepEqual(
        resolved.seeds.trialSuites.map((s) => s.suite),
        ['basics', 'inline-suite']
      );
      const basics = resolved.seeds.trialSuites[0]!;
      assert.equal(basics.description, 'Starting cases');
      assert.equal(basics.heldOut, true);
      // Names are trimmed; input and check are carried as declared for the evals provider to validate.
      assert.deepEqual(
        basics.cases.map((c) => c.name),
        ['totals-match', 'checked-by-verifier']
      );
      assert.deepEqual(basics.cases[0]!.input, {
        prompt: 'Add the three figures and report the total.',
        procedureInput: { world: 'ledger-small' },
      });
      assert.deepEqual(basics.cases[1]!.check, {
        verify: { procedureInput: { archiveArtifactId: { $fromTrial: 'artifactId' } } },
        evidence: [{ path: 'passed', equals: true }],
      });
      assert.equal(resolved.seeds.trialSuites[1]!.heldOut, undefined);

      // The suite file is a domain asset: it is listed for the lock like every other seed file.
      const lockFiles = collectWorkspaceDomainLockFiles(wsDir, ws, [], resolved.files);
      assert.ok(
        lockFiles.some((f) => f.endsWith(join('trials', 'basics.yaml'))),
        'trialSuiteFiles must be pinned by the workspace lock'
      );

      const withSuites = (trialSuites: readonly Record<string, unknown>[]) => ({
        ...ws,
        domain: { seeds: { trialSuites } },
      });
      const goodCase = { name: 'one', input: { prompt: 'p' }, check: { expect: { status: 'completed' } } };
      const refuses = (trialSuites: readonly Record<string, unknown>[], pattern: RegExp): void => {
        assert.throws(
          () => resolveWorkspaceDomain({ workspaceDir: wsDir, workspace: withSuites(trialSuites), kits: [] }),
          pattern
        );
      };

      refuses([{ suite: 'has space', cases: [goodCase] }], /requires "suite" of 1-64 letters/);
      refuses([{ suite: 's', cases: [] }], /non-empty "cases" array/);
      refuses([{ suite: 's', heldOut: 'yes', cases: [goodCase] }], /heldOut must be a boolean/);
      refuses([{ suite: 's', cases: [{ ...goodCase, name: ' ' }] }], /non-empty string "name"/);
      refuses([{ suite: 's', cases: [goodCase, { ...goodCase, name: ' one ' }] }], /declares case name "one" twice/);
      refuses([{ suite: 's', cases: [{ ...goodCase, input: { prompt: '' } }] }], /non-empty string "prompt"/);
      // A check that checks nothing would pass every attempt.
      refuses([{ suite: 's', cases: [{ ...goodCase, check: {} }] }], /at least one of expect, evidence, or verify/);
      refuses([{ suite: 's', cases: [{ ...goodCase, check: { evidence: [] } }] }], /at least one of expect, evidence, or verify/);

      // One source owns a suite: the same suite in the file and inline is refused.
      assert.throws(
        () =>
          resolveWorkspaceDomain({
            workspaceDir: wsDir,
            workspace: {
              ...ws,
              domain: {
                seeds: {
                  trialSuiteFiles: ['./trials/basics.yaml'],
                  trialSuites: [{ suite: 'basics', cases: [goodCase] }],
                },
              },
            },
            kits: [],
          }),
        /Duplicate seeded trialSuite "basics"/
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('reads credential ref seeds from files and inline, pins the files, and refuses a ref that could carry a secret or share a target', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'neusym-credential-ref-seeds-'));
    try {
      const wsDir = join(tmp, 'ws');
      mkdirSync(join(wsDir, 'seeds'), { recursive: true });
      writeFileSync(
        join(wsDir, 'seeds', 'refs.yaml'),
        `credentialRefs:
  - id: " ticketing-token "
    target: ticketing
    vaultKey: TICKETING_TOKEN
    ttlSeconds: 900
`,
        'utf8'
      );
      writeFileSync(
        join(wsDir, 'workspace.yaml'),
        `level: review
profile: test
kits:
  - "@neusym/kit-secrets"
domain:
  seeds:
    credentialRefFiles:
      - ./seeds/refs.yaml
    credentialRefs:
      - id: db
        target: reports-db
        vaultKey: database/creds/reports
        dynamic: true
`,
        'utf8'
      );

      const ws = loadWorkspaceConfig(wsDir);
      const resolved = resolveWorkspaceDomain({ workspaceDir: wsDir, workspace: ws, kits: [] });
      assert.deepEqual(resolved.seeds.credentialRefs, [
        { id: 'ticketing-token', target: 'ticketing', vaultKey: 'TICKETING_TOKEN', ttlSeconds: 900 },
        { id: 'db', target: 'reports-db', vaultKey: 'database/creds/reports', dynamic: true },
      ]);
      const lockFiles = collectWorkspaceDomainLockFiles(wsDir, ws, [], resolved.files);
      assert.ok(
        lockFiles.some((f) => f.endsWith(join('seeds', 'refs.yaml'))),
        'credentialRefFiles must be pinned by the workspace lock'
      );

      const good = { id: 'r', target: 't', vaultKey: 'K' };
      const refuses = (credentialRefs: readonly Record<string, unknown>[], pattern: RegExp): void => {
        assert.throws(
          () =>
            resolveWorkspaceDomain({ workspaceDir: wsDir, workspace: { ...ws, domain: { seeds: { credentialRefs } } }, kits: [] }),
          pattern
        );
      };
      // A seed names where a secret is kept, never the secret.
      refuses([{ ...good, value: 'hunter2' }], /unknown keys "value".*never a secret value/);
      refuses([{ ...good, id: ' ' }], /non-empty string "id"/);
      refuses([{ id: 'r', target: 't' }], /requires non-empty string "vaultKey"/);
      refuses([{ ...good, target: '' }], /requires non-empty string "target"/);
      refuses([{ ...good, ttlSeconds: 0 }], /ttlSeconds must be a positive integer/);
      refuses([{ ...good, dynamic: 'yes' }], /dynamic must be a boolean/);
      refuses([good, { ...good, target: 'other' }], /Duplicate seeded credentialRef id "r"/);
      // One target leases one vault key.
      refuses([good, { ...good, id: 'r2', vaultKey: 'K2' }], /credentialRefs "r" and "r2" .*both name target "t"/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('validates pack manifests against pack.schema.json keys and types at load and plan time', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'neusym-pack-schema-'));
    try {
      const writeAndLoad = (filename: string, content: string) => {
        const p = join(tmp, filename);
        writeFileSync(p, content, 'utf8');
        return loadPackManifest(p);
      };

      // Unknown top-level key (e.g. typo `domian:`) is refused instead of silently ignored
      assert.throws(
        () => writeAndLoad('typo-top.yaml', 'id: demo\nversion: 0.1.0\ndomian:\n  skillFiles: []\n'),
        /Invalid pack manifest.*\.domian: unknown config key/i
      );
      // Unknown key inside `domain` or `domain.seeds` is refused
      assert.throws(
        () => writeAndLoad('typo-domain.yaml', 'id: demo\nversion: 0.1.0\ndomain:\n  seds: {}\n'),
        /Invalid pack manifest.*\.domain\.seds: unknown config key/i
      );
      assert.throws(
        () => writeAndLoad('typo-seed.yaml', 'id: demo\nversion: 0.1.0\ndomain:\n  seeds:\n    agentDef: []\n'),
        /Invalid pack manifest.*\.domain\.seeds\.agentDef: unknown config key/i
      );
      // Bad field values are refused
      assert.throws(
        () => writeAndLoad('bad-id.yaml', 'id: Bad_ID\nversion: 0.1.0\n'),
        /Invalid pack manifest/
      );
      assert.throws(
        () => writeAndLoad('bad-level.yaml', 'id: demo\nversion: 0.1.0\nminLevel: admin\n'),
        /Invalid pack manifest/
      );
      assert.throws(
        () => writeAndLoad('bad-port.yaml', 'id: demo\nversion: 0.1.0\nneedsPorts:\n  - tools\n'),
        /Invalid pack manifest/
      );
      // Inline domain objects (ontology, rules, seeds) remain accepted with arbitrary item keys
      const inlinePack = writeAndLoad(
        'inline.yaml',
        `id: inline-demo
version: 0.1.0
domain:
  ontology:
    terms: []
  rules:
    - id: r-1
      domain: ops
      rules: []
  seeds:
    defectDefinitions:
      - id: d-1
        title: Example
        severity: low
`
      );
      assert.equal(inlinePack.id, 'inline-demo');

      // Keep PACK_MANIFEST_SCHEMA keys aligned with schemas/pack.schema.json
      const repoRoot = join(import.meta.dirname, '../../../..');
      const jsonSchema = JSON.parse(readFileSync(join(repoRoot, 'schemas/pack.schema.json'), 'utf8')) as {
        properties: Record<string, unknown> & {
          domain: {
            properties: Record<string, unknown> & {
              seeds: { properties: Record<string, unknown> };
            };
          };
        };
      };
      assert.deepEqual(
        Object.keys(PACK_MANIFEST_SCHEMA.properties).sort(),
        Object.keys(jsonSchema.properties).sort()
      );
      const domainProps = PACK_MANIFEST_SCHEMA.properties.domain!.properties!;
      assert.deepEqual(Object.keys(domainProps).sort(), Object.keys(jsonSchema.properties.domain.properties).sort());
      const seedProps = domainProps.seeds!.properties!;
      assert.deepEqual(
        Object.keys(seedProps).sort(),
        Object.keys(jsonSchema.properties.domain.properties.seeds.properties).sort()
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('warns about a key in an agent definition no agent definition has, which is dropped as before', () => {
    const wsDir = mkdtempSync(join(tmpdir(), 'neusym-agentdef-keys-'));
    try {
      mkdirSync(join(wsDir, 'agents'));
      writeFileSync(
        join(wsDir, 'agents', 'writer.md'),
        '---\nname: writer\nmodel: m-1\nefort: high\ndescription: Writes things\n---\nWrite the change.\n',
        'utf8'
      );
      writeFileSync(join(wsDir, 'agents', 'checker.md'), '---\nname: checker\neffort: low\n---\nCheck the change.\n', 'utf8');
      writeFileSync(
        join(wsDir, 'workspace.yaml'),
        `level: review
profile: test
kits: []
domain:
  seeds:
    agentDefFiles:
      - ./agents/writer.md
      - ./agents/checker.md
    agentDefs:
      - name: reviewer-a
        instructions: Review the change.
        maxStep: 4
`,
        'utf8'
      );
      const resolved = resolveWorkspaceDomain({ workspaceDir: wsDir, workspace: loadWorkspaceConfig(wsDir), kits: [] });
      // The seeds read as before: the unknown keys are dropped.
      assert.deepEqual(
        resolved.seeds.agentDefs.map((d) => [d.name, d.effort, d.maxSteps]),
        [
          ['writer', undefined, undefined],
          ['checker', 'low', undefined],
          ['reviewer-a', undefined, undefined],
        ]
      );
      assert.deepEqual(resolved.warnings, [
        'workspace:./agents/writer.md: agent definition "writer" has keys no agent definition has, ignored: description, efort',
        'workspace.domain.seeds.agentDefs: agent definition "reviewer-a" has a key no agent definition has, ignored: maxStep',
      ]);
    } finally {
      rmSync(wsDir, { recursive: true, force: true });
    }
  });
});
