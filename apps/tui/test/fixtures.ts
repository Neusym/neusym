import type {
  AgentDefRow,
  ApprovalRow,
  OperationRow,
  PromptNoteRow,
  ProposalRow,
  RefinementRow,
  ReleaseRow,
  TaskRow,
} from '@neusym/lib-server-protocol';
import { initialModel, type Environment, type Model } from '../src/model.js';

export const NOW = Date.parse('2026-11-30T12:00:00Z');
const at = (msAgo: number) => new Date(NOW - msAgo).toISOString();

export const TASKS: readonly TaskRow[] = [
  { id: 'task_1', status: 'running', prompt: 'fix the login redirect loop', activeRunId: 'run_1', agentDefId: 'agt_1', scopeId: 'scope-a', createdAt: at(130_000), updatedAt: at(1000) },
  { id: 'task_2', status: 'running', prompt: 'add tests for the parser', activeRunId: 'run_2', createdAt: at(41_000), updatedAt: at(1000), procedureInput: { session: { workspace: '/work/web-app' } } },
  { id: 'task_3', status: 'waiting', prompt: 'migrate the database', activeRunId: 'run_3', createdAt: at(302_000), updatedAt: at(2000), waitingFor: { kind: 'approval', ref: 'apr_1' } },
  { id: 'task_4', status: 'queued', prompt: 'write the docs', createdAt: at(10_000), updatedAt: at(10_000) },
  { id: 'task_5', status: 'completed', prompt: 'summarize the incident', activeRunId: 'run_5', output: 'The outage lasted 12 minutes.', createdAt: at(3_600_000), updatedAt: at(3_000_000) },
  { id: 'task_6', status: 'failed', prompt: 'rotate the keys', activeRunId: 'run_6', haltCode: 'TOOL_FAILED', haltReason: 'vault refused', createdAt: at(7_200_000), updatedAt: at(7_000_000) },
];

export const APPROVALS: readonly ApprovalRow[] = [
  { id: 'apr_1', status: 'pending', toolName: 'db.migrate', args: { target: 'prod' }, taskId: 'task_3', targetStateHash: 'h1', requiredApprovers: 1, createdAt: at(120_000) },
  { id: 'apr_2', status: 'pending', toolName: 'deploy', args: { env: 'staging' }, requiredApprovers: 2, createdAt: at(60_000) },
];

export const OPERATIONS: readonly OperationRow[] = [{ opKey: 'op_9', status: 'UNKNOWN', toolName: 'payments.charge', errorMessage: 'timeout', createdAt: at(300_000) }];

export const RELEASES: readonly ReleaseRow[] = [
  { id: 'rel_1', name: 'triage', version: 3, state: 'active', updatedAt: at(86_400_000) },
  { id: 'rel_2', name: 'triage', version: 4, state: 'canary', canary: { currentStagePercent: 25, stageSamples: 12, stageFailures: 1 }, updatedAt: at(3_600_000) },
  { id: 'rel_3', name: 'triage', version: 2, state: 'draft', updatedAt: at(172_800_000) },
];

export const AGENT_DEFS: readonly AgentDefRow[] = [
  { id: 'agt_1', name: 'triage', version: 1, instructions: 'Sort tickets.' },
  { id: 'agt_2', name: 'triage', version: 2, instructions: 'Sort and label tickets.' },
  { id: 'agt_3', name: 'coder', version: 1, instructions: 'Write code.' },
];

export const ENVS: readonly Environment[] = [
  { name: 'web-app', workspace: '/work/web-app', agentDefId: 'agt_3', scopeId: 'scope-a' },
  { name: 'scratch', workspace: '/tmp/scratch', baseDir: 'src' },
];

export const REFINEMENTS: readonly RefinementRow[] = [
  {
    id: 'href_1',
    scope: 'session',
    sessionId: 'sess-alpha',
    layer: 'prompt_note',
    targetKey: 'retry-schema',
    status: 'applied',
    triggerKind: 'operator_explicit',
    triggerEvidence: {
      runIds: ['run_6'],
      defectIds: ['def_1'],
      reason: 'Validate payload schema before invoking external write tool',
    },
    noteId: 'pnote_1',
    afterRef: 'prompt_note:pnote_1@v1',
    createdAt: at(180_000),
    updatedAt: at(120_000),
    createdBy: 'ops-1',
  },
  {
    id: 'href_2',
    scope: 'global',
    layer: 'skill',
    targetKey: 'ops-runbook',
    status: 'reverted',
    triggerKind: 'defect_burst',
    triggerEvidence: {
      runIds: ['run_1', 'run_2'],
      defectIds: ['def_2'],
      reason: 'Repeated timeout defect on retry loop',
    },
    proposalId: 'prop_7',
    revertReason: 'superseded by manual fix',
    revertedBy: 'ops-1',
    createdAt: at(3_600_000),
    updatedAt: at(600_000),
  },
];

export const PROMPT_NOTES: readonly PromptNoteRow[] = [
  {
    id: 'pnote_1',
    sessionId: 'sess-alpha',
    key: 'retry-schema',
    title: 'Validate ERP payload keys',
    content: 'Always pass iso_date (YYYY-MM-DD) and currency before calling erp.order.',
    version: 1,
    active: true,
    expiresAtMs: NOW + 3_600_000,
    refinementId: 'href_1',
    createdAt: at(180_000),
    updatedAt: at(120_000),
  },
];

export const PROPOSALS: Readonly<Record<string, ProposalRow>> = {
  prop_7: {
    id: 'prop_7',
    state: 'evaluated',
    targetKind: 'skill',
    targetName: 'ops-runbook',
    diff: {
      before: 'Retry immediately.',
      after: 'Retry with exponential backoff.',
      lines: [
        { op: 'removed', text: 'Retry immediately.' },
        { op: 'added', text: 'Retry with exponential backoff.' },
      ],
    },
  },
};

/** A model with data loaded, as it looks a moment after connecting. */
export function loaded(over: Partial<Model> = {}): Model {
  return initialModel({
    cols: 120,
    rows: 40,
    nowMs: NOW,
    conn: 'live',
    where: 'demo-product · local · default',
    tasks: TASKS,
    approvals: APPROVALS,
    operations: OPERATIONS,
    releases: RELEASES,
    agentDefs: AGENT_DEFS,
    killSwitch: false,
    audit: { ok: true, count: 412 },
    snapshot: {
      recentActivity: [
        { taskId: 'task_1', status: 'running', occurredAt: at(60_000) },
        { taskId: 'task_2', status: 'running', occurredAt: at(30_000) },
        { taskId: 'task_6', status: 'failed', occurredAt: at(7_000_000) },
        { taskId: 'task_5', status: 'completed', occurredAt: at(3_000_000) },
      ],
    },
    ledger: { scopeId: 'scope-a', limits: { maxCostUsd: 20 }, usedSteps: 41, usedActions: 9, usedTokens: 183_000, usedCostUsd: 4.2 },
    loadedOnce: true,
    envs: ENVS,
    refinements: REFINEMENTS,
    promptNotes: PROMPT_NOTES,
    proposals: PROPOSALS,
    ...over,
  });
}
