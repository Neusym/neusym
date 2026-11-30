import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { locateWorkspaceConfigFile, parseYaml } from '@neusym/loader';
import type { AuthorityLevel } from '@neusym/sdk';
import { LEVELS, SECTIONS, type GrantName, type KitCatalog } from './catalog.js';
import { yamlLines, yamlString } from './yaml-out.js';

export type KitSettings = Readonly<Record<string, unknown>>;

/**
 * The workspace file being built. The builder owns `level`, `profile`, `packs`, `kits`, `grants`,
 * `kitConfigs` (kit settings) and `bindingOverrides` (driver bindings such as the model); every
 * other top-level field (observe, domain, connectorConfigs...) is kept as it was read.
 */
export interface Draft {
  readonly dir: string;
  /** The workspace file: the one found in `dir`, else `dir/workspace.yaml`. */
  readonly file: string;
  readonly format: 'yaml' | 'json';
  /** Whether `file` existed when the draft was read. */
  readonly existed: boolean;
  readonly level: AuthorityLevel;
  readonly profile: string;
  /** Workspace `packs` entries (relative paths or package specs). */
  readonly packs: readonly string[];
  /** Workspace `kits` entries (package specs), in file order. */
  readonly kits: readonly string[];
  readonly grants: Readonly<Partial<Record<GrantName, readonly string[]>>>;
  /** Kit settings by kit id. */
  readonly kitConfigs: Readonly<Record<string, KitSettings>>;
  /** Driver bindings by port (`model`, `mcp-transport`...). */
  readonly bindingOverrides: Readonly<Record<string, unknown>>;
  readonly extra: Readonly<Record<string, unknown>>;
}

const OWNED = new Set(['level', 'profile', 'packs', 'kits', 'grants', 'kitConfigs', 'bindingOverrides']);

function isMap(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/** Reads the workspace file in `dir`, or starts an empty `review` draft on the `test` profile. */
export function readDraft(dir: string): Draft {
  const abs = resolve(dir);
  const located = existsSync(abs) ? locateWorkspaceConfigFile(abs) : join(abs, 'workspace.json');
  const existed = existsSync(located);
  const file = existed ? located : join(abs, 'workspace.yaml');
  const format = file.endsWith('.json') ? 'json' : 'yaml';
  const empty: Draft = { dir: abs, file, format, existed, level: 'review', profile: 'test', packs: [], kits: [], grants: {}, kitConfigs: {}, bindingOverrides: {}, extra: {} };
  if (!existed) return empty;
  const raw = readFileSync(file, 'utf8');
  const parsed = (format === 'json' ? JSON.parse(raw) : parseYaml(raw, file)) as Record<string, unknown> | null;
  if (!isMap(parsed)) throw new Error(`${file} does not hold a mapping.`);
  const level = (LEVELS as readonly string[]).includes(String(parsed.level)) ? (parsed.level as AuthorityLevel) : 'review';
  const grants: Partial<Record<GrantName, string[]>> = {};
  const g = isMap(parsed.grants) ? parsed.grants : {};
  for (const name of ['systemStore', 'contextIssuer'] as const) {
    if (Array.isArray(g[name])) grants[name] = (g[name] as unknown[]).map(String);
  }
  const extra: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(parsed)) if (!OWNED.has(k)) extra[k] = v;
  // Grants other than the two the builder manages are kept too.
  const otherGrants = Object.fromEntries(Object.entries(g).filter(([k]) => k !== 'systemStore' && k !== 'contextIssuer'));
  if (Object.keys(otherGrants).length > 0) extra.grants = otherGrants;
  const kitConfigs: Record<string, KitSettings> = {};
  if (isMap(parsed.kitConfigs)) for (const [k, v] of Object.entries(parsed.kitConfigs)) if (isMap(v)) kitConfigs[k] = v;
  return {
    ...empty,
    level,
    profile: typeof parsed.profile === 'string' ? parsed.profile : 'test',
    packs: Array.isArray(parsed.packs) ? parsed.packs.map(String) : [],
    kits: Array.isArray(parsed.kits) ? parsed.kits.map(String) : [],
    grants,
    kitConfigs,
    bindingOverrides: isMap(parsed.bindingOverrides) ? parsed.bindingOverrides : {},
    extra,
  };
}

/** The kit ids of a draft that are installed, in draft order; unknown specs are skipped. */
export function draftKitIds(draft: Draft, catalog: KitCatalog): string[] {
  return draft.kits.map((s) => catalog.bySpec(s)?.id).filter((id): id is string => id !== undefined);
}

/**
 * A draft with `kits` set to these kit ids (plus any entries the catalog does not know). Grants
 * follow the kits, and settings of installed kits that left are dropped (plan refuses settings for
 * a kit the workspace does not load).
 */
export function withKits(draft: Draft, catalog: KitCatalog, ids: readonly string[]): Draft {
  const wanted = new Set(ids);
  const unknown = draft.kits.filter((s) => catalog.bySpec(s) === undefined);
  const specs = [...catalog.kits.filter((k) => wanted.has(k.id)).map((k) => k.spec), ...unknown];
  const kitConfigs = Object.fromEntries(Object.entries(draft.kitConfigs).filter(([id]) => catalog.byId(id) === undefined || wanted.has(id)));
  return { ...draft, kits: specs, grants: syncGrants(draft, catalog, [...wanted]), kitConfigs };
}

/** Adds kits that need a grant to it and drops grants of kits that left; other names are kept. */
function syncGrants(draft: Draft, catalog: KitCatalog, ids: readonly string[]): Partial<Record<GrantName, readonly string[]>> {
  const out: Partial<Record<GrantName, readonly string[]>> = {};
  for (const g of ['systemStore', 'contextIssuer'] as const) {
    const kept = (draft.grants[g] ?? []).filter((id) => catalog.byId(id) === undefined || ids.includes(id));
    const needed = ids.filter((id) => catalog.byId(id)?.grants.includes(g));
    const names = [...new Set([...kept, ...needed])];
    if (names.length > 0) out[g] = names;
  }
  return out;
}

