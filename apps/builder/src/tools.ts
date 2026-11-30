import type { ToolDefinition } from '@neusym/contract-tools';
import type { AuthorityLevel } from '@neusym/sdk';
import { LEVELS, SECTIONS, levelBaseline, readKitOverview, type KitInfo } from './catalog.js';
import { draftKitIds, withKits } from './draft.js';
import type { PlanResult } from './plan.js';
import type { DraftSession } from './session.js';

export const READ_TOOLS = ['kits_list', 'kit_describe', 'level_baseline', 'draft_read', 'draft_plan'] as const;
export const WRITE_TOOL = 'draft_write';
export const PLAN_TOOL = 'draft_plan';
export const BUILDER_TOOLS: readonly string[] = [...READ_TOOLS, WRITE_TOOL];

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

/** The first sentence of a description, at most `max` characters. */
export function firstSentence(text: string, max = 140): string {
  const m = /^(.+?[.!?])(\s|$)/.exec(text);
  const s = (m?.[1] ?? text).trim();
  return s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s;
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

/**
 * The builder agent's tools over the shared draft. All but `draft_write` only read. Results come
 * from this host (the installed manifests and the planner), so they are marked trusted. `draft_plan`
 * fails while the plan fails, which is what the task's completion criterion counts.
 */
export function builderTools(session: DraftSession, onNote: (n: ToolNote) => void = () => undefined): ToolDefinition[] {
  const catalog = session.catalog;
  const note = (tool: string, text: string, ok = true) => onNote({ tool, text, ok });
  return [
    {
      name: 'kits_list',
      description:
        'Lists the installed kits: id, section, lowest level it runs at, one-line summary, ports it provides and requires, and grants it needs. Filter by section to keep it short.',
      effect: 'read',
      parallelSafe: true,
      inputSchema: {
        type: 'object',
        properties: { section: { type: 'string', enum: SECTIONS } },
        additionalProperties: false,
      },
      execute(args) {
        const section = typeof args.section === 'string' ? args.section : undefined;
        const kits = catalog.kits.filter((k) => section === undefined || k.section === section);
        note('kits_list', section ? `${kits.length} ${section} kits` : `${kits.length} kits`);
        return { data: { kits: kits.map(brief) }, untrusted: false };
      },
    },
    {
      name: 'kit_describe',
      description: "One kit in full: what its README says it does, its ports, the guards it adds, its settings and defaults, and the grants it needs.",
      effect: 'read',
      parallelSafe: true,
      inputSchema: {
        type: 'object',
        required: ['id'],
        properties: { id: { type: 'string', minLength: 1 } },
        additionalProperties: false,
      },
      execute(args) {
        const id = String(args.id);
        const kit = catalog.byId(id);
        if (!kit) {
          note('kit_describe', `${id}: not installed`, false);
          const near = catalog.kits.filter((k) => k.id.includes(id) || id.includes(k.id)).map((k) => k.id);
          return { data: { found: false, id, ...(near.length > 0 ? { didYouMean: near } : {}) }, untrusted: false };
        }
        note('kit_describe', id);
        return {
          data: {
            found: true,
            ...brief(kit),
            package: kit.spec,
            optional: kit.optional,
            authorityFor: kit.authorityFor,
            guards: kit.contributes.map((c) => `${c.point} ${c.kind} (${c.phase})`),
            settings: kit.config,
            readme: readKitOverview(kit),
          },
          untrusted: false,
        };
      },
    },
    {
      name: 'level_baseline',
      description:
        "The fewest kits an authority level requires, with the reason for each, plus one executor if you name it. Start a draft from this, then add what the job needs.",
      effect: 'read',
      parallelSafe: true,
      inputSchema: {
        type: 'object',
        required: ['level'],
        properties: {
          level: { type: 'string', enum: LEVELS },
          executor: { type: 'string', enum: EXECUTORS },
        },
        additionalProperties: false,
      },
      execute(args) {
        const level = String(args.level) as AuthorityLevel;
        const executor = typeof args.executor === 'string' ? [args.executor] : [];
        const base = levelBaseline(catalog, level, executor);
        note('level_baseline', `${level}: ${base.kits.length} kits`);
        return {
          data: {
            level,
            kits: base.kits.map((k) => ({ id: k.id, why: base.reasons[k.id] ?? [] })),
            grants: base.grants,
            ...(base.unmet.length > 0 ? { unmet: base.unmet } : {}),
            ...(executor.length === 0 ? { note: 'No executor included: add harness, cli-executor or procedure-executor so the environment can run tasks.' } : {}),
          },
          untrusted: false,
        };
      },
    },
    {
      name: 'draft_read',
      description: 'The draft workspace file as it is now: level, profile, kits, grants, the other fields it keeps, and the latest plan result.',
      effect: 'read',
      parallelSafe: true,
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      execute() {
        const d = session.draft;
        note('draft_read', `${d.level} · ${d.kits.length} kits`);
        return {
          data: {
            file: d.file,
            exists: d.existed || session.plan !== undefined,
            level: d.level,
            profile: d.profile,
            kits: draftKitIds(d, catalog),
            notInstalledHere: d.kits.filter((s) => catalog.bySpec(s) === undefined),
            grants: d.grants,
            otherFields: Object.keys(d.extra),
            plan: planView(session.plan),
          },
          untrusted: false,
        };
      },
    },
    {
      name: WRITE_TOOL,
      description:
        'Writes the draft: the authority level and the COMPLETE kit list by id (it replaces the list), optionally the profile. Grants for kits that need one are set for you. Returns the plan result for the new draft.',
      effect: 'draft',
      inputSchema: {
        type: 'object',
        required: ['level', 'kits'],
        properties: {
          level: { type: 'string', enum: LEVELS },
          kits: { type: 'array' },
          profile: { type: 'string', minLength: 1 },
        },
        additionalProperties: false,
      },
      async execute(args) {
        const level = String(args.level) as AuthorityLevel;
        const ids = Array.isArray(args.kits) ? args.kits.map(String) : [];
        const unknown = ids.filter((id) => catalog.byId(id) === undefined);
        if (unknown.length > 0) {
          note(WRITE_TOOL, `not written: ${unknown.join(', ')} not installed`, false);
          return { data: { written: false, notInstalled: unknown, hint: 'Use kit ids from kits_list.' }, untrusted: false };
        }
        const profile = typeof args.profile === 'string' ? args.profile : undefined;
        const plan = await session.commit(
          (d) => withKits({ ...d, level, ...(profile !== undefined ? { profile } : {}) }, catalog, ids),
          'builder'
        );
        const d = session.draft;
        note(WRITE_TOOL, `${level} · ${ids.length} kits · ${planNote(plan)}`, plan.ok);
        return {
          data: { written: d.file, level: d.level, profile: d.profile, kits: draftKitIds(d, catalog), grants: d.grants, plan: planView(plan) },
          untrusted: false,
        };
      },
    },
    {
      name: PLAN_TOOL,
      description: 'Runs neusym plan on the draft. Succeeds only when the plan passes; otherwise fails with every plan error.',
      effect: 'read',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      async execute() {
        const plan = await session.replan();
        note(PLAN_TOOL, planNote(plan), plan.ok);
        if (!plan.ok) throw new PlanFailedError(`neusym plan refused the draft:\n${plan.errors.join('\n')}`);
        return { data: planView(plan), untrusted: false };
      },
    },
  ];
}
