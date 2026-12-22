// The shapes of declarative domain seeds (`domain.seeds` in a pack or workspace) and their validators:
// each seed is checked and brought to the form `core/operator`'s `applyDomainSeeds` hands the port that
// applies it (`executor@1`, `evals@1`, ...). They describe those ports' inputs, which their contracts
// own; they stay here until the contracts carry them.

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * The efforts an agent definition seed may name: `executor@1`'s `AGENT_DEF_EFFORTS` (the model
 * contract's levels). The loader depends on no contract, so the list is repeated here and a test
 * checks the two agree.
 */
export const AGENT_DEF_SEED_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;

export interface DomainAgentDefSeed {
  readonly name: string;
  readonly instructions: string;
  readonly model?: string;
  readonly toolAllowlist?: readonly string[];
  readonly maxSteps?: number;
  readonly temperature?: number;
  /** How hard the agent thinks, one of `AGENT_DEF_SEED_EFFORTS`: every run of the definition asks for it. */
  readonly effort?: (typeof AGENT_DEF_SEED_EFFORTS)[number];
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
  readonly evidenceScope?: 'task' | 'archive';
  readonly evidenceTools?: readonly string[];
  readonly appliesToTools?: readonly string[];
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
 * A credential ref for `secrets@1`: a lease for `target` leases `vaultKey`. It names where the secret
 * is kept, never the secret itself.
 */
export interface DomainCredentialRefSeed {
  readonly id: string;
  readonly target: string;
  readonly vaultKey: string;
  readonly ttlSeconds?: number;
  readonly dynamic?: boolean;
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
  readonly credentialRefs: readonly DomainCredentialRefSeed[];
  readonly trialSuites: readonly DomainTrialSuiteSeed[];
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

export function emptyResolvedDomainSeeds(): ResolvedDomainSeeds {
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
    credentialRefs: [],
    trialSuites: [],
  };
}

/**
 * Every key an agent definition seed may set: `validateAgentDefSeed` reads these and drops any other
 * (add a key to both). In a Markdown file the body is `instructions`.
 */
export const AGENT_DEF_SEED_KEYS: readonly string[] = [
  'name',
  'instructions',
  'model',
  'toolAllowlist',
  'maxSteps',
  'temperature',
  'effort',
  'activate',
];

/**
 * The keys of an agent definition seed no agent definition has, sorted. They are dropped without a
 * word when the seed is read, so a misspelt `efort:` would leave the agent at the default effort;
 * `neusym seeds status` names them.
 */
export function unknownAgentDefSeedKeys(raw: Record<string, unknown>): string[] {
  return Object.keys(raw)
    .filter((key) => !AGENT_DEF_SEED_KEYS.includes(key))
    .sort();
}

export function validateAgentDefSeed(raw: Record<string, unknown>, label: string): DomainAgentDefSeed {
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
  if (raw.effort !== undefined && !(AGENT_DEF_SEED_EFFORTS as readonly unknown[]).includes(raw.effort)) {
    throw new Error(`${label}: agentDef "${name}" effort must be one of ${AGENT_DEF_SEED_EFFORTS.join(', ')}.`);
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
    ...(raw.effort !== undefined ? { effort: raw.effort as NonNullable<DomainAgentDefSeed['effort']> } : {}),
    ...(raw.activate !== undefined ? { activate: raw.activate as boolean } : {}),
  };
}

export function validateDefectSeed(raw: Record<string, unknown>, label: string): DomainDefectDefinitionSeed {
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

export function validatePolicySeed(raw: Record<string, unknown>, label: string): DomainPolicyRuleSeed {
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

export function validateVersionedSkillSeed(raw: Record<string, unknown>, label: string): DomainVersionedSkillSeed {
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

export function validateVersionedRuleTableSeed(raw: Record<string, unknown>, label: string): DomainVersionedRuleTableSeed {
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

export function validateVersionedModelRouteSeed(raw: Record<string, unknown>, label: string): DomainVersionedModelRouteSeed {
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

export function validateBudgetScopeSeed(raw: Record<string, unknown>, label: string): DomainBudgetScopeSeed {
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

export function validateStandingSealSeed(raw: Record<string, unknown>, label: string): DomainStandingSealSeed {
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

export function validateGrantSeed(raw: Record<string, unknown>, label: string): DomainGrantSeed {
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

export function validateActorScopeSeed(raw: Record<string, unknown>, label: string): DomainActorScopeSeed {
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

const CREDENTIAL_REF_KEYS: ReadonlySet<string> = new Set(['id', 'target', 'vaultKey', 'ttlSeconds', 'dynamic']);

/**
 * Checks a credential ref seed. Its keys are exactly these five: a seed file is committed with the
 * pack, so a key that might carry a secret value (`value`, `secret`, a typo) is refused, never
 * stored. Which vault keys a ref may name is the secrets kit's `allowedVaultKeys`, checked when the
 * seed is applied.
 */
export function validateCredentialRefSeed(raw: Record<string, unknown>, label: string): DomainCredentialRefSeed {
  if (typeof raw.id !== 'string' || raw.id.trim().length === 0) {
    throw new Error(`${label}: credentialRef seed requires an explicit non-empty string "id".`);
  }
  const id = raw.id.trim();
  const unknownKeys = Object.keys(raw).filter((k) => !CREDENTIAL_REF_KEYS.has(k));
  if (unknownKeys.length > 0) {
    throw new Error(
      `${label}: credentialRef "${id}" has unknown keys ${unknownKeys.map((k) => `"${k}"`).join(', ')}: a credential ref names a vault key (id, target, vaultKey, ttlSeconds, dynamic), never a secret value.`
    );
  }
  for (const key of ['target', 'vaultKey'] as const) {
    if (typeof raw[key] !== 'string' || (raw[key] as string).trim().length === 0) {
      throw new Error(`${label}: credentialRef "${id}" requires non-empty string "${key}".`);
    }
  }
  if (raw.ttlSeconds !== undefined && (typeof raw.ttlSeconds !== 'number' || !Number.isInteger(raw.ttlSeconds) || raw.ttlSeconds < 1)) {
    throw new Error(`${label}: credentialRef "${id}" ttlSeconds must be a positive integer.`);
  }
  if (raw.dynamic !== undefined && typeof raw.dynamic !== 'boolean') {
    throw new Error(`${label}: credentialRef "${id}" dynamic must be a boolean.`);
  }
  return {
    id,
    target: (raw.target as string).trim(),
    vaultKey: (raw.vaultKey as string).trim(),
    ...(raw.ttlSeconds !== undefined ? { ttlSeconds: raw.ttlSeconds as number } : {}),
    ...(raw.dynamic !== undefined ? { dynamic: raw.dynamic as boolean } : {}),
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
export function validateTrialSuiteSeed(raw: Record<string, unknown>, label: string): DomainTrialSuiteSeed {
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

export function validateVersionedConstraintSetSeed(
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

export function validateReversibilityPolicySeed(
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
  if (raw.evidenceScope !== undefined && raw.evidenceScope !== 'task' && raw.evidenceScope !== 'archive') {
    throw new Error(`${label}: reversibilityPolicy "${name}" evidenceScope must be task or archive.`);
  }
  let evidenceTools: readonly string[] | undefined;
  if (raw.evidenceTools !== undefined) {
    if (!Array.isArray(raw.evidenceTools) || raw.evidenceTools.some((t) => typeof t !== 'string' || t.trim().length === 0)) {
      throw new Error(`${label}: reversibilityPolicy "${name}" evidenceTools must be an array of non-empty strings.`);
    }
    evidenceTools = (raw.evidenceTools as string[]).map((t) => t.trim());
  }
  let appliesToTools: readonly string[] | undefined;
  if (raw.appliesToTools !== undefined) {
    if (
      !Array.isArray(raw.appliesToTools) ||
      raw.appliesToTools.length === 0 ||
      raw.appliesToTools.some((t) => typeof t !== 'string' || t.trim().length === 0)
    ) {
      throw new Error(`${label}: reversibilityPolicy "${name}" appliesToTools must be a non-empty array of non-empty strings.`);
    }
    appliesToTools = (raw.appliesToTools as string[]).map((t) => t.trim());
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
    ...(raw.evidenceScope !== undefined ? { evidenceScope: raw.evidenceScope as 'task' | 'archive' } : {}),
    ...(evidenceTools !== undefined ? { evidenceTools } : {}),
    ...(appliesToTools !== undefined ? { appliesToTools } : {}),
  };
}
