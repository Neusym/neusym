import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { parseMarkdownFrontmatter, parseYaml } from '@neusym/loader';
import { toYaml } from './yaml-out.js';

export interface PackTerm {
  readonly canonical: string;
  readonly description?: string;
  readonly aliases?: readonly string[];
}

export interface PackSkill {
  readonly id: string;
  readonly title: string;
  /** Words that bring the playbook into a task's context; none means always. */
  readonly triggers?: readonly string[];
  /** The playbook itself, Markdown. */
  readonly body: string;
}

export interface PackAgent {
  /** What the environment's agent is told, Markdown. */
  readonly instructions: string;
  readonly maxSteps?: number;
}

export interface PackTrial {
  readonly name: string;
  readonly prompt: string;
  readonly outputIncludes?: readonly string[];
  readonly outputExcludes?: readonly string[];
}

/**
 * The domain pack the builder manages, in `packs/<id>/`: the world of the job (terms, playbooks),
 * the environment's own agent definition, and trial cases that say what done right means.
 */
export interface PackContent {
  readonly id: string;
  readonly description?: string;
  readonly workKind: string;
  readonly terms: readonly PackTerm[];
  readonly skills: readonly PackSkill[];
  readonly agent?: PackAgent;
  readonly trials: readonly PackTrial[];
}

/** The workspace `packs` entry of the builder's pack. */
export function packEntry(id: string): string {
  return `./packs/${id}/pack.yaml`;
}

export const PACK_ID = /^[a-z][a-z0-9-]{0,39}$/;

/** The kits that read what a pack holds, by what it holds. */
export function kitsForPack(p: PackContent): string[] {
  return [
    ...(p.terms.length > 0 ? ['ontology'] : []),
    ...(p.skills.length > 0 ? ['skills'] : []),
    ...(p.agent !== undefined ? ['harness'] : []),
    ...(p.trials.length > 0 ? ['evals'] : []),
  ];
}

export interface PackFile {
  /** Path relative to the environment folder. */
  readonly path: string;
  readonly text: string;
}

/** The pack as files: `pack.yaml` and the domain files it names. */
export function packFiles(p: PackContent): PackFile[] {
  const base = `packs/${p.id}`;
  const files: PackFile[] = [];
  const domain: Record<string, unknown> = {};
  const seeds: Record<string, unknown> = {};
  if (p.terms.length > 0) {
    domain.ontologyFiles = ['./domain/ontology.yaml'];
    files.push({
      path: `${base}/domain/ontology.yaml`,
      text: toYaml({
        terms: p.terms.map((t) => ({ canonical: t.canonical, ...(t.description ? { description: t.description } : {}), ...(t.aliases?.length ? { aliases: [...t.aliases] } : {}) })),
      }),
    });
  }
  if (p.skills.length > 0) {
    domain.skillFiles = p.skills.map((s) => `./domain/skills/${s.id}.md`);
    for (const s of p.skills) {
      const head = toYaml({ id: s.id, workKind: p.workKind, title: s.title, ...(s.triggers?.length ? { triggers: [...s.triggers] } : {}) });
      files.push({ path: `${base}/domain/skills/${s.id}.md`, text: `---\n${head}---\n${s.body.trim()}\n` });
    }
  }
  if (p.agent !== undefined) {
    seeds.agentDefFiles = ['./domain/agents/default.md'];
    const head = toYaml({ name: 'default', ...(p.agent.maxSteps !== undefined ? { maxSteps: p.agent.maxSteps } : {}), activate: true });
    files.push({ path: `${base}/domain/agents/default.md`, text: `---\n${head}---\n${p.agent.instructions.trim()}\n` });
  }
  if (p.trials.length > 0) {
    seeds.trialSuiteFiles = ['./domain/trials/basics.yaml'];
    files.push({
      path: `${base}/domain/trials/basics.yaml`,
      text: toYaml({
        suite: `${p.id}-basics`,
        description: `Starting cases for the ${p.id} pack`,
        cases: p.trials.map((t) => ({
          name: t.name,
          input: { prompt: t.prompt },
          check: {
            expect: {
              ...(t.outputIncludes?.length ? { outputIncludes: [...t.outputIncludes] } : {}),
              ...(t.outputExcludes?.length ? { outputExcludes: [...t.outputExcludes] } : {}),
              ...(t.outputIncludes?.length || t.outputExcludes?.length ? {} : { status: 'completed' }),
            },
          },
        })),
      }),
    });
  }
  if (Object.keys(seeds).length > 0) domain.seeds = seeds;
  const manifest: Record<string, unknown> = {
    id: p.id,
    version: '0.1.0',
    minLevel: 'review',
    needsPorts: ['tools@1', 'executor@1'],
    ...(p.description ? { line: [p.description] } : {}),
    ...(Object.keys(domain).length > 0 ? { domain } : {}),
  };
  files.unshift({ path: `${base}/pack.yaml`, text: `# The ${p.id} domain pack, written by neusym-build.\n${toYaml(manifest)}` });
  return files;
}

