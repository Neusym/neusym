import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { extname, isAbsolute, resolve, sep } from 'node:path';
import type { DomainConfigManifest, PackManifest, WorkspaceConfig } from '@nsym/sdk';
import { parseMarkdownFrontmatter, parseYaml } from './yaml.js';

export interface DomainAgentDefSeed {
  readonly name: string;
  readonly instructions: string;
  readonly model?: string;
  readonly toolAllowlist?: readonly string[];
  readonly maxSteps?: number;
  readonly temperature?: number;
  /** When true (default), activate this agent definition if no active version exists yet for `name`. */
  readonly activate?: boolean;
}

export interface DomainDefectDefinitionSeed {
  readonly id: string;
  readonly title: string;
  readonly severity: 'low' | 'medium' | 'high' | 'critical';
  readonly remediationTarget?: string;
  readonly description?: string;
}

export interface DomainPolicyRuleSeed {
  readonly id?: string;
  readonly resourceType: string;
  readonly resource?: string;
  readonly relation: string;
  readonly actorId: string;
  readonly effect: 'allow' | 'deny';
}

export interface ResolvedDomainSeeds {
  readonly agentDefs: readonly DomainAgentDefSeed[];
  readonly defectDefinitions: readonly DomainDefectDefinitionSeed[];
  readonly policyRules: readonly DomainPolicyRuleSeed[];
}

export interface ResolvedDomainBundle {
  readonly ontology?: {
    readonly strictEntityTypes?: boolean;
    readonly terms: readonly Record<string, unknown>[];
  };
  readonly ruleTables: readonly Record<string, unknown>[];
  readonly skillPackages: readonly Record<string, unknown>[];
  readonly skillMarkdownPackages: readonly string[];
  readonly triggers: readonly Record<string, unknown>[];
  readonly seeds: ResolvedDomainSeeds;
  readonly files: readonly string[];
}

export interface ResolvedWorkspaceDomain {
  readonly kitConfigs: Readonly<Record<string, Record<string, unknown>>>;
  readonly seeds: ResolvedDomainSeeds;
  readonly files: readonly string[];
}

const VALID_DEFECT_SEVERITIES: ReadonlySet<string> = new Set(['low', 'medium', 'high', 'critical']);
const VALID_POLICY_EFFECTS: ReadonlySet<string> = new Set(['allow', 'deny']);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Reads a JSON (`.json`) or YAML (`.yaml` / `.yml`) config file into a plain object/value. */
export function readConfigFile<T = unknown>(filePath: string): T {
  const raw = readFileSync(filePath, 'utf8');
  const ext = extname(filePath).toLowerCase();
  if (ext === '.yaml' || ext === '.yml') {
    return parseYaml(raw, filePath) as T;
  }
  return JSON.parse(raw) as T;
}

/**
 * Resolves a relative domain asset path strictly inside `baseDir`, rejecting absolute paths,
 * backslashes, NUL bytes, missing files, directories, and symlinks pointing outside `baseDir`.
 */
export function resolveSafeDomainAssetPath(baseDir: string, relPath: string, label: string): string {
  if (
    typeof relPath !== 'string' ||
    relPath.trim().length === 0 ||
    relPath.includes('\0') ||
    relPath.includes('\\') ||
    isAbsolute(relPath)
  ) {
    throw new Error(`${label}: domain asset path "${String(relPath)}" must be a safe relative path.`);
  }
  const realBase = realpathSync(resolve(baseDir));
  const candidate = resolve(realBase, relPath);
  if (candidate !== realBase && !candidate.startsWith(realBase + sep)) {
    throw new Error(`${label}: domain asset path "${relPath}" escapes "${baseDir}".`);
  }
  if (!existsSync(candidate)) {
    throw new Error(`${label}: domain asset file "${relPath}" was not found under "${baseDir}".`);
  }
  const lst = lstatSync(candidate);
  const realCandidate = realpathSync(candidate);
  if (realCandidate !== realBase && !realCandidate.startsWith(realBase + sep)) {
    throw new Error(`${label}: domain asset symlink "${relPath}" points outside "${baseDir}".`);
  }
  if (!lst.isFile() && !lstatSync(realCandidate).isFile()) {
    throw new Error(`${label}: domain asset path "${relPath}" must name a regular file.`);
  }
  return realCandidate;
}

