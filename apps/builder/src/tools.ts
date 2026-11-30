import type { ToolDefinition } from '@neusym/contract-tools';
import type { AuthorityLevel } from '@neusym/sdk';
import { LEVELS, SECTIONS, firstSentence, levelBaseline, readKitOverview, type KitInfo } from './catalog.js';
import { draftKitIds, withBinding, withKits, withKitSettings, withPack } from './draft.js';
import { MODEL_SOURCES, describeModel, modelBinding, type ModelSource } from './models.js';
import { PACK_ID, kitsForPack, packEntry, packFiles, type PackContent, type PackSkill, type PackTerm, type PackTrial } from './pack.js';
import type { PlanResult } from './plan.js';
import type { DraftSession } from './session.js';

export const READ_TOOLS = ['kits_list', 'kit_describe', 'level_baseline', 'draft_read', 'draft_plan'] as const;
export const WRITE_TOOLS = ['draft_write', 'kit_configure', 'model_bind', 'pack_write', 'readme_write'] as const;
export const WRITE_TOOL = 'draft_write';
export const PLAN_TOOL = 'draft_plan';
export const BUILDER_TOOLS: readonly string[] = [...READ_TOOLS, ...WRITE_TOOLS];

const EXECUTORS = ['harness', 'cli-executor', 'procedure-executor'] as const;

/** One line for the conversation log each time the builder uses a tool. */
export interface ToolNote {
  readonly tool: string;
  readonly text: string;
  readonly ok: boolean;
}

class PlanFailedError extends Error {
  readonly code = 'PLAN_FAILED';
}

function brief(kit: KitInfo): Record<string, unknown> {
  return {
    id: kit.id,
    section: kit.section,
    minLevel: kit.minLevel,
    ...(kit.edition === 'ee' ? { edition: 'ee' } : {}),
    summary: firstSentence(kit.summary),
    ...(kit.provides.length > 0 ? { provides: kit.provides } : {}),
    ...(kit.requires.length > 0 ? { requires: kit.requires } : {}),
    ...(kit.grants.length > 0 ? { needsGrant: kit.grants } : {}),
  };
}

export function planView(plan: PlanResult | undefined): Record<string, unknown> {
  if (plan === undefined) return { planned: false };
  return plan.ok
    ? { passes: true, kits: plan.kits.length, drivers: plan.drivers }
    : { passes: false, errors: plan.errors };
}

function planNote(plan: PlanResult): string {
  return plan.ok ? `plan ✓ ${plan.kits.length} kits` : `plan ✗ ${plan.errors.length} error${plan.errors.length === 1 ? '' : 's'}`;
}

