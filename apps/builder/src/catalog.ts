import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { PLATFORM_LEVEL_POLICY } from '@neusym/contract-levels';
import { resolvePackagePath } from '@neusym/loader';
import type { AuthorityLevel, LevelPolicy, RequiredPhaseSocket } from '@neusym/sdk';

/** The kit sections, in the order the board and the written workspace file list them. */
export const SECTIONS = ['runtime', 'tasks', 'safety', 'tools', 'knowledge', 'reasoning', 'model', 'collaboration', 'assurance', 'other'] as const;
export type Section = (typeof SECTIONS)[number];

export const LEVELS: readonly AuthorityLevel[] = ['review', 'draft', 'execute', 'commit'];

/** The kits that run tasks: an environment that runs agents needs exactly one of them. */
export const EXECUTOR_PORT = 'executor@1';

export interface KitConfigOption {
  readonly name: string;
  readonly type?: string;
  readonly default?: unknown;
  readonly description?: string;
}

export interface KitInfo {
  readonly id: string;
  readonly packageName: string;
  readonly version: string;
  /** What a workspace file lists: `@neusym/kit-<id>@<version>`. */
  readonly spec: string;
  readonly section: Section;
  readonly edition: 'oss' | 'ee';
  /** The package description. */
  readonly summary: string;
  readonly minLevel: AuthorityLevel;
  readonly provides: readonly string[];
  readonly requires: readonly string[];
  readonly optional: readonly string[];
  readonly authorityFor: readonly string[];
  readonly contributes: readonly { readonly point: string; readonly kind: string; readonly phase: string }[];
  /** Workspace grants the kit asks for (`systemStore`, `contextIssuer`). */
  readonly grants: readonly GrantName[];
  readonly config: readonly KitConfigOption[];
  /** The package folder (real path), for reading its README. */
  readonly dir: string;
}

export type GrantName = 'systemStore' | 'contextIssuer';

export interface KitCatalog {
  readonly kits: readonly KitInfo[];
  byId(id: string): KitInfo | undefined;
  /** The kit a workspace `kits` entry names (`@neusym/kit-x`, `@neusym/kit-x@0.1.0`), if installed. */
  bySpec(spec: string): KitInfo | undefined;
  /**
   * The version of package `name` installed where the catalog looked (any package, not only a
   * kit: `@neusym/cli`, a driver), the nearest copy first; `undefined` when none is.
   */
  versionOf(name: string): string | undefined;
}

function readJson(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
}

/** The package name of a workspace `kits` entry: `@neusym/kit-x@0.1.0` → `@neusym/kit-x`. */
export function packageOfSpec(spec: string): string {
  const at = spec.lastIndexOf('@');
  return at > 0 ? spec.slice(0, at) : spec;
}

function knownSection(name: string | undefined): Section | undefined {
  return (SECTIONS as readonly string[]).includes(name ?? '') ? (name as Section) : undefined;
}

/**
 * A kit's section, from its package.json: `repository.directory` is `kits/<section>/<id>` for every
 * open-source @neusym kit (the licensing check holds it to the kit's folder), and an installed
 * package keeps it. A package that names no directory (an Enterprise kit, whose source is not in
 * the public repository) is placed by its folder when that is a checkout's kits/<section>/<id>;
 * any other kit is `other`.
 */
function sectionOf(pkg: Record<string, unknown>, realDir: string): Section {
  const repo = pkg.repository;
  const declared = repo !== null && typeof repo === 'object' ? (repo as { directory?: unknown }).directory : undefined;
  if (typeof declared === 'string') {
    const m = /^kits\/([^/]+)\/[^/]+\/?$/.exec(declared.replace(/\\/g, '/'));
    return knownSection(m?.[1]) ?? 'other';
  }
  // In a checkout kits live at kits/<section>/<id>; an installed package carries no section.
  const parts = realDir.split(sep);
  const i = parts.lastIndexOf('kits');
  return (i >= 0 && i === parts.length - 3 ? knownSection(parts[i + 1]) : undefined) ?? 'other';
}

/**
 * A kit's edition, from its package.json `license`. An SPDX license expression (`Apache-2.0`,
 * `MIT`, `(MIT OR Apache-2.0)`) is open source. A reference to a license file (`SEE LICENSE IN
 * <file>`, how Enterprise Edition packages name theirs), `UNLICENSED`, or no license is a license
 * to agree to first: `ee`, which the board marks and the baseline picks last. Every @neusym kit is
 * either open source or Enterprise Edition, and the rule names no license file, so the public
 * repository never points at a license file it does not ship.
 */
function editionOf(license: unknown): 'oss' | 'ee' {
  const text = typeof license === 'string' ? license.trim() : '';
  return text.length === 0 || /^UNLICENSED$/i.test(text) || /^SEE LICENSE IN\b/i.test(text) ? 'ee' : 'oss';
}

