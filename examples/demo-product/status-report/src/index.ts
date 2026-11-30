import { EXECUTOR_POINTS } from '@neusym/contract-executor';
import { TASKS_CONTRACT, TASKS_POINTS, TASKS_PORT, type TaskCompleteInput, type TasksPort } from '@neusym/contract-tasks';
import type { GuardVote, KitDefinition, KitManifest } from '@neusym/sdk';
import kitJson from '../kit.json' with { type: 'json' };

const denied = (code: string, reason: string): GuardVote => ({ decision: 'deny', code, reason });
const instructions = 'For "Inspect <itemId>", call demo_inspect for that item. Reply with exactly "<itemId> is <status>." using the returned status.';

function reportedStatus(input: TaskCompleteInput, itemId: string): string | undefined {
  let status: string | undefined;
  if (input.output !== undefined && input.output !== '') {
    const match = /^([A-Za-z0-9_-]+) is ([a-z][a-z0-9_-]*)\.$/.exec(input.output.trim());
    if (!match || match[1] !== itemId) return undefined;
    status = match[2];
  }
  if (input.structuredOutput !== undefined) {
    const value = input.structuredOutput;
    if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
    const record = value as Record<string, unknown>;
    if (Object.keys(record).length !== 2 || record.itemId !== itemId ||
        typeof record.status !== 'string' || !/^[a-z][a-z0-9_-]*$/.test(record.status)) return undefined;
    if (status !== undefined && status !== record.status) return undefined;
    status = record.status;
  }
  return status;
}

const statusReport: KitDefinition = {
  manifest: kitJson as KitManifest,
  contracts: { ports: [TASKS_CONTRACT], points: [...TASKS_POINTS, ...EXECUTOR_POINTS] },
  create(handles, config) {
    const maxAgeMs = config.maxEvidenceAgeMs as number;
    return {
      collectors: {
        'report-instructions': (ctx) => [{
          id: 'status-report:instructions', source: 'system', kind: 'instructions',
          tenantId: ctx.tenantId, content: instructions,
        }],
      },
      guards: {
        'verify-status': async ({ ctx }, input: TaskCompleteInput) => {
          const tasks = handles.requirePort<TasksPort>(TASKS_PORT);
          const task = await tasks.getTask(ctx, input.taskId);
          const itemId = task && /^Inspect ([A-Za-z0-9][A-Za-z0-9_-]*)$/i.exec(task.prompt.trim())?.[1];
          if (!task || !itemId) return denied('STATUS_REQUEST_INVALID', 'Use Inspect followed by one item ID.');
          const status = reportedStatus(input, itemId);
          if (!status) return denied('STATUS_REPORT_INVALID', 'The answer must report exactly one status for the requested item.');

          const run = task.activeRunId ? await tasks.getRun(ctx, task.activeRunId) : undefined;
          const observations = run?.checkpoint.observations ?? [];
          const inspection = observations.filter((o) => o.toolName === 'demo_inspect').at(-1);
          if (run?.taskId !== task.id || !inspection?.evidence || inspection.untrusted || inspection.status !== 'ok' ||
              !input.evidenceIds.includes(inspection.id) || observations.filter((o) => o.id === inspection.id).length !== 1) {
            return denied('STATUS_UNVERIFIED', 'A cited, trusted inspection from this run is required.');
          }
          const age = inspection.fetchedAtMs === undefined ? NaN : ctx.nowMs() - inspection.fetchedAtMs;
          if (!Number.isFinite(age) || age < 0 || age > maxAgeMs) {
            return denied('STATUS_UNVERIFIED', 'The inspection is outside the permitted freshness window.');
          }
          if (inspection.evidence.itemId !== itemId || inspection.evidence.status !== status) {
            return denied('STATUS_CONTRADICTED', 'The item or status differs from the latest inspection.');
          }
          return { decision: 'abstain' };
        },
      },
    };
  },
};

export default statusReport;
