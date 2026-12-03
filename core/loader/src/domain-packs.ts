import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { extname, isAbsolute, resolve, sep } from 'node:path';
import type { DomainConfigManifest, PackManifest, WorkspaceConfig } from '@neusym/sdk';
import { FORBIDDEN_CONFIG_KEYS, parseMarkdownFrontmatter, parseYaml } from './yaml.js';
import {
  emptyResolvedDomainSeeds,
  validateActorScopeSeed,
  validateAgentDefSeed,
  validateBudgetScopeSeed,
  validateDefectSeed,
  validateGrantSeed,
  validatePolicySeed,
  validateReversibilityPolicySeed,
  validateStandingSealSeed,
  validateTrialSuiteSeed,
  validateVersionedConstraintSetSeed,
  validateVersionedModelRouteSeed,
  validateVersionedRuleTableSeed,
  validateVersionedSkillSeed,
  type DomainActorScopeSeed,
  type DomainAgentDefSeed,
  type DomainBudgetScopeSeed,
  type DomainDefectDefinitionSeed,
  type DomainGrantSeed,
  type DomainPolicyRuleSeed,
  type DomainReversibilityPolicySeed,
  type DomainStandingSealSeed,
  type DomainTrialSuiteSeed,
  type DomainVersionedConstraintSetSeed,
  type DomainVersionedModelRouteSeed,
  type DomainVersionedRuleTableSeed,
  type DomainVersionedSkillSeed,
  type ResolvedDomainSeeds,
} from './domain-seeds.js';

export type {
  DomainActorScopeSeed,
  DomainAgentDefSeed,
  DomainBudgetScopeSeed,
  DomainDefectDefinitionSeed,
  DomainGrantSeed,
  DomainPolicyRuleSeed,
  DomainReversibilityPolicySeed,
  DomainStandingSealSeed,
  DomainTrialCaseSeed,
  DomainTrialSuiteSeed,
  DomainVersionedConstraintSetSeed,
  DomainVersionedModelRouteSeed,
  DomainVersionedRuleTableSeed,
  DomainVersionedSkillSeed,
  ResolvedDomainSeeds,
} from './domain-seeds.js';

export interface ResolvedDomainBundle {
  readonly ontology?: {
    readonly strictEntityTypes?: boolean;
    readonly terms: readonly Record<string, unknown>[];
  };
  readonly ruleTables: readonly Record<string, unknown>[];
  readonly skillPackages: readonly Record<string, unknown>[];
  readonly skillMarkdownPackages: readonly string[];
  readonly triggers: readonly Record<string, unknown>[];
  readonly eventRoutes: readonly Record<string, unknown>[];
  readonly seeds: ResolvedDomainSeeds;
  readonly files: readonly string[];
}

