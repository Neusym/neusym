import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { extname, isAbsolute, resolve, sep } from 'node:path';
import type { DomainConfigManifest, PackManifest, WorkspaceConfig } from '@neusym/sdk';
import { FORBIDDEN_CONFIG_KEYS, parseMarkdownFrontmatter, parseYaml } from './yaml.js';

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
  readonly ownerLayer?:
    | 'harness_tool'
    | 'harness_memory'
    | 'loop_check'
    | 'graph_split'
    | 'policy_rule'
    | 'model_route'
    | 'prompt';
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

export interface DomainVersionedSkillSeed {
  readonly name: string;
  readonly workKind: string;
  readonly title: string;
  readonly instructions: string;
  readonly triggers?: readonly string[];
  readonly script?: {
    readonly command: string;
    readonly args?: readonly string[];
    readonly files?: Readonly<Record<string, string>>;
  };
  readonly activate?: boolean;
}

export interface DomainVersionedRuleTableSeed {
  readonly name: string;
  readonly domain: string;
  readonly rules: readonly Record<string, unknown>[];
  readonly activate?: boolean;
}

export interface DomainVersionedModelRouteSeed {
  readonly name: string;
  readonly candidates: readonly string[];
  readonly maxInputUsdPerMillion?: number;
  readonly maxOutputUsdPerMillion?: number;
  readonly requireTools?: boolean;
  readonly requireJsonSchema?: boolean;
  readonly activate?: boolean;
}

export interface DomainVersionedConstraintSetSeed {
  readonly name: string;
  readonly domain?: string;
  readonly entries: readonly Record<string, unknown>[];
  readonly activate?: boolean;
}

export interface DomainReversibilityPolicySeed {
  readonly name: string;
  readonly active?: boolean;
  readonly defaultTierByEffect?: Readonly<Record<string, 'one_click' | 'cleanup' | 'no_undo'>>;
  readonly rules: readonly Record<string, unknown>[];
  readonly labelTierMap?: Readonly<Record<string, 'one_click' | 'cleanup' | 'no_undo'>>;
  readonly unknownLabelTier?: 'one_click' | 'cleanup' | 'no_undo';
  readonly requireTrustedEvidenceTiers?: readonly ('one_click' | 'cleanup' | 'no_undo')[];
  readonly requiredTraceToolsForCleanup?: readonly string[];
}

export interface DomainBudgetScopeSeed {
  readonly scopeId: string;
  readonly maxSteps?: number;
  readonly maxActions?: number;
  readonly maxCostUsd?: number;
  readonly maxTokens?: number;
  readonly maxDurationMs?: number;
}

export interface DomainStandingSealSeed {
  readonly id: string;
  readonly workKind: string;
  readonly policyVersion?: string;
  readonly tools: readonly string[];
  readonly effects?: readonly ('read' | 'draft' | 'execute')[];
}

export interface DomainGrantSeed {
  readonly id: string;
  readonly policyVersion?: string;
  readonly actorId?: string;
  readonly goalId?: string;
  readonly goalRevision?: number;
  readonly paramsHash?: string;
  readonly opKey?: string;
  readonly taskId?: string;
  readonly tools: readonly string[];
  readonly effects?: readonly ('read' | 'draft' | 'execute' | 'commit')[];
  readonly maxUses?: number;
  readonly expiresAtMs?: number;
}

export interface DomainActorScopeSeed {
  readonly id: string;
  readonly actorId: string;
  readonly allowedProducers?: readonly string[];
}

/**
 * One created case of a seeded trial suite. `name` is the case's key inside its suite: a case is
 * created once per name and never rewritten. `input` and `check` are passed to `evals@1`
 * `createTrialCase` as declared, and that port validates their contents.
 */
export interface DomainTrialCaseSeed {
  readonly name: string;
  readonly input: Readonly<Record<string, unknown>>;
  readonly check: Readonly<Record<string, unknown>>;
}

