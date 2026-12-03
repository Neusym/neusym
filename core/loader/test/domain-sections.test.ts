import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type { KitManifest, WorkspaceConfig } from '@neusym/sdk';
import { resolveWorkspaceDomain } from '../src/index.js';
import { domainSectionConsumers, type DomainSectionConsumer } from '../src/domain-sections.js';
import { repoKitManifests } from './repo-kits.js';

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
    resolve: (options: { kits: readonly KitManifest[]; workspace?: Partial<WorkspaceConfig> }) =>
      resolveWorkspaceDomain({
        workspaceDir: dir,
        workspace: { ...workspace, ...options.workspace },
        packs: [{ manifest: manifest as never, packDir }],
        kits: options.kits,
      }),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

describe('declarative domain sections go to the kits whose configSchema takes them', () => {
  it("the repository's kits take the five sections, each by its own config key", () => {
    // What a workspace loading these kits gets: a kit.json that drops its annotation would leave a
    // pack's section with no taker, refused at boot.
    const expected: Omit<DomainSectionConsumer, 'schema'>[] = [
      { kitId: 'ontology', configKey: 'terms', section: 'ontology', part: 'items', label: 'ontology term', idField: 'canonical', idIgnoresCase: true },
      { kitId: 'ontology', configKey: 'strictEntityTypes', section: 'ontology', part: 'strictEntityTypes', label: 'domain.ontology entry', idField: 'id', idIgnoresCase: false },
      { kitId: 'rules', configKey: 'tables', section: 'rules', part: 'items', label: 'declarative rule table', idField: 'id', idIgnoresCase: false },
      { kitId: 'skills', configKey: 'packages', section: 'skills', part: 'items', label: 'skill package', idField: 'id', idIgnoresCase: false },
      { kitId: 'skills', configKey: 'markdownPackages', section: 'skills', part: 'markdown', label: 'domain.skills entry', idField: 'id', idIgnoresCase: false },
      { kitId: 'intake', configKey: 'triggers', section: 'triggers', part: 'items', label: 'intake trigger', idField: 'id', idIgnoresCase: false },
      { kitId: 'event-router', configKey: 'routes', section: 'eventRoutes', part: 'items', label: 'event-router route', idField: 'id', idIgnoresCase: false },
    ];
    const manifests = repoKitManifests();
    const declared = domainSectionConsumers(manifests).map(({ schema: _schema, ...rest }) => rest);
    // The open-source export leaves the Enterprise kits out (event-router among them): each kit the
    // tree has must still declare its sections.
    const present = expected.filter((c) => manifests.some((k) => k.id === c.kitId));
    assert.ok(present.some((c) => c.kitId === 'rules'), 'the rules kit is in every edition');
    const sortKey = (c: { kitId: string; configKey: string }) => `${c.kitId}/${c.configKey}`;
    assert.deepEqual(
      [...declared].sort((a, b) => sortKey(a).localeCompare(sortKey(b))),
      [...present].sort((a, b) => sortKey(a).localeCompare(sortKey(b)))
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
      assert.throws(() => pack.resolve({ kits: [] }), /domain\.triggers is configured, but no kit this workspace loads takes it/);
    } finally {
      pack.cleanup();
    }
  });

  it("checks each source's values against the taking key's schema before they are merged", () => {
    const rules = repoKitManifests().find((k) => k.id === 'rules')!;
    const pack = withPack({ ruleFiles: ['./controls.json'] }, { 'controls.json': JSON.stringify({ tables: [{ id: 'bad', rules: 'not-a-list' }] }) });
    try {
      assert.throws(() => pack.resolve({ kits: [rules] }), /domain\.rules in pack "p" does not fit kit "rules": kitConfigs\.rules\.tables\[0\]/);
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