export interface ResolvedWorkspaceDomain {
  readonly kitConfigs: Readonly<Record<string, Record<string, unknown>>>;
  readonly seeds: ResolvedDomainSeeds;
  readonly files: readonly string[];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Reads a JSON (`.json`) or YAML (`.yaml` / `.yml`) config file into a plain object/value. Either way a
 * key named `__proto__`, `constructor` or `prototype` is refused: `JSON.parse` keeps `__proto__` as an
 * own key, but a later merge that assigns it (`Object.assign`, `target[key] = value`) would set the
 * target's prototype instead.
 */
export function readConfigFile<T = unknown>(filePath: string): T {
  const raw = readFileSync(filePath, 'utf8');
  const ext = extname(filePath).toLowerCase();
  if (ext === '.yaml' || ext === '.yml') {
    return parseYaml(raw, filePath) as T;
  }
  return JSON.parse(raw, (key, value: unknown) => {
    if (FORBIDDEN_CONFIG_KEYS.has(key)) {
      throw new Error(`${filePath}: forbidden key "${key}".`);
    }
    return value;
  }) as T;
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
  wrapperKey: string | readonly string[],
  label: string
): readonly Record<string, unknown>[] {
  if (Array.isArray(raw)) {
    if (!raw.every(isPlainObject)) {
      throw new Error(`${label}: expected an array of objects.`);
    }
    return raw;
  }
  if (isPlainObject(raw)) {
    const keys = typeof wrapperKey === 'string' ? [wrapperKey] : wrapperKey;
    for (const k of keys) {
      if (Array.isArray(raw[k])) {
        const inner = raw[k] as unknown[];
        if (!inner.every(isPlainObject)) {
          throw new Error(`${label}.${k}: expected an array of objects.`);
        }
        return inner;
      }
    }
    return [raw];
  }
  throw new Error(`${label}: expected an object or array of objects.`);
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
      eventRoutes: [],
      seeds: emptyResolvedDomainSeeds(),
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
  const eventRoutes: Record<string, unknown>[] = [];
  const agentDefs: DomainAgentDefSeed[] = [];
  const defectDefinitions: DomainDefectDefinitionSeed[] = [];
  const policyRules: DomainPolicyRuleSeed[] = [];
  const versionedSkills: DomainVersionedSkillSeed[] = [];
  const versionedRuleTables: DomainVersionedRuleTableSeed[] = [];
  const versionedModelRoutes: DomainVersionedModelRouteSeed[] = [];
  const versionedConstraintSets: DomainVersionedConstraintSetSeed[] = [];
  const reversibilityPolicies: DomainReversibilityPolicySeed[] = [];
  const budgetScopes: DomainBudgetScopeSeed[] = [];
  const standingSeals: DomainStandingSealSeed[] = [];
  const grants: DomainGrantSeed[] = [];
  const actorScopes: DomainActorScopeSeed[] = [];
  const trialSuites: DomainTrialSuiteSeed[] = [];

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

  for (const rel of domain.eventRouteFiles ?? []) {
    const full = resolveSafeDomainAssetPath(baseDir, rel, `${sourceLabel}.domain.eventRouteFiles`);
    files.push(full);
    eventRoutes.push(...asObjectList(readConfigFile(full), 'routes', `${sourceLabel}:${rel}`));
  }
  for (const route of domain.eventRoutes ?? []) {
    if (!isPlainObject(route)) throw new Error(`${sourceLabel}.domain.eventRoutes: expected objects.`);
    eventRoutes.push(route);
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

    for (const rel of seeds.versionedSkillFiles ?? []) {
      const full = resolveSafeDomainAssetPath(baseDir, rel, `${sourceLabel}.domain.seeds.versionedSkillFiles`);
      files.push(full);
      if (extname(full).toLowerCase() === '.md') {
        const doc = parseMarkdownFrontmatter(readFileSync(full, 'utf8'), `${sourceLabel}:${rel}`);
        versionedSkills.push(
          validateVersionedSkillSeed({ ...doc.frontmatter, instructions: doc.body }, `${sourceLabel}:${rel}`)
        );
      } else {
        for (const item of asObjectList(
          readConfigFile(full),
          ['versionedSkills', 'skills', 'packages'],
          `${sourceLabel}:${rel}`
        )) {
          versionedSkills.push(validateVersionedSkillSeed(item, `${sourceLabel}:${rel}`));
        }
      }
    }
    for (const item of seeds.versionedSkills ?? []) {
      if (!isPlainObject(item)) throw new Error(`${sourceLabel}.domain.seeds.versionedSkills: expected objects.`);
      versionedSkills.push(validateVersionedSkillSeed(item, `${sourceLabel}.domain.seeds.versionedSkills`));
    }

    for (const rel of seeds.versionedRuleTableFiles ?? []) {
      const full = resolveSafeDomainAssetPath(baseDir, rel, `${sourceLabel}.domain.seeds.versionedRuleTableFiles`);
      files.push(full);
      for (const item of asObjectList(
        readConfigFile(full),
        ['versionedRuleTables', 'ruleTables', 'tables'],
        `${sourceLabel}:${rel}`
      )) {
        versionedRuleTables.push(validateVersionedRuleTableSeed(item, `${sourceLabel}:${rel}`));
      }
    }
    for (const item of seeds.versionedRuleTables ?? []) {
      if (!isPlainObject(item)) throw new Error(`${sourceLabel}.domain.seeds.versionedRuleTables: expected objects.`);
      versionedRuleTables.push(validateVersionedRuleTableSeed(item, `${sourceLabel}.domain.seeds.versionedRuleTables`));
    }

    for (const rel of seeds.versionedModelRouteFiles ?? []) {
      const full = resolveSafeDomainAssetPath(baseDir, rel, `${sourceLabel}.domain.seeds.versionedModelRouteFiles`);
      files.push(full);
      for (const item of asObjectList(
        readConfigFile(full),
        ['versionedModelRoutes', 'modelRoutes', 'routes'],
        `${sourceLabel}:${rel}`
      )) {
        versionedModelRoutes.push(validateVersionedModelRouteSeed(item, `${sourceLabel}:${rel}`));
      }
    }
    for (const item of seeds.versionedModelRoutes ?? []) {
      if (!isPlainObject(item)) throw new Error(`${sourceLabel}.domain.seeds.versionedModelRoutes: expected objects.`);
      versionedModelRoutes.push(
        validateVersionedModelRouteSeed(item, `${sourceLabel}.domain.seeds.versionedModelRoutes`)
      );
    }

    for (const rel of seeds.versionedConstraintSetFiles ?? []) {
      const full = resolveSafeDomainAssetPath(baseDir, rel, `${sourceLabel}.domain.seeds.versionedConstraintSetFiles`);
      files.push(full);
      for (const item of asObjectList(
        readConfigFile(full),
        ['versionedConstraintSets', 'constraintSets', 'constraints'],
        `${sourceLabel}:${rel}`
      )) {
        versionedConstraintSets.push(validateVersionedConstraintSetSeed(item, `${sourceLabel}:${rel}`));
      }
    }
    for (const item of seeds.versionedConstraintSets ?? []) {
      if (!isPlainObject(item)) throw new Error(`${sourceLabel}.domain.seeds.versionedConstraintSets: expected objects.`);
      versionedConstraintSets.push(
        validateVersionedConstraintSetSeed(item, `${sourceLabel}.domain.seeds.versionedConstraintSets`)
      );
    }

    for (const rel of seeds.reversibilityPolicyFiles ?? []) {
      const full = resolveSafeDomainAssetPath(baseDir, rel, `${sourceLabel}.domain.seeds.reversibilityPolicyFiles`);
      files.push(full);
      for (const item of asObjectList(
        readConfigFile(full),
        ['reversibilityPolicies', 'policies'],
        `${sourceLabel}:${rel}`
      )) {
        reversibilityPolicies.push(validateReversibilityPolicySeed(item, `${sourceLabel}:${rel}`));
      }
    }
    for (const item of seeds.reversibilityPolicies ?? []) {
      if (!isPlainObject(item)) throw new Error(`${sourceLabel}.domain.seeds.reversibilityPolicies: expected objects.`);
      reversibilityPolicies.push(
        validateReversibilityPolicySeed(item, `${sourceLabel}.domain.seeds.reversibilityPolicies`)
      );
    }

    for (const rel of seeds.budgetScopeFiles ?? []) {
      const full = resolveSafeDomainAssetPath(baseDir, rel, `${sourceLabel}.domain.seeds.budgetScopeFiles`);
      files.push(full);
      for (const item of asObjectList(readConfigFile(full), ['budgetScopes', 'scopes'], `${sourceLabel}:${rel}`)) {
        budgetScopes.push(validateBudgetScopeSeed(item, `${sourceLabel}:${rel}`));
      }
    }
    for (const item of seeds.budgetScopes ?? []) {
      if (!isPlainObject(item)) throw new Error(`${sourceLabel}.domain.seeds.budgetScopes: expected objects.`);
      budgetScopes.push(validateBudgetScopeSeed(item, `${sourceLabel}.domain.seeds.budgetScopes`));
    }

    for (const rel of seeds.standingSealFiles ?? []) {
      const full = resolveSafeDomainAssetPath(baseDir, rel, `${sourceLabel}.domain.seeds.standingSealFiles`);
      files.push(full);
      for (const item of asObjectList(readConfigFile(full), ['standingSeals', 'seals'], `${sourceLabel}:${rel}`)) {
        standingSeals.push(validateStandingSealSeed(item, `${sourceLabel}:${rel}`));
      }
    }
    for (const item of seeds.standingSeals ?? []) {
      if (!isPlainObject(item)) throw new Error(`${sourceLabel}.domain.seeds.standingSeals: expected objects.`);
      standingSeals.push(validateStandingSealSeed(item, `${sourceLabel}.domain.seeds.standingSeals`));
    }

    for (const rel of seeds.grantFiles ?? []) {
      const full = resolveSafeDomainAssetPath(baseDir, rel, `${sourceLabel}.domain.seeds.grantFiles`);
      files.push(full);
      for (const item of asObjectList(readConfigFile(full), 'grants', `${sourceLabel}:${rel}`)) {
        grants.push(validateGrantSeed(item, `${sourceLabel}:${rel}`));
      }
    }
    for (const item of seeds.grants ?? []) {
      if (!isPlainObject(item)) throw new Error(`${sourceLabel}.domain.seeds.grants: expected objects.`);
      grants.push(validateGrantSeed(item, `${sourceLabel}.domain.seeds.grants`));
    }

    for (const rel of seeds.actorScopeFiles ?? []) {
      const full = resolveSafeDomainAssetPath(baseDir, rel, `${sourceLabel}.domain.seeds.actorScopeFiles`);
      files.push(full);
      for (const item of asObjectList(readConfigFile(full), ['actorScopes', 'scopes'], `${sourceLabel}:${rel}`)) {
        actorScopes.push(validateActorScopeSeed(item, `${sourceLabel}:${rel}`));
      }
    }
    for (const item of seeds.actorScopes ?? []) {
      if (!isPlainObject(item)) throw new Error(`${sourceLabel}.domain.seeds.actorScopes: expected objects.`);
      actorScopes.push(validateActorScopeSeed(item, `${sourceLabel}.domain.seeds.actorScopes`));
    }

    for (const rel of seeds.trialSuiteFiles ?? []) {
      const full = resolveSafeDomainAssetPath(baseDir, rel, `${sourceLabel}.domain.seeds.trialSuiteFiles`);
      files.push(full);
      for (const item of asObjectList(readConfigFile(full), ['trialSuites', 'suites'], `${sourceLabel}:${rel}`)) {
        trialSuites.push(validateTrialSuiteSeed(item, `${sourceLabel}:${rel}`));
      }
    }
    for (const item of seeds.trialSuites ?? []) {
      if (!isPlainObject(item)) throw new Error(`${sourceLabel}.domain.seeds.trialSuites: expected objects.`);
      trialSuites.push(validateTrialSuiteSeed(item, `${sourceLabel}.domain.seeds.trialSuites`));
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
    eventRoutes,
    seeds: {
      agentDefs,
      defectDefinitions,
      policyRules,
      versionedSkills,
      versionedRuleTables,
      versionedModelRoutes,
      versionedConstraintSets,
      reversibilityPolicies,
      budgetScopes,
      standingSeals,
      grants,
      actorScopes,
      trialSuites,
    },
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
      seeds: emptyResolvedDomainSeeds(),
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
  const eventRoutes: Record<string, unknown>[] = [];
  const seenEventRouteIds = new Set<string>();

  const agentDefs: DomainAgentDefSeed[] = [];
  const seenAgentDefNames = new Set<string>();
  const defectDefinitions: DomainDefectDefinitionSeed[] = [];
  const seenDefectIds = new Set<string>();
  const policyRules: DomainPolicyRuleSeed[] = [];
  const seenPolicyIds = new Set<string>();
  const versionedSkills: DomainVersionedSkillSeed[] = [];
  const seenVersionedSkillNames = new Set<string>();
  const versionedRuleTables: DomainVersionedRuleTableSeed[] = [];
  const seenVersionedRuleTableNames = new Set<string>();
  const versionedModelRoutes: DomainVersionedModelRouteSeed[] = [];
  const seenVersionedModelRouteNames = new Set<string>();
  const versionedConstraintSets: DomainVersionedConstraintSetSeed[] = [];
  const seenVersionedConstraintSetNames = new Set<string>();
  const reversibilityPolicies: DomainReversibilityPolicySeed[] = [];
  const seenReversibilityPolicyNames = new Set<string>();
  const budgetScopes: DomainBudgetScopeSeed[] = [];
  const seenBudgetScopeIds = new Set<string>();
  const standingSeals: DomainStandingSealSeed[] = [];
  const seenStandingSealIds = new Set<string>();
  const grants: DomainGrantSeed[] = [];
  const seenGrantIds = new Set<string>();
  const actorScopes: DomainActorScopeSeed[] = [];
  const seenActorScopeIds = new Set<string>();
  const trialSuites: DomainTrialSuiteSeed[] = [];
  const seenTrialSuiteNames = new Set<string>();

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

    for (const route of bundle.eventRoutes) {
      const id = typeof route.id === 'string' ? route.id.trim() : '';
      if (id.length > 0) {
        if (seenEventRouteIds.has(id)) {
          throw new Error(`Duplicate event-router route id "${id}" declared in ${label}.`);
        }
        seenEventRouteIds.add(id);
      }
      eventRoutes.push(structuredClone(route));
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

    for (const skill of bundle.seeds.versionedSkills) {
      if (seenVersionedSkillNames.has(skill.name)) {
        throw new Error(`Duplicate seeded versionedSkill name "${skill.name}" declared in ${label}.`);
      }
      seenVersionedSkillNames.add(skill.name);
      versionedSkills.push(skill);
    }

    for (const table of bundle.seeds.versionedRuleTables) {
      if (seenVersionedRuleTableNames.has(table.name)) {
        throw new Error(`Duplicate seeded versionedRuleTable name "${table.name}" declared in ${label}.`);
      }
      seenVersionedRuleTableNames.add(table.name);
      versionedRuleTables.push(table);
    }

    for (const route of bundle.seeds.versionedModelRoutes) {
      if (seenVersionedModelRouteNames.has(route.name)) {
        throw new Error(`Duplicate seeded versionedModelRoute name "${route.name}" declared in ${label}.`);
      }
      seenVersionedModelRouteNames.add(route.name);
      versionedModelRoutes.push(route);
    }

    for (const cs of bundle.seeds.versionedConstraintSets) {
      if (seenVersionedConstraintSetNames.has(cs.name)) {
        throw new Error(`Duplicate seeded versionedConstraintSet name "${cs.name}" declared in ${label}.`);
      }
      seenVersionedConstraintSetNames.add(cs.name);
      versionedConstraintSets.push(cs);
    }

    for (const rp of bundle.seeds.reversibilityPolicies) {
      if (seenReversibilityPolicyNames.has(rp.name)) {
        throw new Error(`Duplicate seeded reversibilityPolicy name "${rp.name}" declared in ${label}.`);
      }
      seenReversibilityPolicyNames.add(rp.name);
      reversibilityPolicies.push(rp);
    }

    for (const bs of bundle.seeds.budgetScopes) {
      if (seenBudgetScopeIds.has(bs.scopeId)) {
        throw new Error(`Duplicate seeded budgetScope scopeId "${bs.scopeId}" declared in ${label}.`);
      }
      seenBudgetScopeIds.add(bs.scopeId);
      budgetScopes.push(bs);
    }

    for (const seal of bundle.seeds.standingSeals) {
      if (seenStandingSealIds.has(seal.id)) {
        throw new Error(`Duplicate seeded standingSeal id "${seal.id}" declared in ${label}.`);
      }
      seenStandingSealIds.add(seal.id);
      standingSeals.push(seal);
    }

    for (const grant of bundle.seeds.grants) {
      if (seenGrantIds.has(grant.id)) {
        throw new Error(`Duplicate seeded grant id "${grant.id}" declared in ${label}.`);
      }
      seenGrantIds.add(grant.id);
      grants.push(grant);
    }

    for (const scope of bundle.seeds.actorScopes) {
      if (seenActorScopeIds.has(scope.id)) {
        throw new Error(`Duplicate seeded actorScope id "${scope.id}" declared in ${label}.`);
      }
      seenActorScopeIds.add(scope.id);
      actorScopes.push(scope);
    }

    // One source owns a suite: two packs adding cases to one suite would make its case order,
    // and so its case ids, depend on pack order.
    for (const ts of bundle.seeds.trialSuites) {
      if (seenTrialSuiteNames.has(ts.suite)) {
        throw new Error(`Duplicate seeded trialSuite "${ts.suite}" declared in ${label}.`);
      }
      seenTrialSuiteNames.add(ts.suite);
      trialSuites.push(ts);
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

  if (eventRoutes.length > 0) {
    requireKit('event-router', 'eventRoutes');
    const prev = mergedConfigs['event-router'] ?? {};
    const prevRoutes = Array.isArray(prev.routes) ? (prev.routes as unknown[]) : [];
    mergedConfigs['event-router'] = {
      ...prev,
      routes: [...eventRoutes, ...prevRoutes],
    };
  }

  return {
    kitConfigs: mergedConfigs,
    seeds: {
      agentDefs,
      defectDefinitions,
      policyRules,
      versionedSkills,
      versionedRuleTables,
      versionedModelRoutes,
      versionedConstraintSets,
      reversibilityPolicies,
      budgetScopes,
      standingSeals,
      grants,
      actorScopes,
      trialSuites,
    },
    files: [...new Set(allFiles)],
  };
}