function asObjectList(
  raw: unknown,
  wrapperKey: string,
  label: string
): readonly Record<string, unknown>[] {
  if (Array.isArray(raw)) {
    if (!raw.every(isPlainObject)) {
      throw new Error(`${label}: expected an array of objects.`);
    }
    return raw;
  }
  if (isPlainObject(raw)) {
    if (Array.isArray(raw[wrapperKey])) {
      const inner = raw[wrapperKey] as unknown[];
      if (!inner.every(isPlainObject)) {
        throw new Error(`${label}.${wrapperKey}: expected an array of objects.`);
      }
      return inner;
    }
    return [raw];
  }
  throw new Error(`${label}: expected an object or array of objects.`);
}

function validateAgentDefSeed(raw: Record<string, unknown>, label: string): DomainAgentDefSeed {
  const name = typeof raw.name === 'string' && raw.name.trim().length > 0 ? raw.name.trim() : 'default';
  if (typeof raw.instructions !== 'string' || raw.instructions.trim().length === 0) {
    throw new Error(`${label}: agentDef "${name}" requires non-empty string "instructions".`);
  }
  const model =
    raw.model !== undefined
      ? (() => {
          if (typeof raw.model !== 'string' || raw.model.trim().length === 0) {
            throw new Error(`${label}: agentDef "${name}" model must be a non-empty string.`);
          }
          return raw.model.trim();
        })()
      : undefined;
  let toolAllowlist: string[] | undefined;
  if (raw.toolAllowlist !== undefined) {
    if (!Array.isArray(raw.toolAllowlist) || raw.toolAllowlist.some((t) => typeof t !== 'string' || t.trim().length === 0)) {
      throw new Error(`${label}: agentDef "${name}" toolAllowlist must be an array of non-empty strings.`);
    }
    toolAllowlist = raw.toolAllowlist.map((t) => (t as string).trim());
  }
  if (raw.maxSteps !== undefined && (typeof raw.maxSteps !== 'number' || !Number.isInteger(raw.maxSteps) || raw.maxSteps < 1)) {
    throw new Error(`${label}: agentDef "${name}" maxSteps must be a positive integer.`);
  }
  if (
    raw.temperature !== undefined &&
    (typeof raw.temperature !== 'number' || !Number.isFinite(raw.temperature) || raw.temperature < 0 || raw.temperature > 2)
  ) {
    throw new Error(`${label}: agentDef "${name}" temperature must be a number in [0, 2].`);
  }
  if (raw.activate !== undefined && typeof raw.activate !== 'boolean') {
    throw new Error(`${label}: agentDef "${name}" activate must be a boolean.`);
  }
  return {
    name,
    instructions: raw.instructions.trim(),
    ...(model !== undefined ? { model } : {}),
    ...(toolAllowlist !== undefined ? { toolAllowlist } : {}),
    ...(raw.maxSteps !== undefined ? { maxSteps: raw.maxSteps as number } : {}),
    ...(raw.temperature !== undefined ? { temperature: raw.temperature as number } : {}),
    ...(raw.activate !== undefined ? { activate: raw.activate as boolean } : {}),
  };
}

function validateDefectSeed(raw: Record<string, unknown>, label: string): DomainDefectDefinitionSeed {
  if (typeof raw.id !== 'string' || raw.id.trim().length === 0) {
    throw new Error(`${label}: defect definition requires a non-empty string "id".`);
  }
  if (typeof raw.title !== 'string' || raw.title.trim().length === 0) {
    throw new Error(`${label}: defect definition "${raw.id}" requires a non-empty string "title".`);
  }
  if (typeof raw.severity !== 'string' || !VALID_DEFECT_SEVERITIES.has(raw.severity)) {
    throw new Error(`${label}: defect definition "${raw.id}" severity must be low, medium, high, or critical.`);
  }
  if (raw.remediationTarget !== undefined && (typeof raw.remediationTarget !== 'string' || raw.remediationTarget.trim().length === 0)) {
    throw new Error(`${label}: defect definition "${raw.id}" remediationTarget must be a non-empty string.`);
  }
  if (raw.description !== undefined && typeof raw.description !== 'string') {
    throw new Error(`${label}: defect definition "${raw.id}" description must be a string.`);
  }
  return {
    id: raw.id.trim(),
    title: raw.title.trim(),
    severity: raw.severity as DomainDefectDefinitionSeed['severity'],
    ...(typeof raw.remediationTarget === 'string' ? { remediationTarget: raw.remediationTarget.trim() } : {}),
    ...(typeof raw.description === 'string' ? { description: raw.description } : {}),
  };
}