function readKit(pkgDir: string): KitInfo | undefined {
  const kitPath = join(pkgDir, 'kit.json');
  const pkgPath = join(pkgDir, 'package.json');
  if (!existsSync(kitPath) || !existsSync(pkgPath)) return undefined;
  const kit = readJson(kitPath);
  const pkg = readJson(pkgPath);
  if (typeof kit.id !== 'string' || typeof pkg.name !== 'string' || typeof pkg.version !== 'string') return undefined;
  // A kit.json of some other tool is no kit manifest: a kit's manifest names its version, needs and ports.
  if (typeof kit.version !== 'string' || typeof kit.needs !== 'object' || kit.needs === null || !Array.isArray(kit.provides)) return undefined;
  const needs = (kit.needs ?? {}) as { minLevel?: string };
  const requests = (kit.requests ?? {}) as Record<string, unknown>;
  const props = ((kit.configSchema as { properties?: Record<string, Record<string, unknown>> } | undefined)?.properties) ?? {};
  const realDir = realpathSync(pkgDir);
  return {
    id: kit.id,
    packageName: pkg.name,
    version: pkg.version,
    spec: `${pkg.name}@${pkg.version}`,
    section: sectionOf(pkg, realDir),
    edition: editionOf(pkg.license),
    summary: typeof pkg.description === 'string' ? pkg.description : '',
    minLevel: (LEVELS as readonly string[]).includes(needs.minLevel ?? '') ? (needs.minLevel as AuthorityLevel) : 'review',
    provides: strings(kit.provides),
    requires: strings(kit.requires),
    optional: strings(kit.optional),
    authorityFor: strings(kit.authorityFor),
    contributes: (Array.isArray(kit.contributes) ? kit.contributes : [])
      .filter((c): c is { point: string; kind: string; phase: string } =>
        typeof c === 'object' && c !== null && typeof c.point === 'string' && typeof c.kind === 'string' && typeof c.phase === 'string')
      .map((c) => ({ point: c.point, kind: c.kind, phase: c.phase })),
    grants: (['systemStore', 'contextIssuer'] as const).filter((g) => requests[g] === true),
    config: Object.entries(props).map(([name, p]) => ({
      name,
      ...(typeof p.type === 'string' ? { type: p.type } : {}),
      ...('default' in p ? { default: p.default } : {}),
      ...(typeof p.description === 'string' ? { description: p.description } : {}),
    })),
    dir: realDir,
  };
}

/** Every `node_modules` folder Node would search from `dir`: `dir`'s, then each one above (none inside a node_modules). */
function nodeModulesFrom(dir: string): string[] {
  const out: string[] = [];
  let cur = resolve(dir);
  for (;;) {
    if (basename(cur) !== 'node_modules') out.push(join(cur, 'node_modules'));
    const up = dirname(cur);
    if (up === cur) return out;
    cur = up;
  }
}

/** The package folders directly in a `node_modules` folder, by name: `<name>` and `@<scope>/<name>`. */
function packagesIn(nodeModules: string): { readonly name: string; readonly dir: string }[] {
  const out: { name: string; dir: string }[] = [];
  for (const entry of readdirSync(nodeModules).sort()) {
    if (entry.startsWith('.')) continue;
    if (!entry.startsWith('@')) {
      out.push({ name: entry, dir: join(nodeModules, entry) });
      continue;
    }
    const scope = join(nodeModules, entry);
    let subs: string[];
    try {
      subs = readdirSync(scope).sort();
    } catch {
      continue; // a file or a dangling link where a scope folder would be
    }
    for (const sub of subs) if (!sub.startsWith('.')) out.push({ name: `${entry}/${sub}`, dir: join(scope, sub) });
  }
  return out;
}

/**
 * Whether the loader finds this folder's kit.json for `name` from where the folder is installed:
 * the package exports `./kit.json` (or has no `exports`), is installed under its own name, and no
 * nearer copy shadows it. This is the test the loader applies, so the board offers only kits that
 * a workspace listing `name` can plan.
 */
function loaderFindsKit(name: string, pkgDir: string, nodeModules: string): boolean {
  try {
    return realpathSync(resolvePackagePath(name, 'kit.json', dirname(nodeModules))) === realpathSync(join(pkgDir, 'kit.json'));
  } catch {
    return false;
  }
}

/**
 * The kits installed where a workspace in `workspaceDir` resolves packages from (its `node_modules`
 * folders, then those Node searches from each fallback root, as the loader does). A kit is any
 * package, in any scope or none, whose kit.json the loader resolves by the package's name; the
 * nearest copy of a package, and the first package with a kit id, win. A catalog is discovery, so
 * it lists folders; planning and booting still resolve each kit by package name.
 */