function isMap(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function optStrings(v: unknown, label: string, problems: string[]): string[] | undefined {
  if (v === undefined) return undefined;
  if (!Array.isArray(v) || v.some((x) => typeof x !== 'string' || x.trim().length === 0)) {
    problems.push(`${label} must be a list of non-empty strings.`);
    return undefined;
  }
  return v.map((x) => (x as string).trim());
}

const SLUG = /^[a-z0-9][a-z0-9-]{0,59}$/;

/** Checks `pack_write` arguments into pack content, or lists what is wrong with them. */
export function parsePackArgs(args: Record<string, unknown>): { pack?: PackContent; problems: string[] } {
  const problems: string[] = [];
  const id = String(args.id ?? '');
  if (!PACK_ID.test(id)) problems.push('id must be lowercase letters, digits and dashes, starting with a letter (at most 40).');
  const terms: PackTerm[] = [];
  for (const [i, t] of (Array.isArray(args.terms) ? args.terms : []).entries()) {
    if (!isMap(t) || typeof t.canonical !== 'string' || t.canonical.trim().length === 0) {
      problems.push(`terms[${i}] needs a "canonical" name.`);
      continue;
    }
    const aliases = optStrings(t.aliases, `terms[${i}].aliases`, problems);
    terms.push({ canonical: t.canonical.trim(), ...(typeof t.description === 'string' && t.description.trim() ? { description: t.description.trim() } : {}), ...(aliases ? { aliases } : {}) });
  }
  const skills: PackSkill[] = [];
  for (const [i, s] of (Array.isArray(args.skills) ? args.skills : []).entries()) {
    if (!isMap(s) || typeof s.id !== 'string' || !SLUG.test(s.id) || typeof s.title !== 'string' || typeof s.body !== 'string' || s.body.trim().length === 0) {
      problems.push(`skills[${i}] needs an "id" (lowercase, dashes), a "title" and a "body".`);
      continue;
    }
    const triggers = optStrings(s.triggers, `skills[${i}].triggers`, problems);
    skills.push({ id: s.id, title: s.title.trim(), ...(triggers ? { triggers } : {}), body: s.body });
  }
  const trials: PackTrial[] = [];
  for (const [i, t] of (Array.isArray(args.trials) ? args.trials : []).entries()) {
    if (!isMap(t) || typeof t.name !== 'string' || !SLUG.test(t.name) || typeof t.prompt !== 'string' || t.prompt.trim().length === 0) {
      problems.push(`trials[${i}] needs a "name" (lowercase, dashes) and a "prompt".`);
      continue;
    }
    const inc = optStrings(t.outputIncludes, `trials[${i}].outputIncludes`, problems);
    const exc = optStrings(t.outputExcludes, `trials[${i}].outputExcludes`, problems);
    trials.push({ name: t.name, prompt: t.prompt.trim(), ...(inc ? { outputIncludes: inc } : {}), ...(exc ? { outputExcludes: exc } : {}) });
  }
  for (const [label, list] of [['skill ids', skills.map((s) => s.id)], ['trial names', trials.map((t) => t.name)], ['term names', terms.map((t) => t.canonical.toLowerCase())]] as const) {
    if (new Set(list).size !== list.length) problems.push(`${label} must be unique.`);
  }
  const instructions = typeof args.agentInstructions === 'string' ? args.agentInstructions.trim() : '';
  const maxSteps = typeof args.agentMaxSteps === 'number' && Number.isInteger(args.agentMaxSteps) && args.agentMaxSteps > 0 ? args.agentMaxSteps : undefined;
  const workKind = typeof args.workKind === 'string' && SLUG.test(args.workKind) ? args.workKind : 'general';
  if (problems.length > 0) return { problems };
  return {
    pack: {
      id,
      ...(typeof args.description === 'string' && args.description.trim() ? { description: args.description.trim() } : {}),
      workKind,
      terms,
      skills,
      ...(instructions.length > 0 ? { agent: { instructions, ...(maxSteps !== undefined ? { maxSteps } : {}) } } : {}),
      trials,
    },
    problems,
  };
}

/**
 * The builder agent's tools over the shared project. The five read tools change nothing; the five
 * write tools each change one part of the environment and return the plan for the result.
 * Results come from this host (installed manifests, the planner), so they are marked trusted.
 * `draft_plan` fails while the plan fails, which is what a build task's completion criterion counts.
 */
export function builderTools(session: DraftSession, onNote: (n: ToolNote) => void = () => undefined): ToolDefinition[] {
  const catalog = session.catalog;
  const note = (tool: string, text: string, ok = true) => onNote({ tool, text, ok });
  const result = (data: Record<string, unknown>) => ({ data, untrusted: false as const });
  const afterWrite = (plan: PlanResult) => ({ plan: planView(plan) });
  return [
    {
      name: 'kits_list',
      description:
        'Lists the installed kits: id, section, lowest level it runs at, one-line summary, ports it provides and requires, and grants it needs. Filter by section to keep it short.',
      effect: 'read',
      parallelSafe: true,
      inputSchema: { type: 'object', properties: { section: { type: 'string', enum: SECTIONS } }, additionalProperties: false },
      execute(args) {
        const section = typeof args.section === 'string' ? args.section : undefined;
        const kits = catalog.kits.filter((k) => section === undefined || k.section === section);
        note('kits_list', section ? `${kits.length} ${section} kits` : `${kits.length} kits`);
        return result({ kits: kits.map(brief) });
      },
    },
    {
      name: 'kit_describe',
      description:
        "One kit in full: what its README says it does, its ports, the guards it adds, every setting with its type and default, the draft's current settings for it, and the grants it needs.",
      effect: 'read',
      parallelSafe: true,
      inputSchema: { type: 'object', required: ['id'], properties: { id: { type: 'string', minLength: 1 } }, additionalProperties: false },
      execute(args) {
        const id = String(args.id);
        const kit = catalog.byId(id);
        if (!kit) {
          note('kit_describe', `${id}: not installed`, false);
          const near = catalog.kits.filter((k) => k.id.includes(id) || id.includes(k.id)).map((k) => k.id);
          return result({ found: false, id, ...(near.length > 0 ? { didYouMean: near } : {}) });
        }
        note('kit_describe', id);
        return result({
          found: true,
          ...brief(kit),
          package: kit.spec,
          optional: kit.optional,
          authorityFor: kit.authorityFor,
          guards: kit.contributes.map((c) => `${c.point} ${c.kind} (${c.phase})`),
          settings: kit.config,
          currentSettings: session.draft.kitConfigs[kit.id] ?? {},
          readme: readKitOverview(kit),
        });
      },
    },
    {
      name: 'level_baseline',
      description:
        'The fewest kits an authority level requires, with the reason for each, plus one executor if you name it. Start a draft from this, then add what the job needs.',
      effect: 'read',
      parallelSafe: true,
      inputSchema: {
        type: 'object',
        required: ['level'],
        properties: { level: { type: 'string', enum: LEVELS }, executor: { type: 'string', enum: EXECUTORS } },
        additionalProperties: false,
      },
      execute(args) {
        const level = String(args.level) as AuthorityLevel;
        const executor = typeof args.executor === 'string' ? [args.executor] : [];
        const base = levelBaseline(catalog, level, executor);
        note('level_baseline', `${level}: ${base.kits.length} kits`);
        return result({
          level,
          kits: base.kits.map((k) => ({ id: k.id, why: base.reasons[k.id] ?? [] })),
          grants: base.grants,
          ...(base.unmet.length > 0 ? { unmet: base.unmet } : {}),
          ...(executor.length === 0 ? { note: 'No executor included: add harness, cli-executor or procedure-executor so the environment can run tasks.' } : {}),
        });
      },
    },
    {
      name: 'draft_read',
      description:
        "The environment as it is now: the workspace (level, profile, kits, grants, kit settings, model), its domain pack, the README notes, the files in the folder, and the latest plan result.",
      effect: 'read',
      parallelSafe: true,
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      execute() {
        const { draft: d, pack, notes } = session.project;
        note('draft_read', `${d.level} · ${d.kits.length} kits${pack ? ` · pack ${pack.id}` : ''}`);
        return result({
          folder: d.dir,
          level: d.level,
          profile: d.profile,
          kits: draftKitIds(d, catalog),
          notInstalledHere: d.kits.filter((s) => catalog.bySpec(s) === undefined),
          grants: d.grants,
          kitSettings: d.kitConfigs,
          model: describeModel(d).text,
          packs: d.packs,
          pack: pack ?? null,
          notes,
          otherFields: Object.keys(d.extra),
          plan: planView(session.plan),
        });
      },
    },
    {
      name: 'draft_write',
      description:
        'Writes the authority level and the COMPLETE kit list by id (it replaces the list), optionally the profile (test: in memory; local: SQLite and files on disk). Grants for kits that need one are set for you, and settings of kits you drop are dropped. Returns the plan.',
      effect: 'draft',
      inputSchema: {
        type: 'object',
        required: ['level', 'kits'],
        properties: { level: { type: 'string', enum: LEVELS }, kits: { type: 'array' }, profile: { type: 'string', minLength: 1 } },
        additionalProperties: false,
      },
      async execute(args) {
        const level = String(args.level) as AuthorityLevel;
        const ids = Array.isArray(args.kits) ? args.kits.map(String) : [];
        const unknown = ids.filter((id) => catalog.byId(id) === undefined);
        if (unknown.length > 0) {
          note('draft_write', `not written: ${unknown.join(', ')} not installed`, false);
          return result({ written: false, notInstalled: unknown, hint: 'Use kit ids from kits_list.' });
        }
        const profile = typeof args.profile === 'string' ? args.profile : undefined;
        const plan = await session.commit((d) => withKits({ ...d, level, ...(profile !== undefined ? { profile } : {}) }, catalog, ids), 'builder');
        const d = session.draft;
        note('draft_write', `${level} · ${ids.length} kits · ${planNote(plan)}`, plan.ok);
        return result({ written: d.file, level: d.level, profile: d.profile, kits: draftKitIds(d, catalog), grants: d.grants, ...afterWrite(plan) });
      },
    },
    {
      name: 'kit_configure',
      description:
        "Sets one kit's settings (it replaces that kit's settings; {} goes back to the defaults). Use only setting names kit_describe lists; plan checks names and values. Returns the plan.",
      effect: 'draft',
      inputSchema: {
        type: 'object',
        required: ['kit', 'settings'],
        properties: { kit: { type: 'string', minLength: 1 }, settings: { type: 'object' } },
        additionalProperties: false,
      },
      async execute(args) {
        const kitId = String(args.kit);
        const kit = catalog.byId(kitId);
        if (!kit || !session.kitIds.includes(kitId)) {
          note('kit_configure', `${kitId}: not in the draft`, false);
          return result({ written: false, problem: `Kit "${kitId}" is not in the draft; add it with draft_write first.` });
        }
        const settings = isMap(args.settings) ? args.settings : {};
        const unknown = Object.keys(settings).filter((k) => !kit.config.some((c) => c.name === k));
        if (unknown.length > 0) {
          note('kit_configure', `${kitId}: no setting ${unknown.join(', ')}`, false);
          return result({ written: false, unknownSettings: unknown, settings: kit.config });
        }
        const plan = await session.commit((d) => withKitSettings(d, kitId, settings), 'builder');
        note('kit_configure', `${kitId} · ${Object.keys(settings).join(', ') || 'defaults'} · ${planNote(plan)}`, plan.ok);
        return result({ kit: kitId, settings, ...afterWrite(plan) });
      },
    },
    {
      name: 'model_bind',
      description:
        "Chooses what answers for the environment's agent: subscription (the person's logged-in claude CLI, no API key), anthropic-api (ANTHROPIC_API_KEY), openai-compatible (an endpoint such as a local Ollama; baseUrl, model, optional apiKeyEnv), or scripted (no real model). Optionally sets the profile. Returns the plan.",
      effect: 'draft',
      inputSchema: {
        type: 'object',
        required: ['source'],
        properties: {
          source: { type: 'string', enum: MODEL_SOURCES },
          model: { type: 'string', minLength: 1 },
          baseUrl: { type: 'string', minLength: 1 },
          apiKeyEnv: { type: 'string', minLength: 1 },
          profile: { type: 'string', enum: ['test', 'local'] },
        },
        additionalProperties: false,
      },
      async execute(args) {
        const source = String(args.source) as ModelSource;
        const binding = modelBinding({
          source,
          ...(typeof args.model === 'string' ? { model: args.model } : {}),
          ...(typeof args.baseUrl === 'string' ? { baseUrl: args.baseUrl } : {}),
          ...(typeof args.apiKeyEnv === 'string' ? { apiKeyEnv: args.apiKeyEnv } : {}),
        });
        const profile = typeof args.profile === 'string' ? args.profile : undefined;
        const plan = await session.commit((d) => withBinding({ ...d, ...(profile !== undefined ? { profile } : {}) }, 'model', binding), 'builder');
        const model = describeModel(session.draft).text;
        note('model_bind', `${model.split(',')[0]} · ${planNote(plan)}`, plan.ok);
        return result({ model, profile: session.draft.profile, ...afterWrite(plan) });
      },
    },
    {
      name: 'pack_write',
      description:
        "Writes the environment's domain pack (it replaces the whole pack): terms of the domain, playbooks (step-by-step how-tos with trigger words), the instructions of the environment's own agent, and trial cases (a prompt and words the answer must or must not contain). The workspace loads it. Returns the kits that read it and the plan.",
      effect: 'draft',
      inputSchema: {
        type: 'object',
        required: ['id'],
        properties: {
          id: { type: 'string', minLength: 1 },
          description: { type: 'string' },
          workKind: { type: 'string' },
          terms: { type: 'array' },
          skills: { type: 'array' },
          agentInstructions: { type: 'string' },
          agentMaxSteps: { type: 'integer', minimum: 1 },
          trials: { type: 'array' },
        },
        additionalProperties: false,
      },
      async execute(args) {
        const { pack, problems } = parsePackArgs(args);
        const existing = session.project.pack;
        if (pack !== undefined && existing !== undefined && existing.id !== pack.id) problems.push(`The pack is "${existing.id}"; keep that id.`);
        if (pack === undefined || problems.length > 0) {
          note('pack_write', `not written: ${problems.length} problem${problems.length === 1 ? '' : 's'}`, false);
          return result({
            written: false,
            problems,
            shape: {
              terms: '[{canonical, description?, aliases?: string[]}]',
              skills: '[{id, title, triggers?: string[], body (Markdown)}]',
              trials: '[{name, prompt, outputIncludes?: string[], outputExcludes?: string[]}]',
            },
          });
        }
        const plan = await session.update((p) => ({ ...p, pack, draft: withPack(p.draft, packEntry(pack.id)) }), 'builder');
        const missing = kitsForPack(pack).filter((id) => !session.kitIds.includes(id));
        note('pack_write', `${pack.id} · ${pack.terms.length} terms · ${pack.skills.length} playbooks · ${pack.trials.length} trials · ${planNote(plan)}`, plan.ok);
        return result({
          written: packFiles(pack).map((f) => f.path),
          ...(missing.length > 0 ? { addTheseKits: missing, why: 'Each reads part of the pack: ontology the terms, skills the playbooks, harness the agent definition, evals the trial cases.' } : {}),
          ...afterWrite(plan),
        });
      },
    },
    {
      name: 'readme_write',
      description:
        "Sets what the README says beyond the files: a title, the purpose (two or three plain sentences), why each kit is in (by kit id), and what a person still has to do that these tools cannot (connect their systems, add documents, set secrets). Each field you pass replaces that field. Returns the plan.",
      effect: 'draft',
      inputSchema: {
        type: 'object',
        properties: { title: { type: 'string', minLength: 1 }, purpose: { type: 'string', minLength: 1 }, kitReasons: { type: 'object' }, todo: { type: 'array' } },
        additionalProperties: false,
      },
      async execute(args) {
        const reasons = isMap(args.kitReasons) ? Object.fromEntries(Object.entries(args.kitReasons).map(([k, v]) => [k, String(v)])) : undefined;
        const todo = Array.isArray(args.todo) ? args.todo.map(String).filter((t) => t.trim().length > 0) : undefined;
        const plan = await session.update(
          (p) => ({
            ...p,
            notes: {
              ...p.notes,
              ...(typeof args.title === 'string' ? { title: args.title.trim() } : {}),
              ...(typeof args.purpose === 'string' ? { purpose: args.purpose.trim() } : {}),
              ...(reasons !== undefined ? { kitReasons: reasons } : {}),
              ...(todo !== undefined ? { todo } : {}),
            },
          }),
          'builder'
        );
        const missingReasons = session.kitIds.filter((id) => !(session.project.notes.kitReasons ?? {})[id]);
        const written = session.lastWritten.includes('README.md');
        note('readme_write', `${written ? 'README' : "README is the person's own; not changed"} · ${session.project.notes.todo?.length ?? 0} to-dos · ${planNote(plan)}`, plan.ok);
        return result({
          ...(written
            ? { written: 'README.md' }
            : { written: false, why: "README.md is the person's own (it lacks the builder's first line), so it was not changed; the notes last only for this session. Tell the person what to add to it." }),
          ...(missingReasons.length > 0 ? { kitsWithoutReason: missingReasons } : {}),
          ...afterWrite(plan),
        });
      },
    },
    {
      name: PLAN_TOOL,
      description: 'Runs neusym plan on the environment folder. Succeeds only when the plan passes; otherwise fails with every plan error.',
      effect: 'read',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      async execute() {
        const plan = await session.replan();
        note(PLAN_TOOL, planNote(plan), plan.ok);
        if (!plan.ok) throw new PlanFailedError(`neusym plan refused the environment:\n${plan.errors.join('\n')}`);
        return result(planView(plan));
      },
    },
  ];
}
