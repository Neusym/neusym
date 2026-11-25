import { EXECUTOR_POINTS, type ContextBuildInput } from '@nsym/contract-executor';
import { RUNNER_CONTRACT, RUNNER_PORT, type RunnerEngine } from '@nsym/contract-runner';
import { SECRETS_CONTRACT, SECRETS_PORT, type SecretsPort } from '@nsym/contract-secrets';
import {
  SKILLS_CONTRACT,
  SKILLS_PORT,
  type ActivateSkillInput,
  type ActiveSkillPointer,
  type RegisterSkillInput,
  type SkillPackageConfig,
  type SkillScriptSpec,
  type SkillsPort,
  type SkillVersionRecord,
} from '@nsym/contract-skills';
import {
  CODE_TRIAL_TARGET_NOT_FOUND,
  TASKS_CONTRACT,
  TASKS_PORT,
  type TasksPort,
} from '@nsym/contract-tasks';
import { TOOLS_CONTRACT, TOOLS_PORT, type ToolsPort } from '@nsym/contract-tools';
import {
  compareText,
  stableHash,
  StoreError,
  type ContextItem,
  type KitDefinition,
  type KitEnginePort,
  type KitManifest,
  type RuntimeContext,
} from '@nsym/sdk';
import kitJson from '../kit.json' with { type: 'json' };
import { matchesSkillTriggers, parseSkillMarkdown, validateSkillPackage } from './skill-md.js';

export { matchesSkillTriggers, parseSkillMarkdown, validateSkillPackage };
export type { SkillPackageConfig, SkillScriptSpec };

export const SKILLS_KIT: KitManifest = kitJson as KitManifest;

const COLLECTION = 'skill_packages' as const;
const MAX_CAS_ATTEMPTS = 5;
const headDocId = (name: string): string => `__head__:${name}`;
const activeDocId = (name: string): string => `__active__:${name}`;

interface StoredSkillHead {
  readonly kind: 'head';
  readonly latestVersion: number;
}

interface StoredSkillVersion extends SkillVersionRecord {
  readonly kind: 'skill';
}

interface StoredActiveSkillPointer {
  readonly kind: 'active';
  readonly pointerName: string;
  readonly skillVersionId: string;
  readonly version: number;
  readonly releaseId?: string;
  readonly activatedAt: string;
  readonly activatedBy?: string;
}

function toSkillRecord(doc: StoredSkillVersion): SkillVersionRecord {
  const { kind: _kind, ...record } = doc;
  return record;
}

function toActivePointer(doc: StoredActiveSkillPointer): ActiveSkillPointer {
  return {
    name: doc.pointerName,
    skillVersionId: doc.skillVersionId,
    version: doc.version,
    ...(doc.releaseId !== undefined ? { releaseId: doc.releaseId } : {}),
    activatedAt: doc.activatedAt,
    ...(doc.activatedBy !== undefined ? { activatedBy: doc.activatedBy } : {}),
  };
}

function isCasConflict(err: unknown): boolean {
  return err instanceof StoreError && err.code === 'CAS_CONFLICT';
}