/** Writes the pack, removing domain files of an earlier version that this one no longer names. */
export function writePack(envDir: string, p: PackContent): PackFile[] {
  const files = packFiles(p);
  const domainDir = join(envDir, 'packs', p.id, 'domain');
  const keep = new Set(files.map((f) => join(envDir, f.path)));
  if (existsSync(domainDir)) {
    for (const file of listFiles(domainDir)) if (!keep.has(file)) rmSync(file);
  }
  for (const f of files) {
    const full = join(envDir, f.path);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, f.text);
  }
  return files;
}

function listFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(full));
    else out.push(full);
  }
  return out;
}

function strings(v: unknown): string[] | undefined {
  return Array.isArray(v) ? v.map(String) : undefined;
}

/** Reads a pack the builder wrote back into its content, or undefined when there is none. */
export function readPack(envDir: string, id: string): PackContent | undefined {
  const base = join(envDir, 'packs', id);
  const manifestPath = join(base, 'pack.yaml');
  if (!existsSync(manifestPath)) return undefined;
  const m = parseYaml(readFileSync(manifestPath, 'utf8'), manifestPath) as Record<string, unknown>;
  const domain = (m.domain ?? {}) as Record<string, unknown>;
  const seeds = (domain.seeds ?? {}) as Record<string, unknown>;
  const read = (rel: string) => readFileSync(join(base, rel), 'utf8');
  const terms: PackTerm[] = [];
  for (const rel of strings(domain.ontologyFiles) ?? []) {
    const o = parseYaml(read(rel)) as { terms?: Record<string, unknown>[] };
    for (const t of o.terms ?? []) {
      terms.push({
        canonical: String(t.canonical),
        ...(typeof t.description === 'string' ? { description: t.description } : {}),
        ...(strings(t.aliases) ? { aliases: strings(t.aliases)! } : {}),
      });
    }
  }
  let workKind = 'general';
  const skills: PackSkill[] = [];
  for (const rel of strings(domain.skillFiles) ?? []) {
    const { frontmatter, body } = parseMarkdownFrontmatter(read(rel), rel) as { frontmatter: Record<string, unknown>; body: string };
    if (typeof frontmatter.workKind === 'string') workKind = frontmatter.workKind;
    skills.push({
      id: String(frontmatter.id),
      title: String(frontmatter.title ?? frontmatter.id),
      ...(strings(frontmatter.triggers) ? { triggers: strings(frontmatter.triggers)! } : {}),
      body: body.trim(),
    });
  }
  let agent: PackAgent | undefined;
  const agentRel = strings(seeds.agentDefFiles)?.[0];
  if (agentRel !== undefined) {
    const { frontmatter, body } = parseMarkdownFrontmatter(read(agentRel), agentRel) as { frontmatter: Record<string, unknown>; body: string };
    agent = { instructions: body.trim(), ...(typeof frontmatter.maxSteps === 'number' ? { maxSteps: frontmatter.maxSteps } : {}) };
  }
  const trials: PackTrial[] = [];
  for (const rel of strings(seeds.trialSuiteFiles) ?? []) {
    const s = parseYaml(read(rel)) as { cases?: { name: string; input?: { prompt?: string }; check?: { expect?: Record<string, unknown> } }[] };
    for (const c of s.cases ?? []) {
      const e = c.check?.expect ?? {};
      trials.push({
        name: c.name,
        prompt: c.input?.prompt ?? '',
        ...(strings(e.outputIncludes) ? { outputIncludes: strings(e.outputIncludes)! } : {}),
        ...(strings(e.outputExcludes) ? { outputExcludes: strings(e.outputExcludes)! } : {}),
      });
    }
  }
  const line = strings(m.line);
  return { id, ...(line?.[0] ? { description: line[0] } : {}), workKind, terms, skills, ...(agent ? { agent } : {}), trials };
}

/** Every file under `dir`, relative to it, skipping `node_modules`, `.git` and `.neusym`. */
export function projectFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  const walk = (d: string) => {
    for (const entry of readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === '.neusym' || entry.name === 'dist') continue;
      const full = join(d, entry.name);
      if (entry.isDirectory()) walk(full);
      else out.push(relative(dir, full));
    }
  };
  walk(dir);
  return out;
}