export function toggleKit(draft: Draft, catalog: KitCatalog, id: string): Draft {
  const ids = draftKitIds(draft, catalog);
  return withKits(draft, catalog, ids.includes(id) ? ids.filter((k) => k !== id) : [...ids, id]);
}

/** Sets (or, with an empty object, removes) one kit's settings. */
export function withKitSettings(draft: Draft, kitId: string, settings: KitSettings): Draft {
  const kitConfigs = { ...draft.kitConfigs };
  if (Object.keys(settings).length === 0) delete kitConfigs[kitId];
  else kitConfigs[kitId] = settings;
  return { ...draft, kitConfigs };
}

/** Sets (or, with undefined, removes) one port's driver binding. */
export function withBinding(draft: Draft, port: string, binding: Readonly<Record<string, unknown>> | undefined): Draft {
  const bindingOverrides = { ...draft.bindingOverrides };
  if (binding === undefined) delete bindingOverrides[port];
  else bindingOverrides[port] = binding;
  return { ...draft, bindingOverrides };
}

export function withPack(draft: Draft, entry: string): Draft {
  return draft.packs.includes(entry) ? draft : { ...draft, packs: [...draft.packs, entry] };
}

/** The workspace object, owned fields first, in the order people read them. */
function workspaceObject(draft: Draft): Record<string, unknown> {
  const grants = Object.fromEntries(Object.entries(draft.grants).filter(([, v]) => v !== undefined && v.length > 0));
  const extraGrants = isMap(draft.extra.grants) ? draft.extra.grants : {};
  const obj: Record<string, unknown> = { level: draft.level, profile: draft.profile };
  if (draft.packs.length > 0) obj.packs = [...draft.packs];
  obj.kits = [...draft.kits];
  if (Object.keys(grants).length > 0 || Object.keys(extraGrants).length > 0) obj.grants = { ...extraGrants, ...grants };
  if (Object.keys(draft.kitConfigs).length > 0) obj.kitConfigs = draft.kitConfigs;
  if (Object.keys(draft.bindingOverrides).length > 0) obj.bindingOverrides = draft.bindingOverrides;
  for (const [k, v] of Object.entries(draft.extra)) if (k !== 'grants') obj[k] = v;
  return obj;
}

const LEVEL_NOTE: Readonly<Record<AuthorityLevel, string>> = {
  review: 'read, search and answer; every write is blocked',
  draft: 'may save drafts; a task closes only with evidence',
  execute: 'routine live writes, each with a grant, a journal entry and an audit record',
  commit: 'high-stakes writes after a different person approves the exact details',
};

/**
 * The draft as file text. YAML lists kits under one comment per section and writes every other
 * field as block YAML; JSON stays JSON.
 */
export function renderDraft(draft: Draft, catalog: KitCatalog): string {
  const obj = workspaceObject(draft);
  if (draft.format === 'json') return `${JSON.stringify(obj, null, 2)}\n`;
  const out: string[] = [
    `# ${basename(draft.file)}, written by neusym-build. Check it with: neusym plan <this folder>`,
    `level: ${draft.level}            # ${LEVEL_NOTE[draft.level]}`,
    `profile: ${yamlString(draft.profile)}`,
  ];
  if (draft.packs.length > 0) out.push('', 'packs:', ...draft.packs.map((p) => `  - ${yamlString(p)}`));
  out.push('', draft.kits.length === 0 ? 'kits: []' : 'kits:');
  let section: string | undefined;
  const ordered = [...draft.kits].sort((a, b) => {
    const ka = catalog.bySpec(a);
    const kb = catalog.bySpec(b);
    const sa = ka ? SECTIONS.indexOf(ka.section) : SECTIONS.length;
    const sb = kb ? SECTIONS.indexOf(kb.section) : SECTIONS.length;
    return sa - sb || (ka?.id ?? a).localeCompare(kb?.id ?? b);
  });
  for (const spec of ordered) {
    const kit = catalog.bySpec(spec);
    const head = kit ? kit.section : 'unknown';
    if (head !== section) {
      out.push(`  # ${kit ? `${kit.section}${kit.edition === 'ee' ? ' (Enterprise Edition)' : ''}` : 'not installed here'}`);
      section = head;
    }
    out.push(`  - ${JSON.stringify(spec)}`);
  }
  for (const [k, v] of Object.entries(obj)) {
    if (k === 'level' || k === 'profile' || k === 'packs' || k === 'kits') continue;
    out.push('', ...yamlLines({ [k]: v }));
  }
  return `${out.join('\n')}\n`;
}

export interface WriteResult {
  readonly draft: Draft;
  /** Set on the first write over a file that existed: where its earlier content was copied. */
  readonly backup?: string;
}

/**
 * Writes the draft. The first write over a file that existed before the builder opened it copies
 * the file to `<file>.bak` (comments in it are not carried over); `backedUp` says whether that
 * already happened in this session.
 */
export function writeDraft(draft: Draft, catalog: KitCatalog, backedUp: boolean): WriteResult {
  mkdirSync(draft.dir, { recursive: true });
  let backup: string | undefined;
  if (draft.existed && !backedUp && existsSync(draft.file)) {
    backup = `${draft.file}.bak`;
    copyFileSync(draft.file, backup);
  }
  writeFileSync(draft.file, renderDraft(draft, catalog));
  return { draft, ...(backup !== undefined ? { backup } : {}) };
}