function validatePolicySeed(raw: Record<string, unknown>, label: string): DomainPolicyRuleSeed {
  if (typeof raw.resourceType !== 'string' || raw.resourceType.trim().length === 0) {
    throw new Error(`${label}: policy rule requires non-empty string "resourceType".`);
  }
  if (typeof raw.relation !== 'string' || raw.relation.trim().length === 0) {
    throw new Error(`${label}: policy rule requires non-empty string "relation".`);
  }
  if (typeof raw.actorId !== 'string' || raw.actorId.trim().length === 0) {
    throw new Error(`${label}: policy rule requires non-empty string "actorId".`);
  }
  if (typeof raw.effect !== 'string' || !VALID_POLICY_EFFECTS.has(raw.effect)) {
    throw new Error(`${label}: policy rule effect must be "allow" or "deny".`);
  }
  if (raw.id !== undefined && (typeof raw.id !== 'string' || raw.id.trim().length === 0)) {
    throw new Error(`${label}: policy rule id must be a non-empty string when provided.`);
  }
  if (raw.resource !== undefined && (typeof raw.resource !== 'string' || raw.resource.trim().length === 0)) {
    throw new Error(`${label}: policy rule resource must be a non-empty string when provided.`);
  }
  return {
    ...(typeof raw.id === 'string' ? { id: raw.id.trim() } : {}),
    resourceType: raw.resourceType.trim(),
    ...(typeof raw.resource === 'string' ? { resource: raw.resource.trim() } : {}),
    relation: raw.relation.trim(),
    actorId: raw.actorId.trim(),
    effect: raw.effect as 'allow' | 'deny',
  };
}

/**
 * Resolves a single `DomainConfigManifest` (from a pack or workspace) relative to `baseDir`,
 * loading and validating all referenced YAML, JSON, and Markdown files into pure JSON data.
 */