export interface DomainTrialSuiteSeed {
  readonly suite: string;
  readonly description?: string;
  readonly heldOut?: boolean;
  readonly cases: readonly DomainTrialCaseSeed[];
}

export interface ResolvedDomainSeeds {
  readonly agentDefs: readonly DomainAgentDefSeed[];
  readonly defectDefinitions: readonly DomainDefectDefinitionSeed[];
  readonly policyRules: readonly DomainPolicyRuleSeed[];
  readonly versionedSkills: readonly DomainVersionedSkillSeed[];
  readonly versionedRuleTables: readonly DomainVersionedRuleTableSeed[];
  readonly versionedModelRoutes: readonly DomainVersionedModelRouteSeed[];
  readonly versionedConstraintSets: readonly DomainVersionedConstraintSetSeed[];
  readonly reversibilityPolicies: readonly DomainReversibilityPolicySeed[];
  readonly budgetScopes: readonly DomainBudgetScopeSeed[];
  readonly standingSeals: readonly DomainStandingSealSeed[];
  readonly grants: readonly DomainGrantSeed[];
  readonly actorScopes: readonly DomainActorScopeSeed[];
  readonly trialSuites: readonly DomainTrialSuiteSeed[];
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
  readonly eventRoutes: readonly Record<string, unknown>[];
  readonly seeds: ResolvedDomainSeeds;
  readonly files: readonly string[];
}

export interface ResolvedWorkspaceDomain {
  readonly kitConfigs: Readonly<Record<string, Record<string, unknown>>>;
  readonly seeds: ResolvedDomainSeeds;
  readonly files: readonly string[];
}

const VALID_DEFECT_SEVERITIES: ReadonlySet<string> = new Set(['low', 'medium', 'high', 'critical']);
const VALID_DEFECT_OWNER_LAYERS: ReadonlySet<string> = new Set([
  'harness_tool',
  'harness_memory',
  'loop_check',
  'graph_split',
  'policy_rule',
  'model_route',
  'prompt',
]);
const VALID_UNDO_TIERS: ReadonlySet<string> = new Set(['one_click', 'cleanup', 'no_undo']);
const VALID_POLICY_EFFECTS: ReadonlySet<string> = new Set(['allow', 'deny']);
const VALID_GRANT_EFFECTS: ReadonlySet<string> = new Set(['read', 'draft', 'execute', 'commit']);
const VALID_SEAL_EFFECTS: ReadonlySet<string> = new Set(['read', 'draft', 'execute']);

