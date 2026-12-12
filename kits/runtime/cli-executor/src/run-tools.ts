import type { CliRunToolResult, CliRunTools } from '@neusym/contract-cli-harness';
import { CODE_TOOL_WAIT_UNSUPPORTED, TOOLS_PORT, type ToolDescriptor, type ToolsPort } from '@neusym/contract-tools';
import type { CliRun } from './cli-run.js';
import { CODE_RUN_TOOL_NOT_OFFERED, CODE_RUN_TOOL_WAIT_UNSUPPORTED, CODE_RUN_TOOLS_RUN_STOPPING } from './constants.js';

/** Effects a run tool may have: it reads, or writes a draft (a note, a contract, the ledger). */
const RUN_TOOL_EFFECTS: ReadonlySet<string> = new Set(['read', 'draft']);

/**
 * The platform tools this run offers its CLI agent (`runTools` config): the configured tools that are
 * registered, have a `read` or `draft` effect, and are in the pinned agent definition's
 * `toolAllowlist` when it has one. Undefined when there are none.
 *
 * Every call acts as this run: `call` invokes `tools@1` with the run's own context (its tenant,
 * actor, task and run ids), never anything the agent sends, and as tainted, since a CLI run reads
 * files and tool output from its start. The gateway's guards (taint, grants, budget, kill switch)
 * decide each call as for a harness agent. A call that would wait on a signal (an approval, another
 * task) is refused: a CLI session cannot be parked.
 */
export function buildRunTools(cliRun: CliRun, signal: AbortSignal): CliRunTools | undefined {
  const { rt, ctx, task, pinnedAgentDef } = cliRun;
  if (rt.runTools.length === 0) return undefined;
  const tools = rt.handles.getPort<ToolsPort>(TOOLS_PORT);
  if (tools === undefined) return undefined;
  const allowlist = pinnedAgentDef?.toolAllowlist;
  const offered = new Map<string, ToolDescriptor>();
  for (const name of rt.runTools) {
    if (allowlist !== undefined && !allowlist.includes(name)) continue;
    const desc = tools.getTool(name);
    if (desc !== undefined && RUN_TOOL_EFFECTS.has(desc.effect)) offered.set(name, desc);
  }
  if (offered.size === 0) return undefined;

  const refuse = (code: string, reason: string): CliRunToolResult => ({ isError: true, content: { code, reason } });
  return {
    tools: [...offered.values()].map((d) => ({
      name: d.name,
      description: d.description,
      inputSchema: d.inputSchema as unknown as Readonly<Record<string, unknown>>,
    })),
    async call(name, args) {
      if (!offered.has(name)) return refuse(CODE_RUN_TOOL_NOT_OFFERED, `Tool "${name}" is not offered to this run.`);
      if (signal.aborted) return refuse(CODE_RUN_TOOLS_RUN_STOPPING, 'The run is being stopped.');
      const res = await tools.invoke(ctx, {
        toolName: name,
        args,
        ...(task.goalId !== undefined ? { goalId: task.goalId } : {}),
        ...(task.scopeId !== undefined ? { scopeId: task.scopeId } : {}),
        tainted: true,
        callId: ctx.nextId('runtool'),
        // A tool that would park says so before acting (a review, a question for a person), so
        // nothing is started for a run that can never wait for it.
        noWait: true,
      });
      if (res.wait !== undefined || res.code === CODE_TOOL_WAIT_UNSUPPORTED) {
        return refuse(
          CODE_RUN_TOOL_WAIT_UNSUPPORTED,
          `Tool "${name}" would wait${res.wait !== undefined ? ` for "${res.wait.kind}"` : ''}, and a CLI run cannot wait. Finish your turn and say what you need instead.`
        );
      }
      if (res.status === 'ok') {
        return { isError: false, content: { ...(res.data ?? {}), ...(res.untrusted === true ? { untrusted: true } : {}) } };
      }
      return {
        isError: true,
        content: {
          status: res.status,
          ...(res.code !== undefined ? { code: res.code } : {}),
          ...(res.reason !== undefined ? { reason: res.reason } : {}),
        },
      };
    },
  };
}
