import {
  CONTEXT_KIND_EXTERNAL_DOC,
  CONTEXT_KIND_TOOL_OUTPUT,
  EXECUTOR_POINTS,
  TRUSTED_CONTEXT_SOURCES,
  toolContextSource,
  type ContextBuildInput,
} from '@neusym/contract-executor';
import {
  findUntrustedEnvelopeContent,
  TASK_TRUSTED_ENVELOPE_CONTEXT_KIND,
  TASKS_CONTRACT,
  TASKS_PORT,
  type TasksPort,
} from '@neusym/contract-tasks';
import {
  TOOLS_CONTRACT,
  TOOLS_POINTS,
  TOOLS_PORT,
  findDisallowedDeclassifiedContent,
  findUnsafeDeclassificationSchema,
  type ActionAuthorizeInput,
  type ToolInvocationResult,
  type ToolsPort,
} from '@neusym/contract-tools';
import { validateJsonValue, type ContextItem, type KitDefinition, type KitManifest } from '@neusym/sdk';
import kitJson from '../kit.json' with { type: 'json' };

export const INJECTION_GUARD_KIT: KitManifest = kitJson as KitManifest;

const TRUSTED_SOURCES: ReadonlySet<string> = new Set(TRUSTED_CONTEXT_SOURCES);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Whether `item` is the gateway's own result for the one tool call the executor is filtering.
 * Only the runner of `context.build` sets `input.toolResult`; a producer cannot, so a context item
 * that merely calls itself `tool_output` (from a trigger, or handed to `createTask`) is not one.
 */
function isGatewayResult(input: ContextBuildInput | undefined, item: ContextItem): boolean {
  const toolResult = input?.toolResult;
  return (
    toolResult !== undefined &&
    item.kind === CONTEXT_KIND_TOOL_OUTPUT &&
    item.id === toolResult.callId &&
    item.source === toolContextSource(toolResult.toolName)
  );
}

/**
 * Independently verifies a gateway tool output claiming `declassified: true`.
 * If `tools@1` is bound, re-checks that the tool is `effect: 'read'`, declares a safe bounded
 * `declassifies.outputSchema`, and that `result.data` still satisfies schema and content bounds.
 */
function isVerifiedDeclassifiedResult(
  allowDeclassifiedOutputs: boolean,
  tools: ToolsPort | undefined,
  toolName: string,
  content: unknown
): boolean {
  if (!allowDeclassifiedOutputs || !isPlainObject(content)) return false;
  const result = content as Partial<ToolInvocationResult>;
  if (result.status !== 'ok' || result.untrusted !== false || result.declassified !== true) return false;
  if (!isPlainObject(result.data)) return false;
  if (tools) {
    const desc = tools.getTool(toolName);
    if (!desc || desc.effect !== 'read' || !desc.declassifies) return false;
    if (findUnsafeDeclassificationSchema(desc.declassifies.outputSchema).length > 0) return false;
    if (validateJsonValue(desc.declassifies.outputSchema, result.data).length > 0) return false;
    if (findDisallowedDeclassifiedContent(result.data).length > 0) return false;
  }
  return true;
}

export const injectionGuardKit: KitDefinition = {
  manifest: INJECTION_GUARD_KIT,
  contracts: {
    ports: [TASKS_CONTRACT, TOOLS_CONTRACT],
    points: [...EXECUTOR_POINTS, ...TOOLS_POINTS],
  },
  create(handles, config) {
    const blockTaintedWrites = config.blockTaintedWrites as boolean;
    const allowDeclassifiedOutputs = (config.allowDeclassifiedOutputs as boolean | undefined) ?? true;
    const taintedDraftAllowlist = new Set<string>(
      (config.taintedDraftAllowlist as readonly string[] | undefined) ?? []
    );

    return {
      filters: {
        'taint-external-text': (_ctx, input: ContextBuildInput | undefined, items: readonly ContextItem[]) => {
          const tools = handles.getPort<ToolsPort>(TOOLS_PORT);
          return items.map((item) => {
            const fromGateway = isGatewayResult(input, item);
            const claimsDeclassified =
              fromGateway && isPlainObject(item.content) && item.content.declassified === true;
            if (claimsDeclassified) {
              const verified = isVerifiedDeclassifiedResult(
                allowDeclassifiedOutputs,
                tools,
                input!.toolResult!.toolName,
                item.content
              );
              return verified ? { ...item, tainted: false } : { ...item, tainted: true };
            }
            // A closed event envelope (ids, types, times, codes a trigger or route stamped) cannot
            // carry instructions: it stays clean when its content passes the envelope check again
            // here, whoever produced it. One that fails the check is tainted (fail closed).
            if (!fromGateway && item.kind === TASK_TRUSTED_ENVELOPE_CONTEXT_KIND && item.tainted !== true) {
              return findUntrustedEnvelopeContent(item.content).length === 0 ? item : { ...item, tainted: true };
            }
            // A tool result carries the gateway's verdict (`tainted` unless the connector declared its
            // payload trusted); marking every tool result would taint a run on its first read and block
            // every later write. Everything else is untrusted unless it comes from a trusted source.
            const isUntrusted =
              item.tainted === true ||
              item.kind === CONTEXT_KIND_EXTERNAL_DOC ||
              (!fromGateway && !TRUSTED_SOURCES.has(item.source));
            return isUntrusted ? { ...item, tainted: true } : item;
          });
        },
      },
      guards: {
        'taint-write-guard': async ({ ctx }, proposal: ActionAuthorizeInput) => {
          if (!blockTaintedWrites || proposal.effect === 'read') {
            return { decision: 'abstain' };
          }
          let tainted = proposal.tainted === true;
          if (!tainted && ctx.runId !== undefined) {
            // Cross-check the persisted run checkpoint so a caller omitting `proposal.tainted`
            // cannot bypass taint protection once a run has ingested untrusted data.
            const tasks = handles.getPort<TasksPort>(TASKS_PORT);
            if (tasks) {
              const run = await tasks.getRun(ctx, ctx.runId);
              if (run?.checkpoint.tainted === true) tainted = true;
            }
          }
          if (tainted) {
            // Hard invariant: execute and commit tools are NEVER allowlisted on taint.
            if (proposal.effect === 'draft' && taintedDraftAllowlist.has(proposal.toolName)) {
              return { decision: 'abstain' };
            }
            return {
              decision: 'deny',
              code: 'TAINTED_WRITE_BLOCKED',
              reason: `Write/side-effect action "${proposal.toolName}" blocked because context is tainted by untrusted external data.`,
            };
          }
          return { decision: 'abstain' };
        },
      },
    };
  },
};

export function createInjectionGuardKit(): KitDefinition {
  return injectionGuardKit;
}

export default injectionGuardKit;
