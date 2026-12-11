import {
  CODE_REVERSIBILITY_UNKNOWN_TOOL,
  REVERSIBILITY_EVALUATE_TOOL,
  type ReversibilityPort,
} from '@neusym/contract-reversibility';
import { TOOLS_PORT, type ToolsPort } from '@neusym/contract-tools';
import type { ReversibilityGateRuntime } from './types.js';

/**
 * Registers `reversibility.evaluate` on `tools@1`. It answers with what the gate would hold the call
 * to: the tier from `evaluateAction` (the gate's own classification, with the policies that govern
 * that tool), and whether any policy governs it at all (the gate abstains for reads and for calls no
 * active policy applies to). It echoes nothing the caller sent: tiers, rule ids and policy names come
 * from the operator's policies, so the result is trusted.
 */
export function registerReversibilityTools(rt: ReversibilityGateRuntime, port: ReversibilityPort): void {
  const tools = rt.handles.getPort<ToolsPort>(TOOLS_PORT);
  if (!tools || tools.getTool(REVERSIBILITY_EVALUATE_TOOL)) return;
  tools.registerTool({
    name: REVERSIBILITY_EVALUATE_TOOL,
    description:
      'Report the undo tier (one_click, cleanup or no_undo) the reversibility gate would give a call to a tool with these arguments, and whether any policy governs it.',
    effect: 'read',
    parallelSafe: true,
    dataContract: { evidenceFields: ['effectiveTier', 'baseTier', 'governed'] },
    inputSchema: {
      type: 'object',
      required: ['toolName'],
      additionalProperties: false,
      properties: {
        toolName: { type: 'string', minLength: 1 },
        args: { type: 'object' },
      },
    },
    async execute(args, env) {
      const toolName = args.toolName as string;
      const target = tools.getTool(toolName);
      if (!target) {
        throw Object.assign(new Error(`Tool "${toolName}" is not registered, so its effect and tier are unknown.`), {
          code: CODE_REVERSIBILITY_UNKNOWN_TOOL,
        });
      }
      const callArgs = (args.args as Record<string, unknown> | undefined) ?? {};
      const evaluation = await port.evaluateAction(env.ctx, { toolName, effect: target.effect, args: callArgs });
      return {
        untrusted: false,
        data: {
          effectiveTier: evaluation.effectiveTier,
          baseTier: evaluation.baseTier,
          governed: target.effect !== 'read' && evaluation.policyNames.length > 0,
          matchedRuleIds: [...evaluation.matchedRuleIds],
          policyNames: [...evaluation.policyNames],
        },
      };
    },
  });
}
