import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { KitManifest } from '@neusym/sdk';

const repoRoot = resolve(import.meta.dirname, '../../../..');

/** Every kit manifest in the repository (kits/<section>/<kit>/kit.json). */
export function repoKitManifests(): KitManifest[] {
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

/** The repository's manifests of the kits with these ids, as a workspace loading them passes them. */
export function repoKits(...ids: readonly string[]): KitManifest[] {
  const all = repoKitManifests();
  return ids.map((id) => {
    const found = all.find((k) => k.id === id);
    if (!found) throw new Error(`No kit "${id}" in the repository.`);
    return found;
  });
}

/**
 * A kit that takes `domain.eventRoutes` as the Enterprise `event-router` kit does (its `routes` key,
 * items named by `id`). The open-source tree has no event-router, so the loader's tests of that
 * section use this stand-in in every edition; domain-sections.test.ts pins the real kit's declaration
 * where the kit is there.
 */
export function eventRoutesTaker(): KitManifest {
  return {
    id: 'event-router',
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
    configSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        routes: {
          type: 'array',
          'x-domainSection': { section: 'eventRoutes', label: 'event-router route' },
          default: [],
          items: { type: 'object', additionalProperties: true, required: ['id'], properties: { id: { type: 'string', minLength: 1 } } },
        },
      },
    } as KitManifest['configSchema'],
  };
}