export function loadKitCatalog(workspaceDir: string, fallbackRoots: readonly string[] = []): KitCatalog {
  const byPackage = new Map<string, KitInfo>();
  const ids = new Set<string>();
  const folders = [...new Set([workspaceDir, ...fallbackRoots].flatMap(nodeModulesFrom))];
  for (const nodeModules of folders) {
    if (!existsSync(nodeModules)) continue;
    for (const { name, dir } of packagesIn(nodeModules)) {
      if (byPackage.has(name) || !existsSync(join(dir, 'kit.json'))) continue;
      let info: KitInfo | undefined;
      try {
        info = readKit(dir);
      } catch {
        continue; // unreadable JSON: not a kit the loader could load either
      }
      if (!info || info.packageName !== name || ids.has(info.id) || !loaderFindsKit(name, dir, nodeModules)) continue;
      byPackage.set(name, info);
      ids.add(info.id);
    }
  }
  const versions = new Map<string, string | undefined>();
  const installedVersion = (name: string): string | undefined => {
    if (!versions.has(name)) {
      let found: string | undefined;
      for (const nodeModules of folders) {
        const path = join(nodeModules, name, 'package.json');
        if (!existsSync(path)) continue;
        try {
          const v = readJson(path).version;
          found = typeof v === 'string' ? v : undefined;
        } catch {
          found = undefined;
        }
        break;
      }
      versions.set(name, found);
    }
    return versions.get(name);
  };
  return catalogOf([...byPackage.values()], installedVersion);
}

/** A catalog of `list`; `installedVersion` answers `versionOf` for packages that are not one of its kits. */
export function catalogOf(list: readonly KitInfo[], installedVersion: (name: string) => string | undefined = () => undefined): KitCatalog {
  const kits = [...list].sort((a, b) => SECTIONS.indexOf(a.section) - SECTIONS.indexOf(b.section) || a.id.localeCompare(b.id));
  const ids = new Map(kits.map((k) => [k.id, k]));
  const pkgs = new Map(kits.map((k) => [k.packageName, k]));
  return {
    kits,
    byId: (id) => ids.get(id),
    bySpec: (spec) => pkgs.get(packageOfSpec(spec)),
    versionOf: (name) => pkgs.get(name)?.version ?? installedVersion(name),
  };
}

/** The first lines of a kit's README after its title: what the kit does, in its own words. */
export function readKitOverview(kit: KitInfo, maxChars = 1200): string {
  const path = join(kit.dir, 'README.md');
  if (!existsSync(path)) return kit.summary;
  const lines = readFileSync(path, 'utf8').split('\n');
  const body: string[] = [];
  for (const line of lines.slice(1)) {
    if (line.startsWith('## ') && body.some((l) => l.trim().length > 0)) break;
    body.push(line);
  }
  const text = body.join('\n').trim();
  return text.length > maxChars ? `${text.slice(0, maxChars)}…` : text || kit.summary;
}

/** One thing a level requires of a workspace. */
export type LevelRequirement =
  | { readonly kind: 'port'; readonly port: string; readonly level: AuthorityLevel }
  | { readonly kind: 'authority'; readonly point: string; readonly level: AuthorityLevel }
  | { readonly kind: 'phase'; readonly socket: RequiredPhaseSocket; readonly level: AuthorityLevel };

export function describeRequirement(r: LevelRequirement): string {
  if (r.kind === 'port') return `${r.level} needs port ${r.port}`;
  if (r.kind === 'authority') return `${r.level} needs the authority for ${r.point}`;
  return `${r.level} needs a ${r.socket.kind} in phase "${r.socket.phase}" on ${r.socket.point}`;
}

/** What `level` requires, its own sockets and those of every level below it. */
export function levelRequirements(level: AuthorityLevel, policy: LevelPolicy = PLATFORM_LEVEL_POLICY): LevelRequirement[] {
  const out: LevelRequirement[] = [];
  for (const l of LEVELS.slice(0, LEVELS.indexOf(level) + 1)) {
    const spec = policy[l];
    for (const port of spec.ports) out.push({ kind: 'port', port, level: l });
    for (const point of spec.authorities) out.push({ kind: 'authority', point, level: l });
    for (const socket of spec.phases) out.push({ kind: 'phase', socket, level: l });
  }
  return out;
}

function satisfies(kit: KitInfo, r: LevelRequirement): boolean {
  if (r.kind === 'port') return kit.provides.includes(r.port);
  if (r.kind === 'authority') return kit.authorityFor.includes(r.point);
  return kit.contributes.some((c) => c.point === r.socket.point && c.kind === r.socket.kind && c.phase === r.socket.phase);
}

