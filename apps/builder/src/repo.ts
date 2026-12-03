import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { LEVEL_MEANING, firstSentence, type KitCatalog } from './catalog.js';
import { draftKitIds, type Draft } from './draft.js';
import { describeModel } from './models.js';
import type { PackContent } from './pack.js';
import type { PlanResult } from './plan.js';

/** What the builder knows about the environment beyond its files: what it is for and what is left. */
export interface ProjectNotes {
  readonly title?: string;
  readonly purpose?: string;
  /** Why each kit is in, by kit id, in the builder's words. */
  readonly kitReasons?: Readonly<Record<string, string>>;
  /** What a person still has to do before the environment does its job. */
  readonly todo?: readonly string[];
}

const README_MARK = '<!-- Written by neusym-build, which rewrites this file while it builds. Delete this line to keep your own edits. -->';
const NOTES_PREFIX = '<!-- neusym-build notes: ';
const PACKAGE_MARK = 'Written by neusym-build, which rewrites this file while it builds. Delete this line to keep your own edits.';

function cell(text: string): string {
  return text.replace(/\|/g, '\\|').replace(/\n+/g, ' ');
}

/** Reads the notes the builder left in its README, if it wrote one. */
export function readNotes(dir: string): ProjectNotes {
  const path = join(dir, 'README.md');
  if (!existsSync(path)) return {};
  const text = readFileSync(path, 'utf8');
  if (!text.includes(README_MARK)) return {};
  const at = text.lastIndexOf(NOTES_PREFIX);
  if (at < 0) return {};
  const end = text.indexOf(' -->', at);
  try {
    return JSON.parse(text.slice(at + NOTES_PREFIX.length, end)) as ProjectNotes;
  } catch {
    return {};
  }
}

/** The README for people who use the environment: what it is for, how it is built, how to run it, what is left. */
export function renderReadme(d: Draft, catalog: KitCatalog, notes: ProjectNotes, pack: PackContent | undefined, plan: PlanResult | undefined): string {
  const name = basename(d.dir);
  const ids = draftKitIds(d, catalog);
  const model = describeModel(d);
  const out: string[] = [README_MARK, `# ${notes.title ?? name}`, ''];
  if (notes.purpose) out.push(notes.purpose, '');
  out.push(
    '## How It Is Built',
    '',
    `- **Level:** \`${d.level}\`: the agent may ${LEVEL_MEANING[d.level]}.`,
    `- **Profile:** \`${d.profile}\`${d.profile === 'test' ? ', state in memory' : d.profile === 'local' ? ', state in SQLite and files under `.neusym/`' : ''}.`,
    `- **Model:** ${model.text}.`,
    `- **Plan:** ${plan === undefined ? 'not run yet' : plan.ok ? `passes (${plan.kits.length} kits)` : `fails: ${plan.errors.join(' ')}`}.`,
    '',
    '| Kit | What it does | Why it is here |',
    '|---|---|---|'
  );
  for (const id of ids) {
    const kit = catalog.byId(id)!;
    out.push(`| \`${id}\`${kit.edition === 'ee' ? ' (Enterprise)' : ''} | ${cell(firstSentence(kit.summary, 400))} | ${cell(notes.kitReasons?.[id] ?? '')} |`);
  }
  const grants = Object.entries(d.grants).filter(([, v]) => (v ?? []).length > 0);
  if (grants.length > 0) out.push('', `Grants: ${grants.map(([g, v]) => `\`${g}\` for ${(v ?? []).map((x) => `\`${x}\``).join(', ')}`).join('; ')}.`);
  const settings = Object.entries(d.kitConfigs);
  if (settings.length > 0) {
    out.push('', 'Kit settings:', '');
    for (const [kit, s] of settings) out.push(`- \`${kit}\`: ${Object.entries(s).map(([k, v]) => `\`${k}\` = \`${JSON.stringify(v)}\``).join(', ')}`);
  }
  if (pack !== undefined) {
    out.push('', '## Domain Pack', '', `\`packs/${pack.id}/\` holds the world of the job:`, '');
    if (pack.terms.length > 0) out.push(`- **Terms** (\`domain/ontology.yaml\`, read by \`ontology\`): ${pack.terms.map((t) => t.canonical).join(', ')}.`);
    if (pack.skills.length > 0) out.push(`- **Playbooks** (\`domain/skills/\`, read by \`skills\`): ${pack.skills.map((s) => s.title).join('; ')}.`);
    if (pack.agent !== undefined) out.push(`- **Agent instructions** (\`domain/agents/default.md\`, the agent definition \`default\` that runs every task).`);
    if (pack.trials.length > 0) out.push(`- **Trial cases** (\`domain/trials/basics.yaml\`, kept by \`evals\`): ${pack.trials.map((t) => `\`${t.name}\``).join(', ')}.`);
  }
  const example = pack?.trials[0]?.prompt ?? 'Describe what you can do.';
  out.push(
    '',
    '## Run It',
    '',
    'The `@neusym/*` packages are not on npm yet. In a Neusym checkout, run `npm run pack:oss` there and install the tarballs it writes; then:',
    '',
    '```bash',
    'npx neusym plan .                        # checks every kit, setting, binding and pack file',
    `npx neusym run . ${JSON.stringify(example)}`,
    'npx neusym lock . --write                # pins every package and pack file',
    '```'
  );
  const todo = [...(notes.todo ?? []), ...(model.real ? [] : ['Bind a real model: the profile answers with a scripted model.'])];
  if (todo.length > 0) out.push('', '## Still To Do', '', ...todo.map((t) => `- ${t}`));
  // `<` and `>` are escaped, so the JSON can never close the comment early.
  out.push('', `${NOTES_PREFIX}${JSON.stringify(notes).replace(/</g, '\\u003c').replace(/>/g, '\\u003e')} -->`);
  return `${out.join('\n')}\n`;
}

/**
 * The environment's package.json: its `@neusym/*` dependencies and the plan, run and lock scripts.
 * Each dependency asks for the version installed where the builder planned the environment (a
 * caret range from it), so `npm install` in the new repository gets what the plan was run against.
 * A package installed nowhere the catalog looked (the plan cannot have passed with it) asks for any
 * version.
 */
