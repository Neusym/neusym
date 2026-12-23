import {
  DIGITAL_TWIN_PORT,
  type DigitalTwinPort,
  type TwinTransitionOp,
} from '@neusym/contract-digital-twin';
import {
  CODE_UNDO_TIER_EVIDENCE_REQUIRED,
  CODE_UNDO_TIER_NO_UNDO,
  CODE_UNDO_TIER_REVIEW_REQUIRED,
  CODE_UNDO_TIER_TRACE_REQUIRED,
  CODE_UNDO_TIER_TWIN_VIOLATION,
  EVENT_REVERSIBILITY_EVALUATED,
  type ReversibilityEvaluatedPayload,
  type ReversibilityEvidenceScope,
  type ReversibilityPolicyRecord,
} from '@neusym/contract-reversibility';
import { computeReviewBindingHash, REVIEW_PORT, reviewGateReason, type ReviewPort } from '@neusym/contract-review';
import { TASKS_PORT, type TaskCompleteInput, type TasksPort } from '@neusym/contract-tasks';
import type { ActionAuthorizeInput } from '@neusym/contract-tools';
import { sha256Hex, stableJson, type KitInstance } from '@neusym/sdk';
import { REVERSIBILITY_GATE_KIT } from './constants.js';
import {
  collectMutatedPathsAndDigests,
  evaluateWithPolicies,
  hasPassingTrustedEvidence,
  isApprovedAction,
  loadActivePolicies,
  loadNamedEvidence,
  namedEvidenceCovers,
  unknownLabelNote,
} from './evaluation.js';
import { extractArchiveArtifactIds, extractEvidenceArtifactIds, policyAppliesTo, verifiedArchiveIds } from './rules.js';
import type { ReversibilityGateRuntime } from './types.js';