export function resolveDomainConfig(
  domain: DomainConfigManifest | undefined,
  baseDir: string,
  sourceLabel: string
): ResolvedDomainBundle {
  if (!domain) {
    return {
      ruleTables: [],
      skillPackages: [],
      skillMarkdownPackages: [],
      triggers: [],
      seeds: { agentDefs: [], defectDefinitions: [], policyRules: [] },
      files: [],
    };
  }

  const files: string[] = [];
  let ontologyStrict: boolean | undefined;
  let hasOntology = false;
  const ontologyTerms: Record<string, unknown>[] = [];
  const ruleTables: Record<string, unknown>[] = [];
  const skillPackages: Record<string, unknown>[] = [];
  const skillMarkdownPackages: string[] = [];
  const triggers: Record<string, unknown>[] = [];
  const agentDefs: DomainAgentDefSeed[] = [];
  const defectDefinitions: DomainDefectDefinitionSeed[] = [];
  const policyRules: DomainPolicyRuleSeed[] = [];

  const absorbOntology = (raw: unknown, label: string): void => {
    hasOntology = true;
    if (Array.isArray(raw)) {
      if (!raw.every(isPlainObject)) throw new Error(`${label}: ontology terms must be objects.`);
      ontologyTerms.push(...raw);
      return;
    }
    if (!isPlainObject(raw)) {
      throw new Error(`${label}: ontology must be an object with "terms" or an array of terms.`);
    }
    if (raw.strictEntityTypes !== undefined) {
      if (typeof raw.strictEntityTypes !== 'boolean') {
        throw new Error(`${label}.strictEntityTypes: expected boolean.`);
      }
      ontologyStrict = ontologyStrict === true || raw.strictEntityTypes;
    }
    if (raw.terms !== undefined) {
      if (!Array.isArray(raw.terms) || !raw.terms.every(isPlainObject)) {
        throw new Error(`${label}.terms: expected an array of term objects.`);
      }
      ontologyTerms.push(...raw.terms);
    }
  };

  for (const rel of domain.ontologyFiles ?? []) {
    const full = resolveSafeDomainAssetPath(baseDir, rel, `${sourceLabel}.domain.ontologyFiles`);
    files.push(full);
    absorbOntology(readConfigFile(full), `${sourceLabel}:${rel}`);
  }
  if (domain.ontology !== undefined) {
    absorbOntology(domain.ontology, `${sourceLabel}.domain.ontology`);
  }

  for (const rel of domain.ruleFiles ?? []) {
    const full = resolveSafeDomainAssetPath(baseDir, rel, `${sourceLabel}.domain.ruleFiles`);
    files.push(full);
    ruleTables.push(...asObjectList(readConfigFile(full), 'tables', `${sourceLabel}:${rel}`));
  }
  for (const table of domain.rules ?? []) {
    if (!isPlainObject(table)) throw new Error(`${sourceLabel}.domain.rules: expected objects.`);
    ruleTables.push(table);
  }

  for (const rel of domain.skillFiles ?? []) {
    const full = resolveSafeDomainAssetPath(baseDir, rel, `${sourceLabel}.domain.skillFiles`);
    files.push(full);
    if (extname(full).toLowerCase() === '.md') {
      skillMarkdownPackages.push(readFileSync(full, 'utf8'));
    } else {
      skillPackages.push(...asObjectList(readConfigFile(full), 'packages', `${sourceLabel}:${rel}`));
    }
  }
  for (const skill of domain.skills ?? []) {
    if (!isPlainObject(skill)) throw new Error(`${sourceLabel}.domain.skills: expected objects.`);
    skillPackages.push(skill);
  }

  for (const rel of domain.triggerFiles ?? []) {
    const full = resolveSafeDomainAssetPath(baseDir, rel, `${sourceLabel}.domain.triggerFiles`);
    files.push(full);
    triggers.push(...asObjectList(readConfigFile(full), 'triggers', `${sourceLabel}:${rel}`));
  }
  for (const trig of domain.triggers ?? []) {
    if (!isPlainObject(trig)) throw new Error(`${sourceLabel}.domain.triggers: expected objects.`);
    triggers.push(trig);
  }

  const seeds = domain.seeds;
  if (seeds) {
    for (const rel of seeds.agentDefFiles ?? []) {
      const full = resolveSafeDomainAssetPath(baseDir, rel, `${sourceLabel}.domain.seeds.agentDefFiles`);
      files.push(full);
      if (extname(full).toLowerCase() === '.md') {
        const doc = parseMarkdownFrontmatter(readFileSync(full, 'utf8'), `${sourceLabel}:${rel}`);
        agentDefs.push(
          validateAgentDefSeed({ ...doc.frontmatter, instructions: doc.body }, `${sourceLabel}:${rel}`)
        );
      } else {
        for (const item of asObjectList(readConfigFile(full), 'agentDefs', `${sourceLabel}:${rel}`)) {
          agentDefs.push(validateAgentDefSeed(item, `${sourceLabel}:${rel}`));
        }
      }
    }
    for (const item of seeds.agentDefs ?? []) {
      if (!isPlainObject(item)) throw new Error(`${sourceLabel}.domain.seeds.agentDefs: expected objects.`);
      agentDefs.push(validateAgentDefSeed(item, `${sourceLabel}.domain.seeds.agentDefs`));
    }

    for (const rel of seeds.defectDefinitionFiles ?? []) {
      const full = resolveSafeDomainAssetPath(baseDir, rel, `${sourceLabel}.domain.seeds.defectDefinitionFiles`);
      files.push(full);
      for (const item of asObjectList(readConfigFile(full), 'defectDefinitions', `${sourceLabel}:${rel}`)) {
        defectDefinitions.push(validateDefectSeed(item, `${sourceLabel}:${rel}`));
      }
    }
    for (const item of seeds.defectDefinitions ?? []) {
      if (!isPlainObject(item)) throw new Error(`${sourceLabel}.domain.seeds.defectDefinitions: expected objects.`);
      defectDefinitions.push(validateDefectSeed(item, `${sourceLabel}.domain.seeds.defectDefinitions`));
    }

    for (const rel of seeds.policyRuleFiles ?? []) {
      const full = resolveSafeDomainAssetPath(baseDir, rel, `${sourceLabel}.domain.seeds.policyRuleFiles`);
      files.push(full);
      for (const item of asObjectList(readConfigFile(full), 'policyRules', `${sourceLabel}:${rel}`)) {
        policyRules.push(validatePolicySeed(item, `${sourceLabel}:${rel}`));
      }
    }
    for (const item of seeds.policyRules ?? []) {
      if (!isPlainObject(item)) throw new Error(`${sourceLabel}.domain.seeds.policyRules: expected objects.`);
      policyRules.push(validatePolicySeed(item, `${sourceLabel}.domain.seeds.policyRules`));
    }
  }

  return {
    ...(hasOntology
      ? {
          ontology: {
            ...(ontologyStrict !== undefined ? { strictEntityTypes: ontologyStrict } : {}),
            terms: ontologyTerms,
          },
        }
      : {}),
    ruleTables,
    skillPackages,
    skillMarkdownPackages,
    triggers,
    seeds: { agentDefs, defectDefinitions, policyRules },
    files,
  };
}