export interface LevelBaseline {
  readonly level: AuthorityLevel;
  /** The fewest kits (Open Source first) that meet every requirement of the level, in catalog order. */
  readonly kits: readonly KitInfo[];
  /** Why each kit is in, keyed by kit id. */
  readonly reasons: Readonly<Record<string, readonly string[]>>;
  readonly grants: Readonly<Partial<Record<GrantName, readonly string[]>>>;
  /** Requirements no installed kit meets (ports a driver may still provide are not listed). */
  readonly unmet: readonly string[];
}

/**
 * The smallest kit set for `level`, picked greedily from the catalog: for each requirement not yet
 * met, the kit that meets the most open requirements (Open Source kits allowed at the level first),
 * then the kits those kits require. `include` names kits to start from (an executor, say). Ports no
 * kit provides are driver ports (store, bus, notifier) and are left to the profile. `neusym plan`
 * remains the judge; this only gives it a good first draft.
 */
export function levelBaseline(catalog: KitCatalog, level: AuthorityLevel, include: readonly string[] = []): LevelBaseline {
  const reqs = levelRequirements(level).filter((r) => r.kind !== 'port' || catalog.kits.some((k) => k.provides.includes(r.port)));
  const chosen = new Map<string, KitInfo>();
  const reasons = new Map<string, string[]>();
  const note = (id: string, why: string) => reasons.set(id, [...(reasons.get(id) ?? []), why]);
  for (const id of include) {
    const kit = catalog.byId(id);
    if (kit) {
      chosen.set(kit.id, kit);
      note(kit.id, 'asked for');
    }
  }
  const rank = (k: KitInfo) => (k.edition === 'oss' ? 0 : 2) + (LEVELS.indexOf(k.minLevel) <= LEVELS.indexOf(level) ? 0 : 1);
  const unmet: string[] = [];
  const open = () => reqs.filter((r) => ![...chosen.values()].some((k) => satisfies(k, r)));
  for (const r of reqs) {
    if ([...chosen.values()].some((k) => satisfies(k, r))) continue;
    const candidates = catalog.kits.filter((k) => satisfies(k, r));
    if (candidates.length === 0) {
      unmet.push(describeRequirement(r));
      continue;
    }
    const stillOpen = open();
    const best = [...candidates].sort(
      (a, b) =>
        rank(a) - rank(b) ||
        stillOpen.filter((o) => satisfies(b, o)).length - stillOpen.filter((o) => satisfies(a, o)).length ||
        a.id.localeCompare(b.id)
    )[0]!;
    chosen.set(best.id, best);
    for (const o of stillOpen) if (satisfies(best, o)) note(best.id, describeRequirement(o));
  }
  // Close over required ports that kits (not drivers) provide.
  for (let changed = true; changed; ) {
    changed = false;
    for (const kit of [...chosen.values()]) {
      for (const port of kit.requires) {
        if ([...chosen.values()].some((k) => k.provides.includes(port))) continue;
        const provider = catalog.kits.filter((k) => k.provides.includes(port)).sort((a, b) => rank(a) - rank(b) || a.id.localeCompare(b.id))[0];
        if (!provider) continue;
        chosen.set(provider.id, provider);
        note(provider.id, `${kit.id} requires ${port}`);
        changed = true;
      }
    }
  }
  const kits = catalog.kits.filter((k) => chosen.has(k.id));
  return { level, kits, reasons: Object.fromEntries(reasons), grants: grantsFor(kits), unmet };
}

/** The workspace grants a kit list needs: each kit that asks for a grant is named under it. */
export function grantsFor(kits: readonly KitInfo[]): Partial<Record<GrantName, readonly string[]>> {
  const out: Partial<Record<GrantName, string[]>> = {};
  for (const kit of kits) for (const g of kit.grants) (out[g] ??= []).push(kit.id);
  return out;
}

/** What each level lets the agent do, in the words the workspace file, README and prompts use. */
export const LEVEL_MEANING: Readonly<Record<AuthorityLevel, string>> = {
  review: 'read, search and answer; every write is blocked',
  draft: 'save drafts; a task closes only with evidence',
  execute: 'make routine live writes, each with a grant, a journal entry and an audit record',
  commit: 'make high-stakes writes after a different person approves the exact details',
};

/** The first sentence of a description, at most `max` characters. */
export function firstSentence(text: string, max = 140): string {
  const m = /^(.+?[.!?])(\s|$)/.exec(text);
  const s = (m?.[1] ?? text).trim();
  return s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s;
}

/** A short label for a folder, for titles: its name, or the path when the name is empty. */
export function folderLabel(dir: string): string {
  return basename(resolve(dir)) || resolve(dir);
}