export function renderPackageJson(d: Draft, catalog: KitCatalog, plan: PlanResult | undefined, notes: ProjectNotes): string {
  const range = (name: string): string => {
    const version = catalog.versionOf(name);
    return version !== undefined ? `^${version}` : '*';
  };
  const deps: Record<string, string> = { '@neusym/cli': range('@neusym/cli') };
  if (d.profile === 'test' || d.profile === 'local') deps['@neusym/profiles'] = range('@neusym/profiles');
  for (const id of draftKitIds(d, catalog)) {
    const kit = catalog.byId(id)!;
    deps[kit.packageName] = `^${kit.version}`;
  }
  if (plan?.ok) for (const driverId of Object.values(plan.drivers)) deps[`@neusym/driver-${driverId}`] = range(`@neusym/driver-${driverId}`);
  for (const b of Object.values(d.bindingOverrides)) {
    const driver = (b as { driver?: unknown }).driver;
    if (typeof driver === 'string' && driver.startsWith('@neusym/driver-')) {
      const name = driver.replace(/@[^@/]+$/, '');
      deps[name] = range(name);
    }
  }
  const slug = basename(d.dir).toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '') || 'neusym-environment';
  const pkg = {
    '//': PACKAGE_MARK,
    name: slug,
    version: '0.1.0',
    private: true,
    type: 'module',
    ...(notes.purpose ? { description: firstSentence(notes.purpose, 200) } : {}),
    scripts: { plan: 'neusym plan .', run: 'neusym run .', lock: 'neusym lock . --write' },
    dependencies: Object.fromEntries(Object.entries(deps).sort(([a], [b]) => a.localeCompare(b))),
  };
  return `${JSON.stringify(pkg, null, 2)}\n`;
}

export const GITIGNORE = 'node_modules/\n.neusym/\n*.bak\n';

function owned(path: string, mark: string): boolean {
  return !existsSync(path) || readFileSync(path, 'utf8').includes(mark);
}

/** Whether `dir` or a folder above it is in a git repository. */
function inGitRepo(dir: string): boolean {
  for (let cur = dir; ; cur = dirname(cur)) {
    if (existsSync(join(cur, '.git'))) return true;
    if (dirname(cur) === cur) return false;
  }
}

export interface RepoWrite {
  /** Files written, relative to the environment folder. */
  readonly written: readonly string[];
  /** Set when this write started a git repository. */
  readonly gitInit?: boolean;
}

/**
 * Writes the repository files around the workspace: the README and package.json (only those the
 * builder wrote, never a person's own), a .gitignore when there is none, and a git repository
 * when the folder is in none.
 */
export function writeRepoFiles(
  d: Draft,
  catalog: KitCatalog,
  notes: ProjectNotes,
  pack: PackContent | undefined,
  plan: PlanResult | undefined,
  options: { readonly gitInit?: boolean } = {}
): RepoWrite {
  const written: string[] = [];
  const readme = join(d.dir, 'README.md');
  if (owned(readme, README_MARK)) {
    writeFileSync(readme, renderReadme(d, catalog, notes, pack, plan));
    written.push('README.md');
  }
  const pkg = join(d.dir, 'package.json');
  if (owned(pkg, PACKAGE_MARK)) {
    writeFileSync(pkg, renderPackageJson(d, catalog, plan, notes));
    written.push('package.json');
  }
  const ignore = join(d.dir, '.gitignore');
  if (!existsSync(ignore)) {
    writeFileSync(ignore, GITIGNORE);
    written.push('.gitignore');
  }
  let gitInit = false;
  if (options.gitInit !== false && !inGitRepo(d.dir)) {
    try {
      // Without the parent's GIT_* variables: under a git hook, `git rebase --exec` or `git bisect
      // run`, GIT_DIR would make `git init` re-initialize that repository instead of this folder.
      const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
      execFileSync('git', ['init', '-q'], { cwd: d.dir, stdio: 'ignore', env });
      gitInit = true;
    } catch {
      gitInit = false;
    }
  }
  return { written, ...(gitInit ? { gitInit } : {}) };
}
