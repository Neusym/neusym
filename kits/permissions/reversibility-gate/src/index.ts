import {
  approvalParamsHash,
  APPROVALS_CONTRACT,
  APPROVALS_PORT,
  type ApprovalsPort,
} from '@nsym/contract-approvals';
import { ARTIFACTS_CONTRACT, ARTIFACTS_PORT, type ArtifactsPort } from '@nsym/contract-artifacts';
import {
  CODE_UNDO_TIER_EVIDENCE_REQUIRED,
  CODE_UNDO_TIER_NO_UNDO,
  CODE_UNDO_TIER_REVIEW_REQUIRED,
  CODE_UNDO_TIER_TRACE_REQUIRED,
  EVENT_REVERSIBILITY_EVALUATED,
  isUndoTier,
  maxUndoTier,
  REVERSIBILITY_CONTRACT,
  REVERSIBILITY_EVENTS,
  REVERSIBILITY_PORT,
  type EvaluateReversibilityInput,
  type ReversibilityEvaluatedPayload,
  type ReversibilityEvaluation,
  type ReversibilityPolicyRecord,
  type ReversibilityPort,
  type ReversibilityRule,
  type UndoTier,
  type UpsertReversibilityPolicyInput,
} from '@nsym/contract-reversibility';
import {
  computeReviewBindingHash,
  REVIEW_CONTRACT,
  REVIEW_PORT,
  type ReviewArtifactDigest,
  type ReviewPort,
} from '@nsym/contract-review';
import {
  TASKS_CONTRACT,
  TASKS_POINTS,
  TASKS_PORT,
  type TaskCompleteInput,
  type TasksPort,
} from '@nsym/contract-tasks';
import {
  TOOLS_CONTRACT,
  TOOLS_POINTS,
  type ActionAuthorizeInput,
} from '@nsym/contract-tools';
import {
  compareText,
  readOwnDottedPath,
  sha256Hex,
  stableJson,
  StoreError,
  type ActionEffectKind,
  type KitDefinition,
  type KitManifest,
  type RuntimeContext,
} from '@nsym/sdk';
import kitJson from '../kit.json' with { type: 'json' };

export const REVERSIBILITY_GATE_KIT: KitManifest = kitJson as KitManifest;

const COLLECTION = 'reversibility_policies' as const;
const MAX_CAS_ATTEMPTS = 6;
const POLICY_NAME_RE = /^[A-Za-z0-9._-]{1,64}$/;
const TREE_DELTA_CONTENT_TYPE = 'application/vnd.nsym.tree-delta+json';
const MAX_EVIDENCE_JSON_BYTES = 262_144;

const DEFAULT_TIER_BY_EFFECT: Readonly<Record<ActionEffectKind, UndoTier>> = {
  read: 'one_click',
  draft: 'one_click',
  execute: 'one_click',
  commit: 'no_undo',
};

function isCasConflict(err: unknown): boolean {
  return err instanceof StoreError && err.code === 'CAS_CONFLICT';
}

function isJsonContentType(contentType: string): boolean {
  const mime = contentType.split(';', 1)[0]!.trim().toLowerCase();
  return mime === 'application/json' || mime.endsWith('+json');
}

function validatePolicyInput(input: UpsertReversibilityPolicyInput): UpsertReversibilityPolicyInput {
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
    return structuredClone({ ...r, id });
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
  return {
    ...structuredClone(input),
    name,
    rules,
  };
}

function ruleMatches(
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
  return true;
}

function extractArchiveArtifactIds(args: Readonly<Record<string, unknown>> | undefined): string[] {
  if (!args) return [];
  const ids: string[] = [];
  if (typeof args.archiveArtifactId === 'string' && args.archiveArtifactId.trim().length > 0) {
    ids.push(args.archiveArtifactId.trim());
  }
  if (Array.isArray(args.archiveArtifactIds)) {
    for (const item of args.archiveArtifactIds) {
      if (typeof item === 'string' && item.trim().length > 0) ids.push(item.trim());
    }
  }
  if (Array.isArray(args.artifactIds)) {
    for (const item of args.artifactIds) {
      if (typeof item === 'string' && item.trim().length > 0) ids.push(item.trim());
    }
  }
  return [...new Set(ids)].sort(compareText);
}

