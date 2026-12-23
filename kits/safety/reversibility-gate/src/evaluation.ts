import { approvalAnswers, approvalParamsHash, APPROVALS_PORT, type ApprovalsPort } from '@neusym/contract-approvals';
import { ARTIFACT_METADATA_PRODUCED_BY_TOOL, ARTIFACTS_PORT, type ArtifactsPort } from '@neusym/contract-artifacts';
import {
  maxUndoTier,
  ruleLooksAtMutatedPaths,
  type EvaluateReversibilityInput,
  type ReversibilityEvaluation,
  type ReversibilityPolicyRecord,
  type UndoTier,
} from '@neusym/contract-reversibility';
import type { ReviewArtifactDigest } from '@neusym/contract-review';
import type { ActionAuthorizeInput } from '@neusym/contract-tools';
import { compareText, type RuntimeContext } from '@neusym/sdk';
import { COLLECTION, DEFAULT_TIER_BY_EFFECT, MAX_EVIDENCE_JSON_BYTES, MAX_LABEL_CHARS_IN_REASON, MAX_LABELS_IN_REASON, TREE_DELTA_CONTENT_TYPE } from './constants.js';
import { isJsonContentType } from './helpers.js';
import { extractArchiveArtifactIds, extractChangeLabels, ruleMatches, verifiedArchiveIds } from './rules.js';
import type { ReversibilityGateRuntime } from './types.js';

/**
 * The policies in force for the tenant: every active static policy, then every active tenant policy.
 *
 * Static policies (the operator's `staticPolicies` config) are a floor a tenant cannot lower: a
 * tenant record with the same name, active or not, never removes or replaces one. An active tenant
 * policy of that name applies as well, and since evaluation takes the strictest tier of all of them
 * (`maxUndoTier`), it can only add to the floor.
 */
export const loadActivePolicies = async (
  rt: ReversibilityGateRuntime,
  ctx: RuntimeContext,
  store: { query<T>(collection: string, query: { index: string; values: readonly unknown[] }): Promise<readonly { data: T }[]> }
): Promise<ReversibilityPolicyRecord[]> => {
  const floor = rt.staticPolicies.filter((sp) => sp.active).sort((a, b) => compareText(a.name, b.name));
  const docs = await store.query<ReversibilityPolicyRecord>(COLLECTION, {
    index: 'by_tenant',
    values: [ctx.tenantId],
  });
  const tenant = docs
    .map((d) => d.data)
    .filter((p) => p.active)
    .sort((a, b) => compareText(a.name, b.name));
  return [...floor, ...tenant];
};

