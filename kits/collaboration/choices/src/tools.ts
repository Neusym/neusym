import {
  CHOICE_REQUEST_TOOL,
  CHOICE_SIGNAL_KIND,
  CODE_CHOICE_INPUT_FORBIDDEN,
  type ChoiceOption,
  type ChoiceRecord,
  type ChoicesPort,
} from '@neusym/contract-choices';
import { CODE_TOOL_WAIT_UNSUPPORTED, TOOLS_PORT, type ToolsPort } from '@neusym/contract-tools';
import type { ChoicesRuntime } from './types.js';
import { codedError } from './validation.js';

/**
 * The tool's answer: while pending, the request id and a wait on its signal; once settled, a closed
 * summary (status, chosen option id, whether the default was taken, who answered). Never a label, a
 * description or the answer's note, so a clean caller can act on the option id.
 */
function formatChoiceToolResult(choice: ChoiceRecord) {
  if (choice.status === 'pending') {
    return {
      untrusted: false,
      data: { choiceId: choice.id, status: choice.status },
      wait: { kind: CHOICE_SIGNAL_KIND, ref: choice.id },
    };
  }
  return {
    untrusted: false,
    data: {
      choiceId: choice.id,
      status: choice.status,
      ...(choice.chosenOptionId !== undefined ? { optionId: choice.chosenOptionId } : {}),
      usedDefault: choice.usedDefault === true,
      ...(choice.answeredBy !== undefined ? { answeredBy: choice.answeredBy } : {}),
    },
  };
}

export function registerChoiceTools(rt: ChoicesRuntime, choices: ChoicesPort): void {
  const tools = rt.handles.getPort<ToolsPort>(TOOLS_PORT);
  if (!tools || tools.getTool(CHOICE_REQUEST_TOOL)) return;
  tools.registerTool({
    name: CHOICE_REQUEST_TOOL,
    description:
      'Ask an actor to pick one of 2 to 8 options ({ id, label, description? }), naming the one you recommend; waits until it is answered and returns the chosen option id. The question and options are shown to whoever answers.',
    effect: 'draft',
    inputSchema: {
      type: 'object',
      required: ['question', 'options', 'recommendedOptionId'],
      additionalProperties: false,
      properties: {
        question: { type: 'string', minLength: 1 },
        options: { type: 'array' },
        recommendedOptionId: { type: 'string', minLength: 1 },
        defaultOptionId: { type: 'string', minLength: 1 },
        waitMs: { type: 'integer', minimum: 1 },
        allowedRoles: { type: 'array' },
      },
    },
    async execute(args, env) {
      if ((env.ctx.mode ?? 'live') !== 'live') {
        return { untrusted: false, data: { status: 'skipped' } };
      }
      // A caller that cannot be parked would never see the answer: ask nobody for it.
      if (env.noWait === true) {
        throw codedError(CODE_TOOL_WAIT_UNSUPPORTED, 'choice.request waits for the answer; this caller cannot wait.');
      }
      // Trusted code (a call no model chose, from clean context) may name who answers, a default and a
      // wait; an agent may not: a default after a short wait would let it answer its own question.
      const trusted = env.modelFree === true && env.tainted !== true;
      const trustedOnly = (['defaultOptionId', 'waitMs', 'allowedRoles'] as const).filter((f) => args[f] !== undefined);
      if (!trusted && trustedOnly.length > 0) {
        throw codedError(
          CODE_CHOICE_INPUT_FORBIDDEN,
          `${trustedOnly.join(', ')} is taken only from a call no model chose (a procedure step), made from clean context.`
        );
      }
      // A woken caller calls again with the same run and call id: return its request, never a second.
      if (env.callId !== undefined && env.ctx.runId !== undefined && env.ctx.taskId !== undefined) {
        const existing = (await choices.listChoices(env.ctx, { taskId: env.ctx.taskId })).find(
          (c) => c.callId === env.callId && c.runId === env.ctx.runId
        );
        if (existing) return formatChoiceToolResult(existing);
      }
      const created = await choices.requestChoice(env.ctx, {
        question: args.question as string,
        options: args.options as readonly ChoiceOption[],
        recommendedOptionId: args.recommendedOptionId as string,
        ...(args.defaultOptionId !== undefined ? { defaultOptionId: args.defaultOptionId as string } : {}),
        ...(args.waitMs !== undefined ? { waitMs: args.waitMs as number } : {}),
        ...(args.allowedRoles !== undefined ? { allowedRoles: args.allowedRoles as readonly string[] } : {}),
        authorKind: trusted ? 'system' : 'agent',
        ...(env.callId !== undefined ? { callId: env.callId } : {}),
      });
      return formatChoiceToolResult(created);
    },
  });
}
