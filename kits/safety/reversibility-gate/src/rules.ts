import {
  isUndoTier,
  REVERSIBILITY_EVIDENCE_SCOPES,
  type ReversibilityRule,
  type UpsertReversibilityPolicyInput,
} from '@neusym/contract-reversibility';
import { actionArchiveArtifactIds } from '@neusym/contract-review';
import { compareText, readOwnDottedPath, type ActionEffectKind } from '@neusym/sdk';
import { MAX_NAMED_EVIDENCE, POLICY_NAME_RE, TOOL_PATTERN_RE } from './constants.js';

export function validatePolicyInput(input: UpsertReversibilityPolicyInput): UpsertReversibilityPolicyInput {
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  if (!POLICY_NAME_RE.test(name)) {
    throw new Error(`Reversibility policy name "${String(input.name)}" must match ${POLICY_NAME_RE}.`);
  }
  if (!Array.isArray(input.rules)) {
    throw new Error(`Reversibility policy "${name}" rules must be an array.`);
  }
  const seenRuleIds = new Set<string>();
  const rules: ReversibilityRule[] = input.rules.map((r, idx) => {
    if (r === null || typeof r !== 'object' || Array.isArray(r)) {
      throw new Error(`Reversibility policy "${name}" rules[${idx}] must be an object.`);
    }
    const id = typeof r.id === 'string' ? r.id.trim() : '';
    if (id.length === 0 || seenRuleIds.has(id)) {
      throw new Error(`Reversibility policy "${name}" rules[${idx}] must have a unique non-empty id.`);
    }
    seenRuleIds.add(id);
    if (!isUndoTier(r.tier)) {
      throw new Error(`Reversibility policy "${name}" rule "${id}" has invalid tier "${String(r.tier)}".`);
    }
    // A segment is one file or folder name: a "/" in it could never equal a segment.
    const segments = validatePathList(name, id, 'mutatedPathSegments', r.mutatedPathSegments);
    if (segments?.some((seg) => seg.includes('/'))) {
      throw new Error(`Reversibility policy "${name}" rule "${id}" mutatedPathSegments are file or folder names, without "/".`);
    }
    const outside = validatePathList(name, id, 'mutatedPathsOutsidePrefixes', r.mutatedPathsOutsidePrefixes);
    return structuredClone({
      ...r,
      id,
      ...(segments !== undefined ? { mutatedPathSegments: segments } : {}),
      ...(outside !== undefined ? { mutatedPathsOutsidePrefixes: outside } : {}),
    });
  });
  if (input.unknownLabelTier !== undefined && !isUndoTier(input.unknownLabelTier)) {
    throw new Error(`Reversibility policy "${name}" has invalid unknownLabelTier "${String(input.unknownLabelTier)}".`);
  }
  if (input.labelTierMap !== undefined) {
    for (const [k, v] of Object.entries(input.labelTierMap)) {
      if (!isUndoTier(v)) {
        throw new Error(`Reversibility policy "${name}" labelTierMap["${k}"] has invalid tier "${String(v)}".`);
      }
    }
  }
  if (input.defaultTierByEffect !== undefined) {
    for (const [k, v] of Object.entries(input.defaultTierByEffect)) {
      if (v !== undefined && !isUndoTier(v)) {
        throw new Error(`Reversibility policy "${name}" defaultTierByEffect["${k}"] has invalid tier "${String(v)}".`);
      }
    }
  }
  if (input.requireTrustedEvidenceTiers !== undefined) {
    for (const t of input.requireTrustedEvidenceTiers) {
      if (!isUndoTier(t)) {
        throw new Error(`Reversibility policy "${name}" requireTrustedEvidenceTiers has invalid tier "${String(t)}".`);
      }
    }
  }
  if (input.appliesToTools !== undefined) {
    if (
      !Array.isArray(input.appliesToTools) ||
      input.appliesToTools.length === 0 ||
      input.appliesToTools.some((t) => typeof t !== 'string' || !TOOL_PATTERN_RE.test(t.trim()))
    ) {
      throw new Error(
        `Reversibility policy "${name}" appliesToTools must be a non-empty array of tool names or "prefix.*" patterns.`
      );
    }
  }
  if (input.evidenceScope !== undefined && !REVERSIBILITY_EVIDENCE_SCOPES.includes(input.evidenceScope)) {
    throw new Error(`Reversibility policy "${name}" has invalid evidenceScope "${String(input.evidenceScope)}".`);
  }
  if (input.evidenceTools !== undefined) {
    if (!Array.isArray(input.evidenceTools) || input.evidenceTools.some((t) => typeof t !== 'string' || t.trim().length === 0)) {
      throw new Error(`Reversibility policy "${name}" evidenceTools must be an array of non-empty tool names.`);
    }
  }
  // Evidence from another task counts only when a named tool produced it: without the list, any
  // trusted result that says `passed: true` about an archive would do.
  if (
    input.evidenceScope === 'archive' &&
    (input.requireTrustedEvidenceTiers?.length ?? 0) > 0 &&
    (input.evidenceTools?.length ?? 0) === 0
  ) {
    throw new Error(
      `Reversibility policy "${name}" requires evidence with evidenceScope "archive", so it must name the evidenceTools whose evidence counts.`
    );
  }
  return {
    ...structuredClone(input),
    name,
    rules,
    ...(input.evidenceTools !== undefined ? { evidenceTools: [...new Set(input.evidenceTools.map((t) => t.trim()))] } : {}),
    ...(input.appliesToTools !== undefined ? { appliesToTools: [...new Set(input.appliesToTools.map((t) => t.trim()))] } : {}),
  };
}