export const collectMutatedPathsAndDigests = async (
  rt: ReversibilityGateRuntime,
  ctx: RuntimeContext,
  args: Readonly<Record<string, unknown>> | undefined,
  explicitPaths?: readonly string[]
): Promise<{
  readonly paths: readonly string[];
  readonly digests: readonly ReviewArtifactDigest[];
  /** Named archives whose changed paths could not be read: missing, no artifacts@1, or a bad tree delta. */
  readonly unreadable: readonly string[];
}> => {
  const { handles } = rt;
  const paths = new Set<string>();
  for (const p of explicitPaths ?? []) {
    if (typeof p === 'string' && p.trim().length > 0) paths.add(p.trim());
  }
  if (Array.isArray(args?.paths)) {
    for (const p of args.paths as unknown[]) {
      if (typeof p === 'string' && p.trim().length > 0) paths.add(p.trim());
    }
  }
  const digests: ReviewArtifactDigest[] = [];
  const unreadable: string[] = [];
  const artifactIds = extractArchiveArtifactIds(args);
  const artifacts = handles.getPort<ArtifactsPort>(ARTIFACTS_PORT);
  if (!artifacts) unreadable.push(...artifactIds);
  if (artifacts && artifactIds.length > 0) {
    for (const id of artifactIds) {
      const art = await artifacts.getArtifact(ctx, id);
      if (!art) {
        unreadable.push(id);
        continue;
      }
      digests.push({ artifactId: art.id, sha256: art.sha256 });
      if (Array.isArray(art.metadata?.mutatedPaths)) {
        for (const mp of art.metadata.mutatedPaths as unknown[]) {
          if (typeof mp === 'string' && mp.trim().length > 0) paths.add(mp.trim());
        }
      }
      const mime = art.contentType.split(';', 1)[0]!.trim().toLowerCase();
      if (mime === TREE_DELTA_CONTENT_TYPE) {
        const loaded = await artifacts.getArtifactContent(ctx, id);
        if (!loaded) unreadable.push(id);
        if (loaded) {
          try {
            const rawText =
              loaded.text !== undefined
                ? loaded.text
                : new TextDecoder('utf-8', { fatal: false }).decode(loaded.content);
            const parsed = JSON.parse(rawText) as { entries?: Array<{ path?: unknown }> };
            if (Array.isArray(parsed.entries)) {
              for (const entry of parsed.entries) {
                if (typeof entry?.path === 'string' && entry.path.trim().length > 0) {
                  paths.add(entry.path.trim());
                }
              }
            } else {
              unreadable.push(id);
            }
          } catch {
            // What an unparseable archive changes is unknown: the caller escalates its tier.
            unreadable.push(id);
          }
        }
      }
    }
  }
  return { paths: [...paths].sort(compareText), digests, unreadable: [...new Set(unreadable)].sort(compareText) };
};

export const evaluateWithPolicies = (
  policies: readonly ReversibilityPolicyRecord[],
  input: EvaluateReversibilityInput,
  mutatedPaths: readonly string[],
  unreadableArchiveIds: readonly string[] = []
): ReversibilityEvaluation => {
  const args = input.args ?? {};
  const labels = extractChangeLabels(args, input.changeLabels);
  let baseTier: UndoTier = DEFAULT_TIER_BY_EFFECT[input.effect] ?? 'one_click';
  let labelTier: UndoTier | undefined;
  const matchedRuleIds: string[] = [];

  for (const policy of policies) {
    const defaultForEffect = policy.defaultTierByEffect?.[input.effect];
    if (defaultForEffect !== undefined) {
      baseTier = maxUndoTier(baseTier, defaultForEffect);
    }
    for (const rule of policy.rules) {
      if (ruleMatches(rule, input.toolName, input.effect, args, mutatedPaths)) {
        baseTier = maxUndoTier(baseTier, rule.tier);
        matchedRuleIds.push(rule.id);
      }
    }
    if (labels.length > 0 && policy.labelTierMap) {
      const unknownFallback: UndoTier = policy.unknownLabelTier ?? 'cleanup';
      for (const lbl of labels) {
        const mapped = Object.hasOwn(policy.labelTierMap, lbl) ? policy.labelTierMap[lbl]! : unknownFallback;
        labelTier = labelTier === undefined ? mapped : maxUndoTier(labelTier, mapped);
      }
    }
  }

  // An archive whose changes could not be read might touch any path a rule names, so when a rule
  // looks at mutated paths (by prefix, by a segment's name, or outside a list) the action is
  // classified as one that cannot be undone (fail closed).
  const unreadable =
    unreadableArchiveIds.length > 0 && policies.some((p) => p.rules.some(ruleLooksAtMutatedPaths));
  if (unreadable) baseTier = 'no_undo';

  // Hard invariant: model-supplied labels may ONLY escalate, NEVER downgrade `baseTier`.
  const effectiveTier = labelTier !== undefined ? maxUndoTier(baseTier, labelTier) : baseTier;
  return {
    baseTier,
    ...(labelTier !== undefined ? { labelTier } : {}),
    effectiveTier,
    matchedRuleIds: [...new Set(matchedRuleIds)],
    labels,
    policyNames: [...new Set(policies.map((p) => p.name))],
    ...(unreadable ? { unreadableArchiveIds: [...unreadableArchiveIds] } : {}),
  };
};

