import {
  CODE_READER_FAILED,
  CODE_READER_OUTPUT_INVALID,
  DELEGATION_SIGNAL_KIND,
  type DelegationPort,
  type DelegationRecord,
} from '@neusym/contract-delegation';
import {
  findDisallowedDeclassifiedContent,
  TOOLS_PORT,
  type ToolInputSchema,
  type ToolRawResult,
  type ToolsPort,
} from '@neusym/contract-tools';
import { validateJsonValue } from '@neusym/sdk';
import { codedError, renderExtractorPrompt } from './helpers.js';
import type { DelegationRuntime, ExtractorSpec } from './types.js';

/**
 * Registers each `extractors` entry as a read tool (the Reader/Actor pattern built in). A call
 * delegates to an isolated reader: a child task that runs with the extractor's `outputSchema`,
 * whose non-read calls are all refused (`isolated-reader` guard), and which may read untrusted
 * content (its own run is tainted). The calling run waits on it like `delegation.delegate`; the
 * same call made again once it finished answers with the reader's structured output. That output
 * is checked here against the schema and content rules, and the tool declares the schema as its
 * `declassifies` policy: with the tool in tool-gateway's `declassificationAllowlist`, output that
 * passes reaches the clean caller declassified, and the caller's run stays clean.
 */
export function registerExtractorTools(rt: DelegationRuntime, delegationPort: DelegationPort): void {
  const tools = rt.handles.getPort<ToolsPort>(TOOLS_PORT);
  if (!tools) return;
  for (const spec of rt.extractors) {
    tools.registerTool({
      name: spec.name,
      description: spec.description,
      effect: 'read',
      inputSchema: spec.inputSchema as unknown as ToolInputSchema,
      declassifies: { outputSchema: spec.outputSchema },
      async execute(args, env): Promise<ToolRawResult> {
        if ((env.ctx.mode ?? 'live') !== 'live') {
          return { untrusted: true, data: { status: 'skipped', reason: 'Readers run only in live work.' } };
        }
        const parentTaskId = env.ctx.taskId;
        if (!parentTaskId) {
          throw codedError('PARENT_TASK_REQUIRED', `${spec.name} delegates to a reader, so it needs an active task context.`);
        }
        // The same call made again (after the wait) answers from its reader instead of starting one.
        if (env.callId !== undefined) {
          const existing = (await delegationPort.listForParent(env.ctx, parentTaskId)).find(
            (r) => r.callId === env.callId && r.parentRunId === env.ctx.runId
          );
          if (existing) return answer(spec, existing);
        }
        const res = await delegationPort.spawn(env.ctx, {
          parentTaskId,
          prompt: renderExtractorPrompt(spec.prompt, args),
          outputSchema: spec.outputSchema,
          isolatedReader: true,
          ...(spec.agentDefId !== undefined ? { agentDefId: spec.agentDefId } : {}),
          ...(spec.agentDefName !== undefined ? { agentDefName: spec.agentDefName } : {}),
          ...(env.ctx.runId !== undefined ? { parentRunId: env.ctx.runId } : {}),
          ...(env.callId !== undefined ? { callId: env.callId } : {}),
        });
        if (!res.admitted) {
          throw codedError(res.code, res.reason ?? `${spec.name} could not start its reader.`);
        }
        return answer(spec, res.delegation);
      },
    });
  }
}

/**
 * What an extractor call answers for its reader: a wait while it runs, its checked structured output
 * once it completed (untrusted until the gateway declassifies it), and a refusal otherwise.
 */
function answer(spec: ExtractorSpec, rec: DelegationRecord): ToolRawResult {
  if (rec.status === 'active') {
    return {
      untrusted: true,
      data: { status: 'waiting', delegationId: rec.id, childTaskId: rec.childTaskId },
      wait: { kind: DELEGATION_SIGNAL_KIND, ref: rec.id },
    };
  }
  if (rec.status !== 'completed') {
    throw codedError(
      CODE_READER_FAILED,
      `The reader of ${spec.name} ended without completing${rec.haltCode !== undefined ? ` (${rec.haltCode})` : ''}.`
    );
  }
  const out = rec.structuredOutput;
  const issues =
    out !== null && typeof out === 'object' && !Array.isArray(out)
      ? [...validateJsonValue(spec.outputSchema, out), ...findDisallowedDeclassifiedContent(out)]
      : ['the reader returned no structured output'];
  if (issues.length > 0) {
    // Nothing the reader wrote reaches the caller when it does not fit: fail closed.
    throw codedError(CODE_READER_OUTPUT_INVALID, `The reader of ${spec.name} returned output its schema refuses: ${issues.join(' ')}`);
  }
  return { untrusted: true, data: out as Record<string, unknown> };
}