export const skillsKit: KitDefinition = {
  manifest: SKILLS_KIT,
  contracts: {
    ports: [SKILLS_CONTRACT, RUNNER_CONTRACT, SECRETS_CONTRACT, TASKS_CONTRACT, TOOLS_CONTRACT],
    points: [...EXECUTOR_POINTS],
  },
  create(handles, config) {
    const allowScriptsWithoutRunner = config.allowScriptsWithoutRunner as boolean;
    const configuredPackages = (config.packages ?? []) as readonly SkillPackageConfig[];
    const markdownPackages = ((config.markdownPackages ?? []) as readonly string[]).map((md) =>
      parseSkillMarkdown(md)
    );
    const packages: readonly SkillPackageConfig[] = [...configuredPackages, ...markdownPackages];
    for (const pkg of packages) {
      const errors = validateSkillPackage(pkg);
      if (errors.length > 0) {
        throw new Error(errors.join(' '));
      }
    }
    const runner = handles.getPort<KitEnginePort<RunnerEngine>>(RUNNER_PORT);

    // Fail closed: skill scripts require an isolated runner unless explicitly allowed
    const hasScripts = packages.some((p) => p.script !== undefined);
    if (hasScripts && !runner && !allowScriptsWithoutRunner) {
      throw new Error(
        'Skill packages with scripts require runner@1 to be bound (or set allowScriptsWithoutRunner: true).'
      );
    }

    // Per-trace shadow evaluation overrides (consulted ONLY when ctx.mode === 'shadow').
    const shadowOverrides = new Map<string, string>();
    const shadowKey = (ctx: RuntimeContext): string => `${ctx.tenantId}:${ctx.traceId}`;

    const getSkill = async (ctx: RuntimeContext, skillVersionId: string): Promise<SkillVersionRecord | undefined> => {
      if (skillVersionId.startsWith('__')) return undefined;
      const doc = await handles.storeFor(ctx).get<StoredSkillVersion>(COLLECTION, skillVersionId);
      if (!doc || doc.data.kind !== 'skill') return undefined;
      return toSkillRecord(doc.data);
    };

    const listSkills = async (ctx: RuntimeContext, name?: string): Promise<readonly SkillVersionRecord[]> => {
      const store = handles.storeFor(ctx);
      const docs =
        name !== undefined
          ? await store.query<StoredSkillVersion>(COLLECTION, { index: 'by_name', values: [name] })
          : await store.query<StoredSkillVersion>(COLLECTION, { index: 'by_kind', values: ['skill'] });
      return docs
        .filter((d) => d.data.kind === 'skill')
        .map((d) => toSkillRecord(d.data))
        .sort((a, b) => compareText(a.name, b.name) || a.version - b.version);
    };

    const registerSkill = async (ctx: RuntimeContext, input: RegisterSkillInput): Promise<SkillVersionRecord> => {
      const candidatePkg: SkillPackageConfig = {
        id: input.name,
        workKind: input.workKind,
        title: input.title,
        instructions: input.instructions,
        ...(input.triggers !== undefined ? { triggers: input.triggers } : {}),
        ...(input.script !== undefined ? { script: input.script } : {}),
      };
      // Coded, so a caller (the operator server) can answer a bad registration as a client error.
      const errors = validateSkillPackage(candidatePkg);
      if (errors.length > 0) {
        throw Object.assign(new Error(errors.join(' ')), { code: 'INVALID_SKILL' });
      }
      if (candidatePkg.script !== undefined && !runner && !allowScriptsWithoutRunner) {
        throw Object.assign(
          new Error('Skill packages with scripts require runner@1 to be bound (or set allowScriptsWithoutRunner: true).'),
          { code: 'INVALID_SKILL' }
        );
      }

      const triggers =
        input.triggers !== undefined ? [...new Set(input.triggers.map((t) => t.trim()).filter(Boolean))] : undefined;
      const specHash = stableHash({
        name: input.name,
        workKind: input.workKind.trim(),
        title: input.title.trim(),
        instructions: input.instructions,
        ...(triggers !== undefined ? { triggers } : {}),
        ...(input.script !== undefined ? { script: input.script } : {}),
      });

      const store = handles.storeFor(ctx);
      const hId = headDocId(input.name);
      for (let attempt = 1; ; attempt++) {
        const headDoc = await store.get<StoredSkillHead>(COLLECTION, hId);
        const version = (headDoc?.data.latestVersion ?? 0) + 1;
        const id = `${input.name}@v${version}`;
        const record: SkillVersionRecord = {
          id,
          name: input.name,
          version,
          workKind: input.workKind.trim(),
          title: input.title.trim(),
          instructions: input.instructions,
          ...(triggers !== undefined && triggers.length > 0 ? { triggers } : {}),
          ...(input.script !== undefined ? { script: structuredClone(input.script) } : {}),
          specHash,
          createdAt: ctx.nowIso(),
          ...(ctx.actorId !== undefined ? { createdBy: ctx.actorId } : {}),
        };
        const nextHead: StoredSkillHead = { kind: 'head', latestVersion: version };
        const storedSkill: StoredSkillVersion = { kind: 'skill', ...record };
        try {
          await store.commit({
            writes: [
              {
                kind: 'put',
                collection: COLLECTION,
                id: hId,
                data: nextHead as unknown as Record<string, unknown>,
                expectedVersion: headDoc?.version ?? 0,
              },
              {
                kind: 'put',
                collection: COLLECTION,
                id,
                data: storedSkill as unknown as Record<string, unknown>,
                expectedVersion: 0,
              },
            ],
          });
          return record;
        } catch (err) {
          if (!isCasConflict(err) || attempt >= MAX_CAS_ATTEMPTS) throw err;
        }
      }
    };

    const getActiveSkill = async (ctx: RuntimeContext, name: string): Promise<ActiveSkillPointer | undefined> => {
      const doc = await handles.storeFor(ctx).get<StoredActiveSkillPointer>(COLLECTION, activeDocId(name));
      if (!doc || doc.data.kind !== 'active') return undefined;
      return toActivePointer(doc.data);
    };

    const setActiveSkill = async (ctx: RuntimeContext, input: ActivateSkillInput): Promise<ActiveSkillPointer> => {
      const skill = await getSkill(ctx, input.skillVersionId);
      if (!skill) {
        throw new Error(`Skill version "${input.skillVersionId}" was not found.`);
      }
      const store = handles.storeFor(ctx);
      const aId = activeDocId(skill.name);
      for (let attempt = 1; ; attempt++) {
        const existing = await store.get<StoredActiveSkillPointer>(COLLECTION, aId);
        const storedPtr: StoredActiveSkillPointer = {
          kind: 'active',
          pointerName: skill.name,
          skillVersionId: skill.id,
          version: skill.version,
          ...(input.releaseId !== undefined ? { releaseId: input.releaseId } : {}),
          activatedAt: ctx.nowIso(),
          ...(ctx.actorId !== undefined ? { activatedBy: ctx.actorId } : {}),
        };
        try {
          await store.commit({
            writes: [
              {
                kind: 'put',
                collection: COLLECTION,
                id: aId,
                data: storedPtr as unknown as Record<string, unknown>,
                expectedVersion: existing?.version ?? 0,
              },
            ],
          });
          return toActivePointer(storedPtr);
        } catch (err) {
          if (!isCasConflict(err) || attempt >= MAX_CAS_ATTEMPTS) throw err;
        }
      }
    };

    const listActiveSkills = async (ctx: RuntimeContext): Promise<readonly SkillVersionRecord[]> => {
      const store = handles.storeFor(ctx);
      const pointers = await store.query<StoredActiveSkillPointer>(COLLECTION, {
        index: 'by_kind',
        values: ['active'],
      });
      const active: SkillVersionRecord[] = [];
      for (const ptrDoc of pointers) {
        if (ptrDoc.data.kind !== 'active') continue;
        const skill = await getSkill(ctx, ptrDoc.data.skillVersionId);
        if (skill) active.push(skill);
      }
      return active.sort((a, b) => compareText(a.name, b.name));
    };

    const port: SkillsPort = {
      registerSkill,
      getSkill,
      listSkills,
      setActiveSkill,
      getActiveSkill,
      listActiveSkills,
      async setShadowSkillOverride(ctx, skillVersionId) {
        const key = shadowKey(ctx);
        if (skillVersionId === undefined) {
          shadowOverrides.delete(key);
        } else {
          shadowOverrides.set(key, skillVersionId);
        }
      },
    };

    return {
      ports: { [SKILLS_PORT]: port },
      collectors: {
        'skill-playbook': async (ctx: RuntimeContext, input: ContextBuildInput): Promise<readonly ContextItem[]> => {
          const merged = new Map<string, SkillPackageConfig & { readonly version?: number }>();
          for (const pkg of packages) {
            merged.set(pkg.id, pkg);
          }
          for (const stored of await listActiveSkills(ctx)) {
            merged.set(stored.name, {
              id: stored.name,
              workKind: stored.workKind,
              title: stored.title,
              instructions: stored.instructions,
              ...(stored.triggers !== undefined ? { triggers: stored.triggers } : {}),
              ...(stored.script !== undefined ? { script: stored.script } : {}),
              version: stored.version,
            });
          }
          if ((ctx.mode ?? 'live') === 'shadow') {
            const overrideId = shadowOverrides.get(shadowKey(ctx));
            if (overrideId !== undefined) {
              const cand = await getSkill(ctx, overrideId);
              if (cand) {
                merged.set(cand.name, {
                  id: cand.name,
                  workKind: cand.workKind,
                  title: cand.title,
                  instructions: cand.instructions,
                  ...(cand.triggers !== undefined ? { triggers: cand.triggers } : {}),
                  ...(cand.script !== undefined ? { script: cand.script } : {}),
                  version: cand.version,
                });
              }
            }
          } else if (ctx.taskId !== undefined) {
            const tasks = handles.getPort<TasksPort>(TASKS_PORT);
            if (tasks) {
              const task = await tasks.getTask(ctx, ctx.taskId);
              const trialTarget = task?.evalTrial?.target;
              if (trialTarget?.kind === 'skill') {
                const cand = await getSkill(ctx, trialTarget.id);
                if (!cand) {
                  throw Object.assign(
                    new Error(`Trial target skill "${trialTarget.id}" was not found.`),
                    { code: CODE_TRIAL_TARGET_NOT_FOUND, retryable: false }
                  );
                }
                merged.set(cand.name, {
                  id: cand.name,
                  workKind: cand.workKind,
                  title: cand.title,
                  instructions: cand.instructions,
                  ...(cand.triggers !== undefined ? { triggers: cand.triggers } : {}),
                  ...(cand.script !== undefined ? { script: cand.script } : {}),
                  version: cand.version,
                });
              }
            }
          }

          return [...merged.values()]
            .filter((pkg) => matchesSkillTriggers(pkg, input?.query))
            .map((pkg) => ({
              id: `skill:${pkg.id}`,
              source: 'system',
              tenantId: ctx.tenantId,
              kind: 'skill_playbook',
              content: {
                id: pkg.id,
                ...(pkg.version !== undefined ? { version: pkg.version } : {}),
                workKind: pkg.workKind,
                title: pkg.title,
                instructions: pkg.instructions,
                ...(pkg.script !== undefined && runner !== undefined ? { toolName: `skill.${pkg.id}` } : {}),
              },
              tainted: false,
            }));
        },
      },
      start() {
        const tools = handles.getPort<ToolsPort>(TOOLS_PORT);
        if (!tools || !runner) return;

        for (const pkg of packages) {
          if (!pkg.script) continue;
          const toolName = `skill.${pkg.id}`;
          if (tools.getTool(toolName)) continue;
          const script = pkg.script;
          tools.registerTool({
            name: toolName,
            description: `Run isolated skill "${pkg.title}" (${pkg.workKind}).`,
            effect: 'draft',
            inputSchema: {
              type: 'object',
              additionalProperties: false,
              properties: {
                input: { type: 'string' },
              },
            },
            async execute(args, env) {
              const res = await runner.exec(env.ctx, {
                command: script.command,
                args: [...(script.args ?? [])],
                ...(script.files !== undefined ? { files: script.files } : {}),
                ...(typeof args.input === 'string' ? { env: { SKILL_INPUT: args.input } } : {}),
              });
              const secrets = handles.getPort<SecretsPort>(SECRETS_PORT);
              const stdout = secrets ? secrets.redactText(env.ctx, res.stdout) : res.stdout;
              const stderr = secrets ? secrets.redactText(env.ctx, res.stderr) : res.stderr;
              return {
                untrusted: true,
                data: { exitCode: res.exitCode, timedOut: res.timedOut, stdout, stderr },
              };
            },
          });
        }
      },
    };
  },
};

export function createSkillsKit(): KitDefinition {
  return skillsKit;
}

export default skillsKit;