/** Whether `policy` governs calls to `toolName` (`appliesToTools`: exact names or `prefix.*`). */
export function policyAppliesTo(policy: { readonly appliesToTools?: readonly string[] }, toolName: string): boolean {
  if (policy.appliesToTools === undefined) return true;
  return policy.appliesToTools.some((p) => (p.endsWith('.*') ? toolName.startsWith(p.slice(0, -1)) : p === toolName));
}

export function ruleMatches(
  rule: ReversibilityRule,
  toolName: string,
  effect: ActionEffectKind,
  args: Readonly<Record<string, unknown>>,
  mutatedPaths: readonly string[]
): boolean {
  if (rule.toolNames && rule.toolNames.length > 0 && !rule.toolNames.includes(toolName)) {
    return false;
  }
  if (rule.effects && rule.effects.length > 0 && !rule.effects.includes(effect)) {
    return false;
  }
  if (rule.argEquals) {
    for (const [path, expected] of Object.entries(rule.argEquals)) {
      const found = readOwnDottedPath(args, path);
      if (!found.found || found.value !== expected) return false;
    }
  }
  if (rule.argNumericMin) {
    for (const [path, minVal] of Object.entries(rule.argNumericMin)) {
      const found = readOwnDottedPath(args, path);
      if (!found.found || typeof found.value !== 'number' || !Number.isFinite(found.value) || found.value < minVal) {
        return false;
      }
    }
  }
  if (rule.mutatedPathPrefixes && rule.mutatedPathPrefixes.length > 0) {
    const hitsPath = mutatedPaths.some((p) => rule.mutatedPathPrefixes!.some((pfx) => p.startsWith(pfx)));
    if (!hitsPath) return false;
  }
  if (rule.mutatedPathSegments && rule.mutatedPathSegments.length > 0) {
    const names = new Set(rule.mutatedPathSegments);
    if (!mutatedPaths.some((p) => p.split('/').some((segment) => names.has(segment)))) return false;
  }
  if (rule.mutatedPathsOutsidePrefixes && rule.mutatedPathsOutsidePrefixes.length > 0) {
    const inside = rule.mutatedPathsOutsidePrefixes;
    if (!mutatedPaths.some((p) => !inside.some((pfx) => p.startsWith(pfx)))) return false;
  }
  return true;
}

/** A rule's path list field: absent, or a non-empty array of non-empty strings (trimmed). */
function validatePathList(policyName: string, ruleId: string, field: string, value: unknown): readonly string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length === 0 || value.some((v) => typeof v !== 'string' || v.trim().length === 0)) {
    throw new Error(`Reversibility policy "${policyName}" rule "${ruleId}" ${field} must be a non-empty array of non-empty strings.`);
  }
  return [...new Set((value as string[]).map((v) => v.trim()))];
}

/** The archives a call names; the same set a review of the call binds (see `actionArchiveArtifactIds`). */
export const extractArchiveArtifactIds = actionArchiveArtifactIds;

/**
 * The evidence artifacts a call names (`evidenceArtifactId`, `evidenceArtifactIds`), which a policy
 * with `evidenceScope: 'archive'` reads, at most `MAX_NAMED_EVIDENCE` of them (sorted).
 */
export function extractEvidenceArtifactIds(args: Readonly<Record<string, unknown>> | undefined): string[] {
  if (!args) return [];
  const ids: string[] = [];
  if (typeof args.evidenceArtifactId === 'string' && args.evidenceArtifactId.trim().length > 0) {
    ids.push(args.evidenceArtifactId.trim());
  }
  if (Array.isArray(args.evidenceArtifactIds)) {
    for (const item of args.evidenceArtifactIds) {
      if (typeof item === 'string' && item.trim().length > 0) ids.push(item.trim());
    }
  }
  return [...new Set(ids)].sort(compareText).slice(0, MAX_NAMED_EVIDENCE);
}

export function extractChangeLabels(
  args: Readonly<Record<string, unknown>> | undefined,
  explicit?: readonly string[]
): string[] {
  const out: string[] = [];
  if (Array.isArray(explicit)) {
    for (const l of explicit) {
      if (typeof l === 'string' && l.trim().length > 0) out.push(l.trim());
    }
  }
  const fromArgs = args?.changeLabels;
  if (Array.isArray(fromArgs)) {
    for (const l of fromArgs) {
      if (typeof l === 'string' && l.trim().length > 0) out.push(l.trim());
    }
  }
  return [...new Set(out)].sort(compareText);
}

/**
 * The archives a trusted verification result says it checked: `archiveArtifactId` and
 * `archiveArtifactIds`, as `sandbox.verify_archive` returns them (in its data, and so in an
 * evidence artifact or an observation's `evidence`). Evidence or a trace that names none covers no
 * archive.
 */
export function verifiedArchiveIds(fields: unknown): ReadonlySet<string> {
  const ids = new Set<string>();
  if (fields === null || typeof fields !== 'object' || Array.isArray(fields)) return ids;
  const record = fields as Record<string, unknown>;
  if (typeof record.archiveArtifactId === 'string' && record.archiveArtifactId.trim().length > 0) {
    ids.add(record.archiveArtifactId.trim());
  }
  if (Array.isArray(record.archiveArtifactIds)) {
    for (const item of record.archiveArtifactIds) {
      if (typeof item === 'string' && item.trim().length > 0) ids.add(item.trim());
    }
  }
  return ids;
}
