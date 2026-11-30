import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { locateWorkspaceConfigFile, parseYaml } from '@neusym/loader';
import type { AuthorityLevel } from '@neusym/sdk';
import { LEVELS, SECTIONS, type GrantName, type KitCatalog } from './catalog.js';

/**
 * The workspace file being built. The builder owns `level`, `profile`, `kits` and `grants`; every
 * other top-level field (packs, kitConfigs, bindingOverrides, observe...) is kept as it was read.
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
  /** Workspace `kits` entries (package specs), in file order. */
  readonly kits: readonly string[];
  readonly grants: Readonly<Partial<Record<GrantName, readonly string[]>>>;
  readonly extra: Readonly<Record<string, unknown>>;
}

const OWNED = new Set(['level', 'profile', 'kits', 'grants']);

/** Reads the workspace file in `dir`, or starts an empty `review` draft on the `test` profile. */
export function readDraft(dir: string): Draft {
  const abs = resolve(dir);
  const located = existsSync(abs) ? locateWorkspaceConfigFile(abs) : join(abs, 'workspace.json');
  const existed = existsSync(located);
  const file = existed ? located : join(abs, 'workspace.yaml');
  const format = file.endsWith('.json') ? 'json' : 'yaml';
  if (!existed) return { dir: abs, file, format, existed, level: 'review', profile: 'test', kits: [], grants: {}, extra: {} };
  const raw = readFileSync(file, 'utf8');
  const parsed = (format === 'json' ? JSON.parse(raw) : parseYaml(raw, file)) as Record<string, unknown> | null;
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${file} does not hold a mapping.`);
  }
  const level = (LEVELS as readonly string[]).includes(String(parsed.level)) ? (parsed.level as AuthorityLevel) : 'review';
  const grants: Partial<Record<GrantName, string[]>> = {};
  const g = (parsed.grants ?? {}) as Record<string, unknown>;
  for (const name of ['systemStore', 'contextIssuer'] as const) {
    if (Array.isArray(g[name])) grants[name] = (g[name] as unknown[]).map(String);
  }
  const extra: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(parsed)) if (!OWNED.has(k)) extra[k] = v;
  // Grants other than the two the builder manages are kept too.
  const otherGrants = Object.fromEntries(Object.entries(g).filter(([k]) => k !== 'systemStore' && k !== 'contextIssuer'));
  if (Object.keys(otherGrants).length > 0) extra.grants = otherGrants;
  return {
    dir: abs,
    file,
    format,
    existed,
    level,
    profile: typeof parsed.profile === 'string' ? parsed.profile : 'test',
    kits: Array.isArray(parsed.kits) ? parsed.kits.map(String) : [],
    grants,
    extra,
  };
}

/** The kit ids of a draft that are installed, in draft order; unknown specs are skipped. */
export function draftKitIds(draft: Draft, catalog: KitCatalog): string[] {
  return draft.kits.map((s) => catalog.bySpec(s)?.id).filter((id): id is string => id !== undefined);
}

/** A draft with `kits` set to these kit ids (plus any entries the catalog does not know), grants kept in step. */
export function withKits(draft: Draft, catalog: KitCatalog, ids: readonly string[]): Draft {
  const wanted = new Set(ids);
  const unknown = draft.kits.filter((s) => catalog.bySpec(s) === undefined);
  const specs = [...catalog.kits.filter((k) => wanted.has(k.id)).map((k) => k.spec), ...unknown];
  return { ...draft, kits: specs, grants: syncGrants(draft, catalog, [...wanted]) };
}

/** Adds kits that need a grant to it and drops grants of kits that left; other names are kept. */
function syncGrants(draft: Draft, catalog: KitCatalog, ids: readonly string[]): Partial<Record<GrantName, readonly string[]>> {
  const out: Partial<Record<GrantName, readonly string[]>> = {};
  for (const g of ['systemStore', 'contextIssuer'] as const) {
    const kept = (draft.grants[g] ?? []).filter((id) => {
      const kit = catalog.byId(id);
      return kit === undefined || ids.includes(id);
    });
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

function yamlScalar(value: string): string {
  return /^[A-Za-z0-9_./-]+$/.test(value) && !/^(true|false|null|~|[0-9.+-].*)$/i.test(value) ? value : JSON.stringify(value);
}

/**
 * The draft as file text. YAML lists kits under one comment per section; fields the builder does not
 * own are written as JSON, which is YAML flow syntax, so they come back exactly as read.
 */
export function renderDraft(draft: Draft, catalog: KitCatalog): string {
  const grants = Object.entries(draft.grants).filter(([, v]) => v !== undefined && v.length > 0);
  const extraGrants = (draft.extra.grants ?? {}) as Record<string, unknown>;
  const extra = Object.entries(draft.extra).filter(([k]) => k !== 'grants');
  if (draft.format === 'json') {
    const obj: Record<string, unknown> = { level: draft.level, profile: draft.profile, kits: [...draft.kits] };
    if (grants.length > 0 || Object.keys(extraGrants).length > 0) obj.grants = { ...extraGrants, ...Object.fromEntries(grants) };
    for (const [k, v] of extra) obj[k] = v;
    return `${JSON.stringify(obj, null, 2)}\n`;
  }
  const out: string[] = [
    `# ${basename(draft.file)}, written by neusym-build. Check it with: neusym plan <this folder>`,
    `level: ${draft.level}`,
    `profile: ${yamlScalar(draft.profile)}`,
    '',
    draft.kits.length === 0 ? 'kits: []' : 'kits:',
  ];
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
    const label = kit ? `${kit.section}${kit.edition === 'ee' ? ' (Enterprise Edition)' : ''}` : 'not installed here';
    const head = kit ? kit.section : 'unknown';
    if (head !== section) {
      out.push(`  # ${label}`);
      section = head;
    }
    out.push(`  - ${JSON.stringify(spec)}`);
  }
  if (grants.length > 0 || Object.keys(extraGrants).length > 0) {
    out.push('', 'grants:');
    for (const [k, v] of grants) out.push(`  ${k}: [${(v ?? []).map(yamlScalar).join(', ')}]`);
    for (const [k, v] of Object.entries(extraGrants)) out.push(`  ${k}: ${JSON.stringify(v)}`);
  }
  if (extra.length > 0) out.push('');
  for (const [k, v] of extra) out.push(`${yamlScalar(k)}: ${JSON.stringify(v)}`);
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