function emptyResolvedDomainSeeds(): ResolvedDomainSeeds {
  return {
    agentDefs: [],
    defectDefinitions: [],
    policyRules: [],
    versionedSkills: [],
    versionedRuleTables: [],
    versionedModelRoutes: [],
    versionedConstraintSets: [],
    reversibilityPolicies: [],
    budgetScopes: [],
    standingSeals: [],
    grants: [],
    actorScopes: [],
    trialSuites: [],
  };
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
  if (raw.ownerLayer !== undefined && (typeof raw.ownerLayer !== 'string' || !VALID_DEFECT_OWNER_LAYERS.has(raw.ownerLayer))) {
    throw new Error(
      `${label}: defect definition "${raw.id}" ownerLayer must be one of ${[...VALID_DEFECT_OWNER_LAYERS].join(', ')}.`
    );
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
    ...(typeof raw.ownerLayer === 'string'
      ? { ownerLayer: raw.ownerLayer as NonNullable<DomainDefectDefinitionSeed['ownerLayer']> }
      : {}),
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

function validateVersionedSkillSeed(raw: Record<string, unknown>, label: string): DomainVersionedSkillSeed {
  const nameRaw = typeof raw.name === 'string' && raw.name.trim().length > 0 ? raw.name : raw.id;
  if (typeof nameRaw !== 'string' || nameRaw.trim().length === 0) {
    throw new Error(`${label}: versionedSkill requires non-empty string "name".`);
  }
  const name = nameRaw.trim();
  if (typeof raw.workKind !== 'string' || raw.workKind.trim().length === 0) {
    throw new Error(`${label}: versionedSkill "${name}" requires non-empty string "workKind".`);
  }
  if (typeof raw.title !== 'string' || raw.title.trim().length === 0) {
    throw new Error(`${label}: versionedSkill "${name}" requires non-empty string "title".`);
  }
  if (typeof raw.instructions !== 'string' || raw.instructions.trim().length === 0) {
    throw new Error(`${label}: versionedSkill "${name}" requires non-empty string "instructions".`);
  }
  let triggers: string[] | undefined;
  if (raw.triggers !== undefined) {
    if (!Array.isArray(raw.triggers) || raw.triggers.some((t) => typeof t !== 'string' || t.trim().length === 0)) {
      throw new Error(`${label}: versionedSkill "${name}" triggers must be an array of non-empty strings.`);
    }
    triggers = raw.triggers.map((t) => (t as string).trim());
  }
  let script: DomainVersionedSkillSeed['script'];
  if (raw.script !== undefined) {
    if (!isPlainObject(raw.script) || typeof raw.script.command !== 'string' || raw.script.command.trim().length === 0) {
      throw new Error(`${label}: versionedSkill "${name}" script must be an object with non-empty "command".`);
    }
    let args: string[] | undefined;
    if (raw.script.args !== undefined) {
      if (!Array.isArray(raw.script.args) || raw.script.args.some((a) => typeof a !== 'string')) {
        throw new Error(`${label}: versionedSkill "${name}" script.args must be an array of strings.`);
      }
      args = [...(raw.script.args as string[])];
    }
    let files: Record<string, string> | undefined;
    if (raw.script.files !== undefined) {
      if (!isPlainObject(raw.script.files) || Object.values(raw.script.files).some((v) => typeof v !== 'string')) {
        throw new Error(`${label}: versionedSkill "${name}" script.files must map paths to strings.`);
      }
      files = { ...(raw.script.files as Record<string, string>) };
    }
    script = {
      command: raw.script.command.trim(),
      ...(args !== undefined ? { args } : {}),
      ...(files !== undefined ? { files } : {}),
    };
  }
  if (raw.activate !== undefined && typeof raw.activate !== 'boolean') {
    throw new Error(`${label}: versionedSkill "${name}" activate must be a boolean.`);
  }
  return {
    name,
    workKind: raw.workKind.trim(),
    title: raw.title.trim(),
    instructions: raw.instructions.trim(),
    ...(triggers !== undefined ? { triggers } : {}),
    ...(script !== undefined ? { script } : {}),
    ...(raw.activate !== undefined ? { activate: raw.activate as boolean } : {}),
  };
}

function validateVersionedRuleTableSeed(raw: Record<string, unknown>, label: string): DomainVersionedRuleTableSeed {
  const nameRaw = typeof raw.name === 'string' && raw.name.trim().length > 0 ? raw.name : raw.id;
  if (typeof nameRaw !== 'string' || nameRaw.trim().length === 0) {
    throw new Error(`${label}: versionedRuleTable requires non-empty string "name".`);
  }
  const name = nameRaw.trim();
  if (typeof raw.domain !== 'string' || raw.domain.trim().length === 0) {
    throw new Error(`${label}: versionedRuleTable "${name}" requires non-empty string "domain".`);
  }
  if (!Array.isArray(raw.rules) || !raw.rules.every(isPlainObject)) {
    throw new Error(`${label}: versionedRuleTable "${name}" requires an array of rule objects in "rules".`);
  }
  if (raw.activate !== undefined && typeof raw.activate !== 'boolean') {
    throw new Error(`${label}: versionedRuleTable "${name}" activate must be a boolean.`);
  }
  return {
    name,
    domain: raw.domain.trim(),
    rules: structuredClone(raw.rules),
    ...(raw.activate !== undefined ? { activate: raw.activate as boolean } : {}),
  };
}

function validateVersionedModelRouteSeed(raw: Record<string, unknown>, label: string): DomainVersionedModelRouteSeed {
  const nameRaw = typeof raw.name === 'string' && raw.name.trim().length > 0 ? raw.name : raw.id;
  if (typeof nameRaw !== 'string' || nameRaw.trim().length === 0) {
    throw new Error(`${label}: versionedModelRoute requires non-empty string "name".`);
  }
  const name = nameRaw.trim();
  if (!Array.isArray(raw.candidates) || raw.candidates.length === 0 || raw.candidates.some((c) => typeof c !== 'string' || c.trim().length === 0)) {
    throw new Error(`${label}: versionedModelRoute "${name}" requires non-empty string[] "candidates".`);
  }
  for (const key of ['maxInputUsdPerMillion', 'maxOutputUsdPerMillion'] as const) {
    if (raw[key] !== undefined && (typeof raw[key] !== 'number' || !Number.isFinite(raw[key]) || (raw[key] as number) <= 0)) {
      throw new Error(`${label}: versionedModelRoute "${name}" ${key} must be a positive finite number.`);
    }
  }
  for (const key of ['requireTools', 'requireJsonSchema', 'activate'] as const) {
    if (raw[key] !== undefined && typeof raw[key] !== 'boolean') {
      throw new Error(`${label}: versionedModelRoute "${name}" ${key} must be a boolean.`);
    }
  }
  return {
    name,
    candidates: (raw.candidates as string[]).map((c) => c.trim()),
    ...(raw.maxInputUsdPerMillion !== undefined ? { maxInputUsdPerMillion: raw.maxInputUsdPerMillion as number } : {}),
    ...(raw.maxOutputUsdPerMillion !== undefined ? { maxOutputUsdPerMillion: raw.maxOutputUsdPerMillion as number } : {}),
    ...(raw.requireTools !== undefined ? { requireTools: raw.requireTools as boolean } : {}),
    ...(raw.requireJsonSchema !== undefined ? { requireJsonSchema: raw.requireJsonSchema as boolean } : {}),
    ...(raw.activate !== undefined ? { activate: raw.activate as boolean } : {}),
  };
}

function validateBudgetScopeSeed(raw: Record<string, unknown>, label: string): DomainBudgetScopeSeed {
  if (typeof raw.scopeId !== 'string' || raw.scopeId.trim().length === 0) {
    throw new Error(`${label}: budgetScope requires non-empty string "scopeId".`);
  }
  const scopeId = raw.scopeId.trim();
  const source = isPlainObject(raw.limits) ? raw.limits : raw;
  for (const key of ['maxSteps', 'maxActions', 'maxTokens'] as const) {
    if (source[key] !== undefined && (typeof source[key] !== 'number' || !Number.isInteger(source[key]) || (source[key] as number) < 0)) {
      throw new Error(`${label}: budgetScope "${scopeId}" ${key} must be a non-negative integer.`);
    }
  }
  if (source.maxCostUsd !== undefined && (typeof source.maxCostUsd !== 'number' || !Number.isFinite(source.maxCostUsd) || source.maxCostUsd < 0)) {
    throw new Error(`${label}: budgetScope "${scopeId}" maxCostUsd must be a non-negative finite number.`);
  }
  if (
    source.maxDurationMs !== undefined &&
    (typeof source.maxDurationMs !== 'number' || !Number.isInteger(source.maxDurationMs) || source.maxDurationMs < 1)
  ) {
    throw new Error(`${label}: budgetScope "${scopeId}" maxDurationMs must be a positive integer.`);
  }
  return {
    scopeId,
    ...(source.maxSteps !== undefined ? { maxSteps: source.maxSteps as number } : {}),
    ...(source.maxActions !== undefined ? { maxActions: source.maxActions as number } : {}),
    ...(source.maxCostUsd !== undefined ? { maxCostUsd: source.maxCostUsd as number } : {}),
    ...(source.maxTokens !== undefined ? { maxTokens: source.maxTokens as number } : {}),
    ...(source.maxDurationMs !== undefined ? { maxDurationMs: source.maxDurationMs as number } : {}),
  };
}

function validateStandingSealSeed(raw: Record<string, unknown>, label: string): DomainStandingSealSeed {
  if (typeof raw.id !== 'string' || raw.id.trim().length === 0) {
    throw new Error(`${label}: standingSeal requires an explicit non-empty string "id" for idempotency.`);
  }
  const id = raw.id.trim();
  if (typeof raw.workKind !== 'string' || raw.workKind.trim().length === 0) {
    throw new Error(`${label}: standingSeal "${id}" requires non-empty string "workKind".`);
  }
  if (!Array.isArray(raw.tools) || raw.tools.length === 0 || raw.tools.some((t) => typeof t !== 'string' || t.trim().length === 0)) {
    throw new Error(`${label}: standingSeal "${id}" requires non-empty string[] "tools".`);
  }
  if (raw.policyVersion !== undefined && (typeof raw.policyVersion !== 'string' || raw.policyVersion.trim().length === 0)) {
    throw new Error(`${label}: standingSeal "${id}" policyVersion must be a non-empty string.`);
  }
  let effects: ('read' | 'draft' | 'execute')[] | undefined;
  if (raw.effects !== undefined) {
    if (!Array.isArray(raw.effects) || raw.effects.length === 0) {
      throw new Error(`${label}: standingSeal "${id}" effects must be a non-empty array when provided.`);
    }
    for (const eff of raw.effects) {
      if (eff === 'commit') {
        throw Object.assign(
          new Error(`${label}: standingSeal "${id}" cannot cover "commit" (STANDING_SEAL_COMMIT_FORBIDDEN).`),
          { code: 'STANDING_SEAL_COMMIT_FORBIDDEN' }
        );
      }
      if (typeof eff !== 'string' || !VALID_SEAL_EFFECTS.has(eff)) {
        throw new Error(`${label}: standingSeal "${id}" effect "${String(eff)}" must be read, draft, or execute.`);
      }
    }
    effects = [...new Set(raw.effects as ('read' | 'draft' | 'execute')[])];
  }
  return {
    id,
    workKind: raw.workKind.trim(),
    ...(typeof raw.policyVersion === 'string' ? { policyVersion: raw.policyVersion.trim() } : {}),
    tools: (raw.tools as string[]).map((t) => t.trim()),
    ...(effects !== undefined ? { effects } : {}),
  };
}

function validateGrantSeed(raw: Record<string, unknown>, label: string): DomainGrantSeed {
  if (typeof raw.id !== 'string' || raw.id.trim().length === 0) {
    throw new Error(`${label}: grant seed requires an explicit non-empty string "id" for idempotency.`);
  }
  const id = raw.id.trim();
  if (!Array.isArray(raw.tools) || raw.tools.length === 0 || raw.tools.some((t) => typeof t !== 'string' || t.trim().length === 0)) {
    throw new Error(`${label}: grant "${id}" requires non-empty string[] "tools".`);
  }
  for (const strKey of ['policyVersion', 'actorId', 'goalId', 'paramsHash', 'opKey', 'taskId'] as const) {
    if (raw[strKey] !== undefined && (typeof raw[strKey] !== 'string' || (raw[strKey] as string).trim().length === 0)) {
      throw new Error(`${label}: grant "${id}" ${strKey} must be a non-empty string when provided.`);
    }
  }
  for (const intKey of ['goalRevision', 'maxUses'] as const) {
    if (raw[intKey] !== undefined && (typeof raw[intKey] !== 'number' || !Number.isInteger(raw[intKey]) || (raw[intKey] as number) < 1)) {
      throw new Error(`${label}: grant "${id}" ${intKey} must be a positive integer when provided.`);
    }
  }
  if (raw.expiresAtMs !== undefined && (typeof raw.expiresAtMs !== 'number' || !Number.isFinite(raw.expiresAtMs))) {
    throw new Error(`${label}: grant "${id}" expiresAtMs must be a finite number when provided.`);
  }
  let effects: ('read' | 'draft' | 'execute' | 'commit')[] | undefined;
  if (raw.effects !== undefined) {
    if (!Array.isArray(raw.effects) || raw.effects.length === 0) {
      throw new Error(`${label}: grant "${id}" effects must be a non-empty array when provided.`);
    }
    for (const eff of raw.effects) {
      if (typeof eff !== 'string' || !VALID_GRANT_EFFECTS.has(eff)) {
        throw new Error(`${label}: grant "${id}" effect "${String(eff)}" must be read, draft, execute, or commit.`);
      }
    }
    effects = [...new Set(raw.effects as ('read' | 'draft' | 'execute' | 'commit')[])];
    // Commit authority comes only from a person's approval, which issues a single-use grant; a
    // configured commit grant would be a standing commit authorization that bypasses it.
    if (effects.includes('commit')) {
      throw new Error(
        `${label}: grant "${id}" cannot cover "commit"; commit grants are issued only by approvals.`
      );
    }
  }
  return {
    id,
    ...(typeof raw.policyVersion === 'string' ? { policyVersion: raw.policyVersion.trim() } : {}),
    ...(typeof raw.actorId === 'string' ? { actorId: raw.actorId.trim() } : {}),
    ...(typeof raw.goalId === 'string' ? { goalId: raw.goalId.trim() } : {}),
    ...(raw.goalRevision !== undefined ? { goalRevision: raw.goalRevision as number } : {}),
    ...(typeof raw.paramsHash === 'string' ? { paramsHash: raw.paramsHash.trim() } : {}),
    ...(typeof raw.opKey === 'string' ? { opKey: raw.opKey.trim() } : {}),
    ...(typeof raw.taskId === 'string' ? { taskId: raw.taskId.trim() } : {}),
    tools: (raw.tools as string[]).map((t) => t.trim()),
    ...(effects !== undefined ? { effects } : {}),
    ...(raw.maxUses !== undefined ? { maxUses: raw.maxUses as number } : {}),
    ...(raw.expiresAtMs !== undefined ? { expiresAtMs: raw.expiresAtMs as number } : {}),
  };
}

function validateActorScopeSeed(raw: Record<string, unknown>, label: string): DomainActorScopeSeed {
  if (typeof raw.id !== 'string' || raw.id.trim().length === 0) {
    throw new Error(`${label}: actorScope seed requires an explicit non-empty string "id" for idempotency.`);
  }
  const id = raw.id.trim();
  if (typeof raw.actorId !== 'string' || raw.actorId.trim().length === 0) {
    throw new Error(`${label}: actorScope "${id}" requires non-empty string "actorId".`);
  }
  let allowedProducers: string[] | undefined;
  if (raw.allowedProducers !== undefined) {
    if (!Array.isArray(raw.allowedProducers) || raw.allowedProducers.some((p) => typeof p !== 'string' || p.trim().length === 0)) {
      throw new Error(`${label}: actorScope "${id}" allowedProducers must be an array of non-empty strings.`);
    }
    allowedProducers = (raw.allowedProducers as string[]).map((p) => p.trim());
  }
  return {
    id,
    actorId: raw.actorId.trim(),
    ...(allowedProducers !== undefined ? { allowedProducers } : {}),
  };
}

/** The suite name rule of `evals@1`, checked here so a bad name fails at plan time. */
const TRIAL_SUITE_NAME = /^[A-Za-z0-9._-]{1,64}$/;
const MAX_TRIAL_CASE_NAME_LENGTH = 200;

/**
 * Checks the shape of a seeded trial suite: its name, and for every case a name unique in the
 * suite, an `input` with a prompt, and a `check` that checks something. What `input` and `check`
 * may contain is the evals provider's contract, so it is validated there when the seed is applied.
 */
function validateTrialSuiteSeed(raw: Record<string, unknown>, label: string): DomainTrialSuiteSeed {
  if (typeof raw.suite !== 'string' || !TRIAL_SUITE_NAME.test(raw.suite)) {
    throw new Error(`${label}: trialSuite requires "suite" of 1-64 letters, digits, ".", "_" or "-".`);
  }
  const suite = raw.suite;
  if (raw.description !== undefined && typeof raw.description !== 'string') {
    throw new Error(`${label}: trialSuite "${suite}" description must be a string.`);
  }
  if (raw.heldOut !== undefined && typeof raw.heldOut !== 'boolean') {
    throw new Error(`${label}: trialSuite "${suite}" heldOut must be a boolean.`);
  }
  if (!Array.isArray(raw.cases) || raw.cases.length === 0 || !raw.cases.every(isPlainObject)) {
    throw new Error(`${label}: trialSuite "${suite}" requires a non-empty "cases" array of objects.`);
  }
  const seenNames = new Set<string>();
  const cases: DomainTrialCaseSeed[] = [];
  for (const item of raw.cases as readonly Record<string, unknown>[]) {
    if (
      typeof item.name !== 'string' ||
      item.name.trim().length === 0 ||
      item.name.trim().length > MAX_TRIAL_CASE_NAME_LENGTH
    ) {
      throw new Error(
        `${label}: trialSuite "${suite}" case requires a non-empty string "name" up to ${MAX_TRIAL_CASE_NAME_LENGTH} characters.`
      );
    }
    const name = item.name.trim();
    if (seenNames.has(name)) {
      throw new Error(`${label}: trialSuite "${suite}" declares case name "${name}" twice.`);
    }
    seenNames.add(name);
    if (!isPlainObject(item.input) || typeof item.input.prompt !== 'string' || item.input.prompt.trim().length === 0) {
      throw new Error(`${label}: trialSuite "${suite}" case "${name}" requires "input" with a non-empty string "prompt".`);
    }
    const check = item.check;
    if (
      !isPlainObject(check) ||
      (check.expect === undefined &&
        (!Array.isArray(check.evidence) || check.evidence.length === 0) &&
        check.verify === undefined)
    ) {
      throw new Error(
        `${label}: trialSuite "${suite}" case "${name}" requires "check" with at least one of expect, evidence, or verify.`
      );
    }
    cases.push({ name, input: structuredClone(item.input), check: structuredClone(check) });
  }
  return {
    suite,
    ...(raw.description !== undefined ? { description: raw.description as string } : {}),
    ...(raw.heldOut !== undefined ? { heldOut: raw.heldOut as boolean } : {}),
    cases,
  };
}

function validateVersionedConstraintSetSeed(
  raw: Record<string, unknown>,
  label: string
): DomainVersionedConstraintSetSeed {
  const nameRaw = typeof raw.name === 'string' && raw.name.trim().length > 0 ? raw.name : raw.id;
  if (typeof nameRaw !== 'string' || nameRaw.trim().length === 0) {
    throw new Error(`${label}: versionedConstraintSet requires non-empty string "name".`);
  }
  const name = nameRaw.trim();
  if (raw.domain !== undefined && (typeof raw.domain !== 'string' || raw.domain.trim().length === 0)) {
    throw new Error(`${label}: versionedConstraintSet "${name}" domain must be a non-empty string when provided.`);
  }
  if (!Array.isArray(raw.entries) || raw.entries.length === 0 || !raw.entries.every(isPlainObject)) {
    throw new Error(`${label}: versionedConstraintSet "${name}" requires a non-empty array of entry objects.`);
  }
  if (raw.activate !== undefined && typeof raw.activate !== 'boolean') {
    throw new Error(`${label}: versionedConstraintSet "${name}" activate must be a boolean.`);
  }
  return {
    name,
    ...(typeof raw.domain === 'string' ? { domain: raw.domain.trim() } : {}),
    entries: raw.entries as readonly Record<string, unknown>[],
    ...(raw.activate !== undefined ? { activate: raw.activate as boolean } : {}),
  };
}

function validateReversibilityPolicySeed(
  raw: Record<string, unknown>,
  label: string
): DomainReversibilityPolicySeed {
  const nameRaw = typeof raw.name === 'string' && raw.name.trim().length > 0 ? raw.name : raw.id;
  if (typeof nameRaw !== 'string' || nameRaw.trim().length === 0) {
    throw new Error(`${label}: reversibilityPolicy requires non-empty string "name".`);
  }
  const name = nameRaw.trim();
  if (raw.active !== undefined && typeof raw.active !== 'boolean') {
    throw new Error(`${label}: reversibilityPolicy "${name}" active must be a boolean.`);
  }
  if (!Array.isArray(raw.rules) || !raw.rules.every(isPlainObject)) {
    throw new Error(`${label}: reversibilityPolicy "${name}" requires an array of rule objects.`);
  }
  const checkTierMap = (
    val: unknown,
    field: string
  ): Readonly<Record<string, 'one_click' | 'cleanup' | 'no_undo'>> | undefined => {
    if (val === undefined) return undefined;
    if (!isPlainObject(val)) throw new Error(`${label}: reversibilityPolicy "${name}" ${field} must be an object.`);
    const out: Record<string, 'one_click' | 'cleanup' | 'no_undo'> = {};
    for (const [k, v] of Object.entries(val)) {
      if (typeof v !== 'string' || !VALID_UNDO_TIERS.has(v)) {
        throw new Error(`${label}: reversibilityPolicy "${name}" ${field}.${k} must be one_click, cleanup, or no_undo.`);
      }
      out[k] = v as 'one_click' | 'cleanup' | 'no_undo';
    }
    return out;
  };
  const defaultTierByEffect = checkTierMap(raw.defaultTierByEffect, 'defaultTierByEffect');
  const labelTierMap = checkTierMap(raw.labelTierMap, 'labelTierMap');
  if (raw.unknownLabelTier !== undefined && (typeof raw.unknownLabelTier !== 'string' || !VALID_UNDO_TIERS.has(raw.unknownLabelTier))) {
    throw new Error(`${label}: reversibilityPolicy "${name}" unknownLabelTier must be one_click, cleanup, or no_undo.`);
  }
  let requireTrustedEvidenceTiers: readonly ('one_click' | 'cleanup' | 'no_undo')[] | undefined;
  if (raw.requireTrustedEvidenceTiers !== undefined) {
    if (
      !Array.isArray(raw.requireTrustedEvidenceTiers) ||
      raw.requireTrustedEvidenceTiers.some((t) => typeof t !== 'string' || !VALID_UNDO_TIERS.has(t))
    ) {
      throw new Error(`${label}: reversibilityPolicy "${name}" requireTrustedEvidenceTiers must be an array of undo tiers.`);
    }
    requireTrustedEvidenceTiers = raw.requireTrustedEvidenceTiers as readonly ('one_click' | 'cleanup' | 'no_undo')[];
  }
  let requiredTraceToolsForCleanup: readonly string[] | undefined;
  if (raw.requiredTraceToolsForCleanup !== undefined) {
    if (
      !Array.isArray(raw.requiredTraceToolsForCleanup) ||
      raw.requiredTraceToolsForCleanup.some((t) => typeof t !== 'string' || t.trim().length === 0)
    ) {
      throw new Error(
        `${label}: reversibilityPolicy "${name}" requiredTraceToolsForCleanup must be an array of non-empty strings.`
      );
    }
    requiredTraceToolsForCleanup = (raw.requiredTraceToolsForCleanup as string[]).map((t) => t.trim());
  }
  return {
    name,
    ...(raw.active !== undefined ? { active: raw.active as boolean } : {}),
    ...(defaultTierByEffect !== undefined ? { defaultTierByEffect } : {}),
    rules: raw.rules as readonly Record<string, unknown>[],
    ...(labelTierMap !== undefined ? { labelTierMap } : {}),
    ...(raw.unknownLabelTier !== undefined
      ? { unknownLabelTier: raw.unknownLabelTier as 'one_click' | 'cleanup' | 'no_undo' }
      : {}),
    ...(requireTrustedEvidenceTiers !== undefined ? { requireTrustedEvidenceTiers } : {}),
    ...(requiredTraceToolsForCleanup !== undefined ? { requiredTraceToolsForCleanup } : {}),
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
