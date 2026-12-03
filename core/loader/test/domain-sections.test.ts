import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import type { KitManifest, WorkspaceConfig } from '@neusym/sdk';
import { resolveWorkspaceDomain } from '../src/index.js';
import { domainSectionConsumers, TRANSITIONAL_DOMAIN_SECTION_CONSUMERS } from '../src/domain-sections.js';

const repoRoot = resolve(import.meta.dirname, '../../../..');

/** Every kit manifest in the repository (kits/<section>/<kit>/kit.json). */
function repoKitManifests(): KitManifest[] {
  const kitsDir = join(repoRoot, 'kits');
  const out: KitManifest[] = [];
  for (const section of readdirSync(kitsDir, { withFileTypes: true })) {
    if (!section.isDirectory()) continue;
    for (const kit of readdirSync(join(kitsDir, section.name), { withFileTypes: true })) {
      if (!kit.isDirectory()) continue;
      try {
        out.push(JSON.parse(readFileSync(join(kitsDir, section.name, kit.name, 'kit.json'), 'utf8')) as KitManifest);
      } catch {
        // a folder without a kit.json
      }
    }
  }
  return out;
}

function kitManifest(id: string, properties: Record<string, unknown>): KitManifest {
  return {
    id,
    version: '0.1.0',
    needs: { minLevel: 'review' },
    provides: [],
    requires: [],
    optional: [],
    owns: [],
    collections: [],
    runs: [],
    contributes: [],
    events: { publishes: [], listens: [] },
    configSchema: { type: 'object', additionalProperties: false, properties } as KitManifest['configSchema'],
  };
}

/** A workspace directory with one local pack whose `domain` block is `domain`. */
function withPack(domain: Record<string, unknown>, files: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'neusym-domain-sections-'));
  const packDir = join(dir, 'packs', 'p');
  mkdirSync(packDir, { recursive: true });
  for (const [file, text] of Object.entries(files)) writeFileSync(join(packDir, file), text);
  const manifest = { id: 'p', version: '0.1.0', needsPorts: [], connectors: {}, line: [], domain };
  const workspace: WorkspaceConfig = { level: 'review', profile: 'test', kits: [] };
  return {
    dir,
    resolve: (options: { kits?: readonly KitManifest[]; loadedKitIds?: ReadonlySet<string>; workspace?: Partial<WorkspaceConfig> } = {}) =>
      resolveWorkspaceDomain({
        workspaceDir: dir,
        workspace: { ...workspace, ...options.workspace },
        packs: [{ manifest: manifest as never, packDir }],
        ...(options.kits !== undefined ? { kits: options.kits } : {}),
        ...(options.loadedKitIds !== undefined ? { loadedKitIds: options.loadedKitIds } : {}),
      }),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

describe('declarative domain sections go to the kits whose configSchema takes them', () => {
  it("the transitional table is what the repository's kits declare, no more and no less", () => {
    // Enterprise kits are not in the open-source tree: there the table is held to the kits it has.
    const manifests = repoKitManifests();
    const present = new Set(manifests.map((m) => m.id));
    const declared = domainSectionConsumers(manifests).map(({ schema: _schema, ...rest }) => rest);
    const sortKey = (c: { kitId: string; configKey: string }) => `${c.kitId}/${c.configKey}`;
    assert.deepEqual(
      [...declared].sort((a, b) => sortKey(a).localeCompare(sortKey(b))),
      TRANSITIONAL_DOMAIN_SECTION_CONSUMERS.filter((c) => present.has(c.kitId)).sort((a, b) => sortKey(a).localeCompare(sortKey(b)))
    );
  });

  it('given the kit manifests, a section goes to whichever kit takes it, by its own key', () => {
    const glossary = kitManifest('glossary', {
      entries: {
        type: 'array',
        'x-domainSection': { section: 'ontology', label: 'glossary entry', idField: 'canonical', idIgnoresCase: true },
        default: [],
        items: { type: 'object', additionalProperties: true, properties: { canonical: { type: 'string' } } },
      },
      strict: { type: 'boolean', 'x-domainSection': { section: 'ontology', part: 'strictEntityTypes' } },
    });
    const pack = withPack({ ontology: { strictEntityTypes: true, terms: [{ canonical: 'Invoice' }] } });
    try {
      const resolved = pack.resolve({ kits: [glossary], workspace: { kitConfigs: { glossary: { entries: [{ canonical: 'Order' }] } } } });
      assert.equal(Object.hasOwn(resolved.kitConfigs, 'ontology'), false, 'no kit is known by id');
      assert.deepEqual(resolved.kitConfigs, { glossary: { entries: [{ canonical: 'Invoice' }, { canonical: 'Order' }], strict: true } });

      // Two sources naming one item are refused, by the taking kit's id field and label.
      const dup = withPack({ ontology: { terms: [{ canonical: 'Invoice' }, { canonical: ' invoice ' }] } });
      try {
        assert.throws(() => dup.resolve({ kits: [glossary] }), /Duplicate glossary entry "invoice" declared in pack "p"/);
      } finally {
        dup.cleanup();
      }
    } finally {
      pack.cleanup();
    }
  });

  it('given the kit manifests, a section no loaded kit takes is refused', () => {
    const pack = withPack({ triggers: [{ id: 't1' }] });
    try {
      assert.throws(() => pack.resolve({ kits: [kitManifest('other', {})] }), /domain\.triggers is configured, but no kit this workspace loads takes it/);
      // Without manifests, the transitional table names the kit.
      assert.throws(() => pack.resolve({ loadedKitIds: new Set(['other']) }), /does not load kit "intake"/);
    } finally {
      pack.cleanup();
    }
  });

  it("checks each source's values against the taking key's schema before they are merged", () => {
    const rules = repoKitManifests().find((k) => k.id === 'rules')!;
    const pack = withPack({ ruleFiles: ['./controls.json'] }, { 'controls.json': JSON.stringify({ tables: [{ id: 'bad', rules: 'not-a-list' }] }) });
    try {
      assert.throws(() => pack.resolve({ kits: [rules] }), /domain\.rules in pack "p" does not fit kit "rules": kitConfigs\.rules\.tables\[0\]/);
      // The transitional path leaves the shape to the kernel at boot, as before.
      assert.equal((pack.resolve({ loadedKitIds: new Set(['rules']) }).kitConfigs.rules?.tables as unknown[]).length, 1);
    } finally {
      pack.cleanup();
    }
  });

  it('refuses an annotation naming an unknown section or part, or on a key of the wrong type', () => {
    const bad = (properties: Record<string, unknown>) => () => domainSectionConsumers([kitManifest('k', properties)]);
    assert.throws(bad({ x: { type: 'array', 'x-domainSection': { section: 'nope' } } }), /must be an object naming a domain section/);
    assert.throws(bad({ x: { type: 'array', 'x-domainSection': { section: 'rules', part: 'markdown' } } }), /has no part "markdown"/);
    assert.throws(bad({ x: { type: 'string', 'x-domainSection': { section: 'rules' } } }), /needs a config key of type array/);
  });
});