export interface ResolveWorkspaceDomainOptions {
  readonly workspaceDir: string;
  readonly workspace: WorkspaceConfig;
  readonly packs?: readonly { readonly manifest: PackManifest; readonly packDir: string }[];
  /** Loaded kit ids in the workspace; when provided, rejects domain sections whose target kit is not loaded. */
  readonly loadedKitIds?: ReadonlySet<string>;
}

/**
 * Resolves all declarative `domain` sections across workspace packs and `workspace.domain`,
 * detects duplicate ids across sources, verifies target kits are loaded (no dead domain config),
 * and merges the resulting config entries deterministically into `workspace.kitConfigs`.
 */
export function resolveWorkspaceDomain(options: ResolveWorkspaceDomainOptions): ResolvedWorkspaceDomain {
  const bundles: { readonly label: string; readonly bundle: ResolvedDomainBundle }[] = [];
  for (const pack of options.packs ?? []) {
    if (pack.manifest.domain) {
      bundles.push({
        label: `pack "${pack.manifest.id}"`,
        bundle: resolveDomainConfig(pack.manifest.domain, pack.packDir, `pack:${pack.manifest.id}`),
      });
    }
  }
  if (options.workspace.domain) {
    bundles.push({
      label: 'workspace.domain',
      bundle: resolveDomainConfig(options.workspace.domain, options.workspaceDir, 'workspace'),
    });
  }

  const mergedConfigs: Record<string, Record<string, unknown>> = {};
  for (const [kitId, cfg] of Object.entries(options.workspace.kitConfigs ?? {})) {
    mergedConfigs[kitId] = structuredClone(cfg);
  }

  if (bundles.length === 0) {
    return {
      kitConfigs: mergedConfigs,
      seeds: { agentDefs: [], defectDefinitions: [], policyRules: [] },
      files: [],
    };
  }

  const allFiles: string[] = [];
  let hasOntology = false;
  let strictEntityTypes: boolean | undefined;
  const ontologyTerms: Record<string, unknown>[] = [];
  const seenCanonicals = new Set<string>();

  const ruleTables: Record<string, unknown>[] = [];
  const seenRuleTableIds = new Set<string>();

  const skillPackages: Record<string, unknown>[] = [];
  const seenSkillIds = new Set<string>();
  const skillMarkdownPackages: string[] = [];

  const triggers: Record<string, unknown>[] = [];
  const seenTriggerIds = new Set<string>();

  const agentDefs: DomainAgentDefSeed[] = [];
  const seenAgentDefNames = new Set<string>();
  const defectDefinitions: DomainDefectDefinitionSeed[] = [];
  const seenDefectIds = new Set<string>();
  const policyRules: DomainPolicyRuleSeed[] = [];
  const seenPolicyIds = new Set<string>();

  for (const { label, bundle } of bundles) {
    allFiles.push(...bundle.files);

    if (bundle.ontology) {
      hasOntology = true;
      if (bundle.ontology.strictEntityTypes !== undefined) {
        strictEntityTypes = strictEntityTypes === true || bundle.ontology.strictEntityTypes;
      }
      for (const term of bundle.ontology.terms) {
        const canonical = typeof term.canonical === 'string' ? term.canonical.trim().toLowerCase() : '';
        if (canonical.length > 0) {
          if (seenCanonicals.has(canonical)) {
            throw new Error(`Duplicate ontology term "${String(term.canonical)}" declared in ${label}.`);
          }
          seenCanonicals.add(canonical);
        }
        ontologyTerms.push(structuredClone(term));
      }
    }

    for (const table of bundle.ruleTables) {
      const id = typeof table.id === 'string' ? table.id.trim() : '';
      if (id.length > 0) {
        if (seenRuleTableIds.has(id)) {
          throw new Error(`Duplicate declarative rule table id "${id}" declared in ${label}.`);
        }
        seenRuleTableIds.add(id);
      }
      ruleTables.push(structuredClone(table));
    }

    for (const pkg of bundle.skillPackages) {
      const id = typeof pkg.id === 'string' ? pkg.id.trim() : '';
      if (id.length > 0) {
        if (seenSkillIds.has(id)) {
          throw new Error(`Duplicate skill package id "${id}" declared in ${label}.`);
        }
        seenSkillIds.add(id);
      }
      skillPackages.push(structuredClone(pkg));
    }
    skillMarkdownPackages.push(...bundle.skillMarkdownPackages);

    for (const trig of bundle.triggers) {
      const id = typeof trig.id === 'string' ? trig.id.trim() : '';
      if (id.length > 0) {
        if (seenTriggerIds.has(id)) {
          throw new Error(`Duplicate intake trigger id "${id}" declared in ${label}.`);
        }
        seenTriggerIds.add(id);
      }
      triggers.push(structuredClone(trig));
    }

    for (const def of bundle.seeds.agentDefs) {
      if (seenAgentDefNames.has(def.name)) {
        throw new Error(`Duplicate seeded agentDef name "${def.name}" declared in ${label}.`);
      }
      seenAgentDefNames.add(def.name);
      agentDefs.push(def);
    }

    for (const def of bundle.seeds.defectDefinitions) {
      if (seenDefectIds.has(def.id)) {
        throw new Error(`Duplicate seeded defectDefinition id "${def.id}" declared in ${label}.`);
      }
      seenDefectIds.add(def.id);
      defectDefinitions.push(def);
    }

    for (const rule of bundle.seeds.policyRules) {
      if (rule.id !== undefined) {
        if (seenPolicyIds.has(rule.id)) {
          throw new Error(`Duplicate seeded policyRule id "${rule.id}" declared in ${label}.`);
        }
        seenPolicyIds.add(rule.id);
      }
      policyRules.push(rule);
    }
  }

  const requireKit = (kitId: string, section: string): void => {
    if (options.loadedKitIds && !options.loadedKitIds.has(kitId)) {
      throw new Error(
        `Declarative domain.${section} is configured, but this workspace does not load kit "${kitId}".`
      );
    }
  };

  if (hasOntology) {
    requireKit('ontology', 'ontology');
    const prev = mergedConfigs.ontology ?? {};
    const prevTerms = Array.isArray(prev.terms) ? (prev.terms as unknown[]) : [];
    mergedConfigs.ontology = {
      ...prev,
      ...(prev.strictEntityTypes === undefined && strictEntityTypes !== undefined
        ? { strictEntityTypes }
        : {}),
      terms: [...ontologyTerms, ...prevTerms],
    };
  }

  if (ruleTables.length > 0) {
    requireKit('rules', 'rules');
    const prev = mergedConfigs.rules ?? {};
    const prevTables = Array.isArray(prev.tables) ? (prev.tables as unknown[]) : [];
    mergedConfigs.rules = {
      ...prev,
      tables: [...ruleTables, ...prevTables],
    };
  }

  if (skillPackages.length > 0 || skillMarkdownPackages.length > 0) {
    requireKit('skills', 'skills');
    const prev = mergedConfigs.skills ?? {};
    const prevPackages = Array.isArray(prev.packages) ? (prev.packages as unknown[]) : [];
    const prevMarkdown = Array.isArray(prev.markdownPackages) ? (prev.markdownPackages as unknown[]) : [];
    mergedConfigs.skills = {
      ...prev,
      ...(skillPackages.length > 0 || prevPackages.length > 0
        ? { packages: [...skillPackages, ...prevPackages] }
        : {}),
      ...(skillMarkdownPackages.length > 0 || prevMarkdown.length > 0
        ? { markdownPackages: [...skillMarkdownPackages, ...prevMarkdown] }
        : {}),
    };
  }

  if (triggers.length > 0) {
    requireKit('intake', 'triggers');
    const prev = mergedConfigs.intake ?? {};
    const prevTriggers = Array.isArray(prev.triggers) ? (prev.triggers as unknown[]) : [];
    mergedConfigs.intake = {
      ...prev,
      triggers: [...triggers, ...prevTriggers],
    };
  }

  return {
    kitConfigs: mergedConfigs,
    seeds: { agentDefs, defectDefinitions, policyRules },
    files: [...new Set(allFiles)],
  };
}
