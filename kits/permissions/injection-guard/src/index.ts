import {
  CONTEXT_KIND_EXTERNAL_DOC,
  CONTEXT_KIND_TOOL_OUTPUT,
  EXECUTOR_POINTS,
  TRUSTED_CONTEXT_SOURCES,
  toolContextSource,
  type ContextBuildInput,
} from '@nsym/contract-executor';
import { TASKS_CONTRACT, TASKS_PORT, type TasksPort } from '@nsym/contract-tasks';
import { TOOLS_POINTS, type ActionAuthorizeInput } from '@nsym/contract-tools';
import type { ContextItem, KitDefinition, KitManifest } from '@nsym/sdk';
import kitJson from '../kit.json' with { type: 'json' };

export const INJECTION_GUARD_KIT: KitManifest = kitJson as KitManifest;

const TRUSTED_SOURCES: ReadonlySet<string> = new Set(TRUSTED_CONTEXT_SOURCES);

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

export const injectionGuardKit: KitDefinition = {
  manifest: INJECTION_GUARD_KIT,
  contracts: {
    ports: [TASKS_CONTRACT],
    points: [...EXECUTOR_POINTS, ...TOOLS_POINTS],
  },
  create(handles, config) {
    const blockTaintedWrites = config.blockTaintedWrites as boolean;

    return {
      filters: {
        'taint-external-text': (_ctx, input: ContextBuildInput | undefined, items: readonly ContextItem[]) =>
          items.map((item) => {
            // A tool result carries the gateway's verdict (`tainted` unless the connector declared its
            // payload trusted); marking every tool result would taint a run on its first read and block
            // every later write. Everything else is untrusted unless it comes from a trusted source.
            const isUntrusted =
              item.tainted === true ||
              item.kind === CONTEXT_KIND_EXTERNAL_DOC ||
              (!isGatewayResult(input, item) && !TRUSTED_SOURCES.has(item.source));
            return isUntrusted ? { ...item, tainted: true } : item;
          }),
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