/**
 * A sentence for a refusal that only labels no policy knows led to, or nothing. An agent that makes up
 * a label (`bugfix`) must see that the label raised the tier, or it cannot tell why a plain change is held.
 */
export const unknownLabelNote = (
  policies: readonly ReversibilityPolicyRecord[],
  evaluation: Pick<ReversibilityEvaluation, 'baseTier' | 'effectiveTier' | 'labels'>
): string => {
  if (evaluation.effectiveTier === evaluation.baseTier) return '';
  const known = new Set<string>();
  const unknown = new Set<string>();
  for (const { labelTierMap, unknownLabelTier } of policies) {
    if (labelTierMap === undefined) continue;
    for (const label of Object.keys(labelTierMap)) known.add(label);
    for (const label of evaluation.labels) {
      if (Object.hasOwn(labelTierMap, label)) {
        // A label the policy does know asks for this tier by itself: the unknown ones changed nothing.
        if (labelTierMap[label] === evaluation.effectiveTier) return '';
      } else if ((unknownLabelTier ?? 'cleanup') === evaluation.effectiveTier) {
        unknown.add(label);
      }
    }
  }
  if (unknown.size === 0) return '';
  const quoted = (labels: Iterable<string>): string => [...labels].slice(0, MAX_LABELS_IN_REASON).map((l) => JSON.stringify(l.slice(0, MAX_LABEL_CHARS_IN_REASON))).join(', ');
  return ` The tier is ${evaluation.effectiveTier} and not ${evaluation.baseTier} only because of changeLabels no policy knows: ${quoted(unknown)}. Known labels: ${quoted([...known].sort(compareText)) || 'none'}.`;
};

/**
 * Whether the task holds trusted JSON evidence with `passed: true`. With `archiveIds`, the evidence
 * must also be about them: every archive must be named (`verifiedArchiveIds`) by some passing
 * evidence, so verifying one archive never unlocks applying another.
 */
export const hasPassingTrustedEvidence = async (
  rt: ReversibilityGateRuntime,
  ctx: RuntimeContext,
  taskId: string,
  archiveIds: readonly string[] = []
): Promise<boolean> => {
  const { handles } = rt;
  const artifacts = handles.getPort<ArtifactsPort>(ARTIFACTS_PORT);
  if (!artifacts) return false;
  const list = await artifacts.listArtifacts(ctx, { taskId, kind: 'evidence' });
  const candidates = list.filter(
    (a) => a.trusted === true && isJsonContentType(a.contentType) && a.sizeBytes <= MAX_EVIDENCE_JSON_BYTES
  );
  const uncovered = new Set(archiveIds);
  for (const cand of candidates) {
    const loaded = await artifacts.getArtifactContent(ctx, cand.id);
    if (!loaded) continue;
    const text =
      loaded.text !== undefined
        ? loaded.text
        : new TextDecoder('utf-8', { fatal: false }).decode(loaded.content);
    try {
      const parsed = JSON.parse(text) as Record<string, unknown>;
      if (!parsed || typeof parsed !== 'object' || parsed.passed !== true) continue;
      if (archiveIds.length === 0) return true;
      for (const id of verifiedArchiveIds(parsed)) uncovered.delete(id);
      if (uncovered.size === 0) return true;
    } catch {
      // Malformed JSON never counts as trusted evidence.
    }
  }
  return false;
};

/** A trusted JSON evidence artifact a call named, as an `archive`-scoped policy reads it. */
export interface NamedEvidence {
  readonly id: string;
  /** The tool whose result it holds, as the trusted code that saved it stamped it. */
  readonly producedByTool?: string;
  readonly passed: boolean;
  /** The archives it says it checked (`verifiedArchiveIds`). */
  readonly archiveIds: ReadonlySet<string>;
}