function extractChangeLabels(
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

export const reversibilityGateKit: KitDefinition = {
  manifest: REVERSIBILITY_GATE_KIT,
  contracts: {
    ports: [
      REVERSIBILITY_CONTRACT,
      TOOLS_CONTRACT,
      TASKS_CONTRACT,
      ARTIFACTS_CONTRACT,
      REVIEW_CONTRACT,
      APPROVALS_CONTRACT,
    ],
    points: [...TOOLS_POINTS, ...TASKS_POINTS],
    events: [...REVERSIBILITY_EVENTS],
  },
  create(handles, config) {
    const enforceOnTaskComplete = config.enforceOnTaskComplete === true;
    const staticPolicies: ReversibilityPolicyRecord[] = (
      (config.staticPolicies as readonly UpsertReversibilityPolicyInput[] | undefined) ?? []
    ).map((raw) => {
      const validated = validatePolicyInput(raw);
      return {
        id: `static:${validated.name}`,
        name: validated.name,
        tenantId: '__static__',
        active: validated.active !== false,
        ...(validated.defaultTierByEffect !== undefined ? { defaultTierByEffect: validated.defaultTierByEffect } : {}),
        rules: validated.rules,
        ...(validated.labelTierMap !== undefined ? { labelTierMap: validated.labelTierMap } : {}),
        ...(validated.unknownLabelTier !== undefined ? { unknownLabelTier: validated.unknownLabelTier } : {}),
        ...(validated.requireTrustedEvidenceTiers !== undefined
          ? { requireTrustedEvidenceTiers: validated.requireTrustedEvidenceTiers }
          : {}),
        ...(validated.requiredTraceToolsForCleanup !== undefined
          ? { requiredTraceToolsForCleanup: validated.requiredTraceToolsForCleanup }
          : {}),
        createdAt: '1970-01-01T00:00:00.000Z',
        updatedAt: '1970-01-01T00:00:00.000Z',
      };
    });

    const loadActivePolicies = async (
      ctx: RuntimeContext,
      store: { query<T>(collection: string, query: { index: string; values: readonly unknown[] }): Promise<readonly { data: T }[]> }
    ): Promise<ReversibilityPolicyRecord[]> => {
      const merged = new Map<string, ReversibilityPolicyRecord>();
      for (const sp of staticPolicies) {
        if (sp.active) merged.set(sp.name, sp);
      }
      const docs = await store.query<ReversibilityPolicyRecord>(COLLECTION, {
        index: 'by_tenant',
        values: [ctx.tenantId],
      });
      for (const d of docs) {
        if (d.data.active) merged.set(d.data.name, d.data);
        else merged.delete(d.data.name);
      }
      return [...merged.values()].sort((a, b) => compareText(a.name, b.name));
    };

    const collectMutatedPathsAndDigests = async (
      ctx: RuntimeContext,
      args: Readonly<Record<string, unknown>> | undefined,
      explicitPaths?: readonly string[]
    ): Promise<{ readonly paths: readonly string[]; readonly digests: readonly ReviewArtifactDigest[] }> => {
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
      const artifactIds = extractArchiveArtifactIds(args);
      const artifacts = handles.getPort<ArtifactsPort>(ARTIFACTS_PORT);
      if (artifacts && artifactIds.length > 0) {
        for (const id of artifactIds) {
          const art = await artifacts.getArtifact(ctx, id);
          if (!art) continue;
          digests.push({ artifactId: art.id, sha256: art.sha256 });
          if (Array.isArray(art.metadata?.mutatedPaths)) {
            for (const mp of art.metadata.mutatedPaths as unknown[]) {
              if (typeof mp === 'string' && mp.trim().length > 0) paths.add(mp.trim());
            }
          }
          const mime = art.contentType.split(';', 1)[0]!.trim().toLowerCase();
          if (mime === TREE_DELTA_CONTENT_TYPE) {
            const loaded = await artifacts.getArtifactContent(ctx, id);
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
                }
              } catch {
                // Ignore unparseable archives here; sandbox/caller validates archives.
              }
            }
          }
        }
      }
      return { paths: [...paths].sort(compareText), digests };
    };

    const evaluateWithPolicies = (
      policies: readonly ReversibilityPolicyRecord[],
      input: EvaluateReversibilityInput,
      mutatedPaths: readonly string[]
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

      // Hard invariant: model-supplied labels may ONLY escalate, NEVER downgrade `baseTier`.
      const effectiveTier = labelTier !== undefined ? maxUndoTier(baseTier, labelTier) : baseTier;
      return {
        baseTier,
        ...(labelTier !== undefined ? { labelTier } : {}),
        effectiveTier,
        matchedRuleIds: [...new Set(matchedRuleIds)],
        labels,
        policyNames: policies.map((p) => p.name),
      };
    };

    const hasPassingTrustedEvidence = async (ctx: RuntimeContext, taskId: string): Promise<boolean> => {
      const artifacts = handles.getPort<ArtifactsPort>(ARTIFACTS_PORT);
      if (!artifacts) return false;
      const list = await artifacts.listArtifacts(ctx, { taskId, kind: 'evidence' });
      const candidates = list.filter(
        (a) => a.trusted === true && isJsonContentType(a.contentType) && a.sizeBytes <= MAX_EVIDENCE_JSON_BYTES
      );
      for (const cand of candidates) {
        const loaded = await artifacts.getArtifactContent(ctx, cand.id);
        if (!loaded) continue;
        const text =
          loaded.text !== undefined
            ? loaded.text
            : new TextDecoder('utf-8', { fatal: false }).decode(loaded.content);
        try {
          const parsed = JSON.parse(text) as Record<string, unknown>;
          if (parsed && typeof parsed === 'object' && parsed.passed === true) return true;
        } catch {
          // Malformed JSON never counts as trusted evidence.
        }
      }
      return false;
    };

    const isApprovedAction = async (ctx: RuntimeContext, proposal: ActionAuthorizeInput): Promise<boolean> => {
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

    const reversibilityPort: ReversibilityPort = {
      async upsertPolicy(ctx: RuntimeContext, rawInput: UpsertReversibilityPolicyInput): Promise<ReversibilityPolicyRecord> {
        const input = validatePolicyInput(rawInput);
        const store = handles.storeFor(ctx);
        for (let attempt = 1; ; attempt++) {
          const existing = await store.get<ReversibilityPolicyRecord>(COLLECTION, input.name);
          const now = ctx.nowIso();
          const record: ReversibilityPolicyRecord = {
            id: existing?.data.id ?? input.name,
            name: input.name,
            tenantId: ctx.tenantId,
            active: input.active ?? existing?.data.active ?? true,
            ...(input.defaultTierByEffect !== undefined ? { defaultTierByEffect: input.defaultTierByEffect } : {}),
            rules: input.rules,
            ...(input.labelTierMap !== undefined ? { labelTierMap: input.labelTierMap } : {}),
            ...(input.unknownLabelTier !== undefined ? { unknownLabelTier: input.unknownLabelTier } : {}),
            ...(input.requireTrustedEvidenceTiers !== undefined
              ? { requireTrustedEvidenceTiers: input.requireTrustedEvidenceTiers }
              : {}),
            ...(input.requiredTraceToolsForCleanup !== undefined
              ? { requiredTraceToolsForCleanup: input.requiredTraceToolsForCleanup }
              : {}),
            createdAt: existing?.data.createdAt ?? now,
            updatedAt: now,
          };
          try {
            await store.commit({
              writes: [
                {
                  kind: 'put',
                  collection: COLLECTION,
                  id: input.name,
                  data: record as unknown as Record<string, unknown>,
                  expectedVersion: existing?.version ?? 0,
                },
              ],
            });
            return record;
          } catch (err) {
            if (!isCasConflict(err) || attempt >= MAX_CAS_ATTEMPTS) throw err;
          }
        }
      },

      async getPolicy(ctx: RuntimeContext, name: string): Promise<ReversibilityPolicyRecord | undefined> {
        const doc = await handles.storeFor(ctx).get<ReversibilityPolicyRecord>(COLLECTION, name.trim());
        return doc?.data;
      },

      async listPolicies(
        ctx: RuntimeContext,
        filter?: { readonly activeOnly?: boolean }
      ): Promise<readonly ReversibilityPolicyRecord[]> {
        const store = handles.storeFor(ctx);
        const docs = filter?.activeOnly
          ? await store.query<ReversibilityPolicyRecord>(COLLECTION, { index: 'by_active', values: [true] })
          : await store.query<ReversibilityPolicyRecord>(COLLECTION, { index: 'by_tenant', values: [ctx.tenantId] });
        return docs.map((d) => d.data).sort((a, b) => compareText(a.name, b.name));
      },

      async setPolicyActive(ctx: RuntimeContext, name: string, active: boolean): Promise<ReversibilityPolicyRecord> {
        const store = handles.storeFor(ctx);
        for (let attempt = 1; ; attempt++) {
          const doc = await store.get<ReversibilityPolicyRecord>(COLLECTION, name.trim());
          if (!doc) throw new Error(`Reversibility policy "${name}" was not found.`);
          const next: ReversibilityPolicyRecord = {
            ...doc.data,
            active,
            updatedAt: ctx.nowIso(),
          };
          try {
            await store.commit({
              writes: [
                {
                  kind: 'put',
                  collection: COLLECTION,
                  id: doc.id,
                  data: next as unknown as Record<string, unknown>,
                  expectedVersion: doc.version,
                },
              ],
            });
            return next;
          } catch (err) {
            if (!isCasConflict(err) || attempt >= MAX_CAS_ATTEMPTS) throw err;
          }
        }
      },

      async evaluateAction(ctx: RuntimeContext, input: EvaluateReversibilityInput): Promise<ReversibilityEvaluation> {
        const policies = await loadActivePolicies(ctx, handles.storeFor(ctx));
        const { paths } = await collectMutatedPathsAndDigests(ctx, input.args, input.mutatedPaths);
        return evaluateWithPolicies(policies, input, paths);
      },
    };

    return {
      ports: {
        [REVERSIBILITY_PORT]: reversibilityPort,
      },
      guards: {
        'undo-tier-gate': async ({ ctx, store }, input: ActionAuthorizeInput | TaskCompleteInput) => {
          const policies = await loadActivePolicies(ctx, store);
          if (policies.length === 0) return { decision: 'abstain' };

          // Task completion path
          if (!('toolName' in input && 'effect' in input)) {
            if (!enforceOnTaskComplete) return { decision: 'abstain' };
            const completeInput = input as TaskCompleteInput;
            const requiresEvidence = policies.some(
              (p) => p.requireTrustedEvidenceTiers && p.requireTrustedEvidenceTiers.length > 0
            );
            if (!requiresEvidence) return { decision: 'abstain' };
            const ok = await hasPassingTrustedEvidence(ctx, completeInput.taskId);
            if (!ok) {
              return {
                decision: 'deny',
                code: CODE_UNDO_TIER_EVIDENCE_REQUIRED,
                reason: `Task "${completeInput.taskId}" requires a trusted JSON evidence artifact with passed=true under active reversibility policy.`,
              };
            }
            return { decision: 'abstain' };
          }

          // Action authorization path
          const proposal = input as ActionAuthorizeInput;
          if (proposal.effect === 'read') return { decision: 'abstain' };

          const { paths, digests } = await collectMutatedPathsAndDigests(ctx, proposal.args);
          const evaluation = evaluateWithPolicies(policies, {
            toolName: proposal.toolName,
            effect: proposal.effect,
            args: proposal.args,
            mutatedPaths: paths,
          }, paths);

          const evaluatedEvent = {
            type: EVENT_REVERSIBILITY_EVALUATED,
            source: REVERSIBILITY_GATE_KIT.id,
            traceId: ctx.traceId,
            payload: {
              toolName: proposal.toolName,
              effect: proposal.effect,
              baseTier: evaluation.baseTier,
              effectiveTier: evaluation.effectiveTier,
              matchedRuleIds: evaluation.matchedRuleIds,
              policyNames: evaluation.policyNames,
            } satisfies ReversibilityEvaluatedPayload,
          };

          // Tier-01 Deterministic Evidence check (when configured for this effectiveTier)
          const needsEvidence = policies.some(
            (p) => p.requireTrustedEvidenceTiers?.includes(evaluation.effectiveTier) === true
          );
          if (needsEvidence && ctx.taskId !== undefined && handles.getPort<ArtifactsPort>(ARTIFACTS_PORT)) {
            const ok = await hasPassingTrustedEvidence(ctx, ctx.taskId);
            if (!ok) {
              return {
                decision: 'deny',
                code: CODE_UNDO_TIER_EVIDENCE_REQUIRED,
                reason: `Action "${proposal.toolName}" (tier ${evaluation.effectiveTier}) requires a trusted JSON evidence artifact with passed=true.`,
              };
            }
          }

          if (evaluation.effectiveTier === 'one_click') {
            return { decision: 'abstain', commitEvents: [evaluatedEvent] };
          }

          if (evaluation.effectiveTier === 'cleanup') {
            // Tier-02 Trace check
            const requiredTraceTools = [
              ...new Set(policies.flatMap((p) => p.requiredTraceToolsForCleanup ?? [])),
            ];
            if (requiredTraceTools.length > 0 && ctx.taskId !== undefined) {
              const tasks = handles.requirePort<TasksPort>(TASKS_PORT);
              const run = await tasks.getLatestRunForTask(ctx, ctx.taskId);
              const okTools = new Set(
                (run?.checkpoint.observations ?? []).filter((o) => o.status === 'ok').map((o) => o.toolName)
              );
              const missing = requiredTraceTools.filter((t) => !okTools.has(t));
              if (missing.length > 0) {
                return {
                  decision: 'deny',
                  code: CODE_UNDO_TIER_TRACE_REQUIRED,
                  reason: `Action "${proposal.toolName}" (tier cleanup) requires ok trace observation(s) of: ${missing.join(', ')}.`,
                };
              }
            }
            // Tier-03 Independent Review check
            const review = handles.getPort<ReviewPort>(REVIEW_PORT);
            if (review) {
              const bindingHash = computeReviewBindingHash({
                subjectKind: 'action',
                subjectId: proposal.toolName,
                artifactDigests: digests,
                argsHash: sha256Hex(stableJson(proposal.args ?? {})),
              });
              const rev = await review.getLatestForBinding(ctx, bindingHash);
              if (rev?.status !== 'approved') {
                return {
                  decision: 'deny',
                  code: CODE_UNDO_TIER_REVIEW_REQUIRED,
                  reason: `Action "${proposal.toolName}" (tier cleanup) requires an approved independent review (binding ${bindingHash.slice(0, 12)}).`,
                };
              }
            }
            return { decision: 'abstain', commitEvents: [evaluatedEvent] };
          }

          // Tier: `no_undo` -> require explicit human approval (wakeable via W0.5 even on execute tools!)
          if (await isApprovedAction(ctx, proposal)) {
            return { decision: 'abstain', commitEvents: [evaluatedEvent] };
          }
          return {
            decision: 'require_approval',
            code: CODE_UNDO_TIER_NO_UNDO,
            reason: `Action "${proposal.toolName}" classified as no_undo (rules: ${evaluation.matchedRuleIds.join(', ') || 'default'}) and requires explicit human approval.`,
          };
        },
      },
    };
  },
};

export function createReversibilityGateKit(): KitDefinition {
  return reversibilityGateKit;
}

export default reversibilityGateKit;
