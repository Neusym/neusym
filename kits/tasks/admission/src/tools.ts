import {
  ADMISSION_SUBMIT_TOOL,
  CODE_ADMISSION_INPUT_FORBIDDEN,
  type AdmissionPort,
  type SubmitAdmissionInput,
} from '@neusym/contract-admission';
import { TOOLS_PORT, type ToolsPort } from '@neusym/contract-tools';
import { codedError } from './validation.js';
import type { AdmissionRuntime } from './types.js';

/**
 * `admission.submit`: submits work from a procedure step. What work starts, and how, is trusted
 * code's choice, so the tool takes a call only when no model chose it (`modelFree`) and its context
 * is clean: an agent proposes work in its structured output, and a trusted step submits it. Its result
 * is closed: the admission id, its status and, when refused, the code.
 */
export function registerAdmissionTools(rt: AdmissionRuntime, port: AdmissionPort): void {
  const tools = rt.handles.getPort<ToolsPort>(TOOLS_PORT);
  if (!tools || tools.getTool(ADMISSION_SUBMIT_TOOL)) return;
  tools.registerTool({
    name: ADMISSION_SUBMIT_TOOL,
    description:
      'Submit a piece of work to the admission queue under a key, in a group, from a source: it starts when there is room. Only from a procedure step (a call no model chose) with clean context.',
    effect: 'draft',
    inputSchema: {
      type: 'object',
      required: ['key', 'group', 'source', 'start'],
      additionalProperties: false,
      properties: {
        key: { type: 'string', minLength: 1 },
        group: { type: 'string', minLength: 1 },
        source: { type: 'string', minLength: 1 },
        parentId: { type: 'string', minLength: 1 },
        priority: { type: 'integer', minimum: 0, maximum: 100 },
        title: { type: 'string' },
        description: { type: 'string' },
        start: { type: 'object' },
      },
    },
    async execute(args, env) {
      if ((env.ctx.mode ?? 'live') !== 'live') return { untrusted: false, data: { status: 'skipped' } };
      if (env.modelFree !== true || env.tainted === true) {
        throw codedError(
          CODE_ADMISSION_INPUT_FORBIDDEN,
          env.modelFree !== true
            ? `${ADMISSION_SUBMIT_TOOL} is taken only from a call no model chose (a procedure step).`
            : `${ADMISSION_SUBMIT_TOOL} is not taken from a call made from tainted context.`
        );
      }
      const rec = await port.submit(env.ctx, args as unknown as SubmitAdmissionInput);
      return {
        untrusted: false,
        data: {
          admissionId: rec.id,
          status: rec.status,
          ...(rec.code !== undefined ? { code: rec.code } : {}),
          ...(rec.goalId !== undefined ? { goalId: rec.goalId } : {}),
          ...(rec.planId !== undefined ? { planId: rec.planId } : {}),
          ...(rec.taskId !== undefined ? { taskId: rec.taskId } : {}),
        },
      };
    },
  });
}