/**
 * Reads the evidence artifacts a call named, keeping only the ones the gate can rely on: of kind
 * `evidence`, trusted, JSON within `MAX_EVIDENCE_JSON_BYTES`, and parsing to an object. The
 * artifacts port reads within the caller's tenant (and hides evaluation-internal artifacts from live
 * work), so a named id of another tenant, or one that does not exist, is simply not found.
 */
export const loadNamedEvidence = async (
  rt: ReversibilityGateRuntime,
  ctx: RuntimeContext,
  ids: readonly string[]
): Promise<NamedEvidence[]> => {
  const artifacts = rt.handles.getPort<ArtifactsPort>(ARTIFACTS_PORT);
  if (!artifacts || ids.length === 0) return [];
  const out: NamedEvidence[] = [];
  for (const id of ids) {
    const art = await artifacts.getArtifact(ctx, id);
    if (
      !art ||
      art.kind !== 'evidence' ||
      art.trusted !== true ||
      !isJsonContentType(art.contentType) ||
      art.sizeBytes > MAX_EVIDENCE_JSON_BYTES
    ) {
      continue;
    }
    const loaded = await artifacts.getArtifactContent(ctx, id);
    if (!loaded) continue;
    const text = loaded.text !== undefined ? loaded.text : new TextDecoder('utf-8', { fatal: false }).decode(loaded.content);
    try {
      const parsed = JSON.parse(text) as unknown;
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      const stamp = art.metadata?.[ARTIFACT_METADATA_PRODUCED_BY_TOOL];
      out.push({
        id,
        ...(typeof stamp === 'string' && stamp.length > 0 ? { producedByTool: stamp } : {}),
        passed: (parsed as Record<string, unknown>).passed === true,
        archiveIds: verifiedArchiveIds(parsed),
      });
    } catch {
      // Malformed JSON never counts as trusted evidence.
    }
  }
  return out;
};

/**
 * Whether named evidence covers every archive in `archiveIds`: each is named by some piece that
 * `accepts`. No archive means nothing to tie the evidence to, so it never covers.
 */
export const namedEvidenceCovers = (
  evidence: readonly NamedEvidence[],
  archiveIds: readonly string[],
  accepts: (e: NamedEvidence) => boolean
): boolean =>
  archiveIds.length > 0 && archiveIds.every((id) => evidence.some((e) => accepts(e) && e.archiveIds.has(id)));

/**
 * Whether exactly this call holds an unused approval that answers the check asking with `code`: a
 * person's always does, a decision rule's only when it was allowed to decide that code.
 */
export const isApprovedAction = async (rt: ReversibilityGateRuntime, ctx: RuntimeContext, proposal: ActionAuthorizeInput, code: string): Promise<boolean> => {
  const { handles } = rt;
  const approvals = handles.getPort<ApprovalsPort>(APPROVALS_PORT);
  if (!approvals || proposal.effect === 'read') return false;
  const paramsHash = approvalParamsHash(proposal.toolName, proposal.args ?? {});
  const nowMs = ctx.nowMs();
  const approved = await approvals.listApprovals(ctx, {
    status: 'approved',
    ...(ctx.taskId !== undefined ? { taskId: ctx.taskId } : {}),
  });
  return approved.some(
    (a) =>
      a.toolName === proposal.toolName &&
      approvalAnswers(a, code) &&
      (a.effect ?? 'commit') === proposal.effect &&
      a.paramsHash === paramsHash &&
      (a.usedCount ?? 0) === 0 &&
      (a.expiresAtMs === undefined || nowMs < a.expiresAtMs) &&
      (a.goalId === undefined || a.goalId === proposal.goalId) &&
      (a.opKey === undefined || a.opKey === proposal.opKey) &&
      (a.taskId === undefined || a.taskId === ctx.taskId) &&
      (a.requestedBy === undefined || a.requestedBy === ctx.actorId) &&
      (a.targetStateHash === undefined || a.targetStateHash === proposal.targetStateHash)
  );
};