export function createReversibilityGuards(rt: ReversibilityGateRuntime): NonNullable<KitInstance['guards']> {
  const { handles, enforceOnTaskComplete } = rt;
  return {
    'undo-tier-gate': async ({ ctx, store }, input: ActionAuthorizeInput | TaskCompleteInput) => {
      const loaded = await loadActivePolicies(rt, ctx, store);
      // A policy that names its tools governs only calls to them, and never a task's completion.
      const isCall = 'toolName' in input && 'effect' in input;
      const policies = loaded.filter((p) =>
        isCall ? policyAppliesTo(p, (input as ActionAuthorizeInput).toolName) : p.appliesToTools === undefined
      );
      if (policies.length === 0) return { decision: 'abstain' };

      // Task completion path
      if (!isCall) {
        if (!enforceOnTaskComplete) return { decision: 'abstain' };
        const completeInput = input as TaskCompleteInput;
        // Only task-scoped policies: an archive-scoped policy's evidence is about the archives a call
        // applies, which a completion does not name, and it lives with the task that verified them.
        const requiresEvidence = policies.some(
          (p) =>
            (p.evidenceScope ?? 'task') === 'task' &&
            p.requireTrustedEvidenceTiers !== undefined &&
            p.requireTrustedEvidenceTiers.length > 0
        );
        if (!requiresEvidence) return { decision: 'abstain' };
        const ok = await hasPassingTrustedEvidence(rt, ctx, completeInput.taskId);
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

      // Optional Digital Twin pre-simulation check when candidate twinOperations are supplied
      const rawTwinOps = (proposal.args as Record<string, unknown> | undefined)?.twinOperations;
      if (Array.isArray(rawTwinOps) && rawTwinOps.length > 0) {
        const twin = handles.getPort<DigitalTwinPort>(DIGITAL_TWIN_PORT);
        if (twin) {
          const sim = await twin.simulateTransition(ctx, {
            operations: rawTwinOps as readonly TwinTransitionOp[],
          });
          if (!sim.valid) {
            return {
              decision: 'deny',
              code: CODE_UNDO_TIER_TWIN_VIOLATION,
              reason: `Action "${proposal.toolName}" failed digital-twin precheck (blastRadius=${sim.blastRadius}): ${sim.violations.map((v) => v.message).join('; ')}`,
            };
          }
        }
      }

      const { paths, digests, unreadable } = await collectMutatedPathsAndDigests(rt, ctx, proposal.args);
      // The archives the action applies: evidence and traces must be about these, not any others.
      const archiveIds = extractArchiveArtifactIds(proposal.args);
      const evaluation = evaluateWithPolicies(policies, {
        toolName: proposal.toolName,
        effect: proposal.effect,
        args: proposal.args,
        mutatedPaths: paths,
      }, paths, unreadable);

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

      // Evidence (tier 01) and traces (tier 02) are read where each policy says (`evidenceScope`):
      // the calling task's own artifacts and run, or the evidence artifacts the call names. Every
      // policy is a floor, so each one's requirement must hold under its own scope.
      const scopeOf = (p: ReversibilityPolicyRecord): ReversibilityEvidenceScope => p.evidenceScope ?? 'task';
      const evidenceIds = extractEvidenceArtifactIds(proposal.args);
      const named = policies.some((p) => scopeOf(p) === 'archive') ? await loadNamedEvidence(rt, ctx, evidenceIds) : [];
      const namedNote = (what: string): string =>
        archiveIds.length === 0
          ? `; an archive-scoped policy needs a call that applies an archive, and this one applies none`
          : `; named evidence (${evidenceIds.join(', ') || 'none'}) must be trusted ${what} naming each archive it applies (${archiveIds.join(', ')})`;

      // Tier-01 Deterministic Evidence check (when configured for this effectiveTier)
      const evidencePolicies = policies.filter(
        (p) => p.requireTrustedEvidenceTiers?.includes(evaluation.effectiveTier) === true
      );
      // Evidence is a task's artifact: a call outside any task, or a workspace without artifacts@1,
      // has none to show, so the tier that requires it is refused (as task.complete is).
      if (evidencePolicies.some((p) => scopeOf(p) === 'task')) {
        const ok = ctx.taskId !== undefined && (await hasPassingTrustedEvidence(rt, ctx, ctx.taskId, archiveIds));
        if (!ok) {
          return {
            decision: 'deny',
            code: CODE_UNDO_TIER_EVIDENCE_REQUIRED,
            reason:
              ctx.taskId === undefined
                ? `Action "${proposal.toolName}" (tier ${evaluation.effectiveTier}) requires a trusted JSON evidence artifact with passed=true, which is looked up per task; this call has no task.`
                : `Action "${proposal.toolName}" (tier ${evaluation.effectiveTier}) requires a trusted JSON evidence artifact with passed=true${archiveIds.length > 0 ? ` naming each archive it applies (${archiveIds.join(', ')})` : ''}.`,
          };
        }
      }
      for (const policy of evidencePolicies.filter((p) => scopeOf(p) === 'archive')) {
        const tools = policy.evidenceTools ?? [];
        const ok = namedEvidenceCovers(
          named,
          archiveIds,
          (e) => e.passed && e.producedByTool !== undefined && tools.includes(e.producedByTool)
        );
        if (!ok) {
          return {
            decision: 'deny',
            code: CODE_UNDO_TIER_EVIDENCE_REQUIRED,
            reason: `Action "${proposal.toolName}" (tier ${evaluation.effectiveTier}) requires passing evidence from ${tools.join(' or ')} under policy "${policy.name}"${namedNote('passed=true evidence from one of those tools')}.`,
          };
        }
      }

      if (evaluation.effectiveTier === 'one_click') {
        return { decision: 'abstain', commitEvents: [evaluatedEvent] };
      }

      if (evaluation.effectiveTier === 'cleanup') {
        // Tier-02 Trace check
        const requiredTraceTools = [
          ...new Set(policies.filter((p) => scopeOf(p) === 'task').flatMap((p) => p.requiredTraceToolsForCleanup ?? [])),
        ];
        // A trace is an observation of the task's latest run: a call outside any task has none.
        if (requiredTraceTools.length > 0) {
          const run =
            ctx.taskId !== undefined
              ? await handles.requirePort<TasksPort>(TASKS_PORT).getLatestRunForTask(ctx, ctx.taskId)
              : undefined;
          const okObservations = (run?.checkpoint.observations ?? []).filter((o) => o.status === 'ok');
          // With archives, each must have been checked by each required tool: the observation's
          // trusted evidence names it (`archiveArtifactId`), as sandbox.verify_archive reports it.
          const covers = (toolName: string, archiveId?: string): boolean =>
            okObservations.some(
              (o) => o.toolName === toolName && (archiveId === undefined || verifiedArchiveIds(o.evidence).has(archiveId))
            );
          const missing = requiredTraceTools.filter((t) =>
            archiveIds.length === 0 ? !covers(t) : archiveIds.some((id) => !covers(t, id))
          );
          if (missing.length > 0) {
            return {
              decision: 'deny',
              code: CODE_UNDO_TIER_TRACE_REQUIRED,
              reason: `Action "${proposal.toolName}" (tier cleanup) requires ok trace observation(s) of: ${missing.join(', ')}${archiveIds.length > 0 ? ` naming each archive it applies (${archiveIds.join(', ')})` : ''}${ctx.taskId === undefined ? ' in its task run; this call has no task' : ''}.`,
            };
          }
        }
        // Under an archive-scoped policy, a trace is a named evidence artifact the tool produced
        // (it is saved only for an ok result), naming each archive.
        const namedTraceTools = [
          ...new Set(policies.filter((p) => scopeOf(p) === 'archive').flatMap((p) => p.requiredTraceToolsForCleanup ?? [])),
        ];
        const missingNamed = namedTraceTools.filter(
          (t) => !namedEvidenceCovers(named, archiveIds, (e) => e.producedByTool === t)
        );
        if (missingNamed.length > 0) {
          return {
            decision: 'deny',
            code: CODE_UNDO_TIER_TRACE_REQUIRED,
            reason: `Action "${proposal.toolName}" (tier cleanup) requires evidence produced by: ${missingNamed.join(', ')}${namedNote('evidence produced by each of those tools')}.`,
          };
        }
        // Tier-03 Independent Review check
        const review = handles.getPort<ReviewPort>(REVIEW_PORT);
        if (!review && rt.requireReviewOnCleanupWhenUnbound) {
          // Nothing can review the action, so a person approves it instead: a cleanup-tier action
          // never passes unreviewed just because the review kit is not loaded.
          if (await isApprovedAction(rt, ctx, proposal, CODE_UNDO_TIER_REVIEW_REQUIRED)) {
            return { decision: 'abstain', commitEvents: [evaluatedEvent] };
          }
          return {
            decision: 'require_approval',
            code: CODE_UNDO_TIER_REVIEW_REQUIRED,
            reason: `Action "${proposal.toolName}" (tier cleanup) needs an independent review, and no ${REVIEW_PORT} provider is bound: it requires explicit human approval instead.`,
          };
        }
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
              reason: `${reviewGateReason(
                { kind: 'action', toolName: proposal.toolName },
                rev,
                '(tier cleanup) requires an approved independent review'
              )}${unknownLabelNote(policies, evaluation)}`,
            };
          }
        }
        return { decision: 'abstain', commitEvents: [evaluatedEvent] };
      }

      // Tier: `no_undo` -> require explicit human approval (the approval is wakeable, even on execute tools)
      if (await isApprovedAction(rt, ctx, proposal, CODE_UNDO_TIER_NO_UNDO)) {
        return { decision: 'abstain', commitEvents: [evaluatedEvent] };
      }
      return {
        decision: 'require_approval',
        code: CODE_UNDO_TIER_NO_UNDO,
        reason: `Action "${proposal.toolName}" classified as no_undo (rules: ${evaluation.matchedRuleIds.join(', ') || 'default'}${evaluation.unreadableArchiveIds ? `; unreadable archive(s): ${evaluation.unreadableArchiveIds.join(', ')}` : ''}) and requires explicit human approval.${unknownLabelNote(policies, evaluation)}`,
      };
    },
  };
}
