import type { Key } from '@neusym/lib-tui-primitives';
import type {
  AgentDefRow,
  ApprovalRow,
  LedgerView,
  OperationRow,
  PromptNoteRow,
  ProposalRow,
  RefinementRow,
  ReleaseRow,
  RunTraceView,
  SnapshotView,
  StreamEvent,
  TargetStateView,
  TaskRow,
  TaskTreeView,
} from '@neusym/lib-server-protocol';

export type ScreenId = 'home' | 'agents' | 'waiting' | 'releases' | 'envs' | 'events' | 'refinements';

export const SCREENS: readonly { readonly id: ScreenId; readonly label: string }[] = [
  { id: 'home', label: 'Home' },
  { id: 'agents', label: 'Agents' },
  { id: 'waiting', label: 'Waiting' },
  { id: 'releases', label: 'Releases' },
  { id: 'envs', label: 'Environments' },
  { id: 'events', label: 'Events' },
  { id: 'refinements', label: 'Refinements' },
];

/**
 * An environment preset: where an agent works and with what. It is kept by the operator in a local
 * file and never chosen by an agent. Launching a task in one fills the task's `procedureInput.session`
 * with the workspace folder, sets its agent definition and (for operators) its budget scope.
 */
export interface Environment {
  readonly name: string;
  /** Host folder the agent session starts from (`procedureInput.session.workspace`). */
  readonly workspace: string;
  readonly baseDir?: string;
  /** An agent definition id to run with, or none for the workspace default. */
  readonly agentDefId?: string;
  readonly workerRole?: string;
  /** Budget scope the task's spending is charged to (`scopeId`; operators only). */
  readonly scopeId?: string;
}

export interface EventLine {
  readonly seq: number;
  readonly at: string;
  readonly type: string;
  readonly taskId?: string;
  readonly text: string;
}

export interface FormField {
  readonly id: string;
  readonly label: string;
  readonly value: string;
  readonly cursor: number;
  readonly hint?: string;
  readonly required?: boolean;
}

export type FormKind = 'new-agent' | 'new-env';

export type Effect =
  | { readonly t: 'refresh' }
  | {
      readonly t: 'decide';
      readonly approval: ApprovalRow;
      readonly decision: 'approved' | 'rejected';
      /** For an approval bound to its target's state: the hash of the state the person was shown. */
      readonly currentTargetStateHash?: string;
    }
  /** Reads the current target state of a bound approval, so the person approves what they saw. */
  | { readonly t: 'reviewTarget'; readonly approval: ApprovalRow }
  | { readonly t: 'reconcile'; readonly opKey: string; readonly status: 'CONFIRMED' | 'REJECTED' }
  | { readonly t: 'sweep' }
  | { readonly t: 'rollback'; readonly name: string }
  | { readonly t: 'rollbackRefinement'; readonly refinement: RefinementRow }
  | { readonly t: 'killSwitch'; readonly enabled: boolean }
  | {
      readonly t: 'createTask';
      readonly prompt: string;
      readonly agentDefId?: string;
      readonly workerRole?: string;
      readonly scopeId?: string;
      readonly procedureInput?: Readonly<Record<string, unknown>>;
    }
  | { readonly t: 'cancelTask'; readonly id: string }
  | {
      readonly t: 'registerAgent';
      readonly name: string;
      readonly instructions: string;
      readonly toolAllowlist?: readonly string[];
      readonly maxSteps?: number;
    }
  | { readonly t: 'loadTree'; readonly taskId: string }
  | { readonly t: 'loadTrace'; readonly runId: string }
  | { readonly t: 'loadProposal'; readonly proposalId: string }
  | { readonly t: 'saveEnvs'; readonly envs: readonly Environment[] }
  | { readonly t: 'quit' };

export type Modal =
  | { readonly kind: 'confirm'; readonly title: string; readonly body: readonly string[]; readonly danger: boolean; readonly effects: readonly Effect[] }
  | { readonly kind: 'form'; readonly form: FormKind; readonly title: string; readonly fields: readonly FormField[]; readonly focus: number; readonly error?: string }
  | { readonly kind: 'palette'; readonly query: string; readonly index: number }
  | { readonly kind: 'help' }
  | { readonly kind: 'task'; readonly taskId: string; readonly scroll: number }
  | { readonly kind: 'trace'; readonly runId: string; readonly scroll: number }
  | { readonly kind: 'refinement'; readonly refinementId: string; readonly scroll: number };

export interface Toast {
  readonly text: string;
  readonly kind: 'info' | 'ok' | 'error';
  readonly atMs: number;
}

export interface Model {
  readonly cols: number;
  readonly rows: number;
  readonly nowMs: number;
  readonly conn: 'connecting' | 'live' | 'offline';
  readonly connError?: string;
  /** Shown in the title bar: the workspace folder or server URL. */
  readonly where: string;
  readonly tasks: readonly TaskRow[];
  readonly approvals: readonly ApprovalRow[];
  readonly operations: readonly OperationRow[];
  readonly releases: readonly ReleaseRow[];
  readonly refinements: readonly RefinementRow[];
  readonly promptNotes: readonly PromptNoteRow[];
  readonly agentDefs: readonly AgentDefRow[];
  readonly killSwitch: boolean | undefined;
  readonly audit: { readonly ok: boolean; readonly count: number } | undefined;
  readonly snapshot: SnapshotView | undefined;
  readonly ledger: LedgerView | undefined;
  readonly loadedOnce: boolean;
  readonly events: readonly EventLine[];
  readonly screen: ScreenId;
  /** Selected row per screen's list. */
  readonly sel: Readonly<Record<ScreenId, number>>;
  readonly followEvents: boolean;
  readonly eventScroll: number;
  readonly prompt: { readonly text: string; readonly cursor: number; readonly focused: boolean };
  /** Agent definition id used by the prompt (undefined = workspace default). */
  readonly agentDefId: string | undefined;
  readonly envs: readonly Environment[];
  /** Name of the environment the prompt launches in. */
  readonly envName: string | undefined;
  readonly trees: Readonly<Record<string, TaskTreeView>>;
  readonly traces: Readonly<Record<string, RunTraceView>>;
  readonly proposals: Readonly<Record<string, ProposalRow>>;
  readonly modal: Modal | undefined;
  readonly toast: Toast | undefined;
  /** Where the budget warning marker sits on the meter (0..1). */
  readonly budgetMarker: number;
}

export function initialModel(over: Partial<Model> = {}): Model {
  return {
    cols: 100,
    rows: 30,
    nowMs: 0,
    conn: 'connecting',
    where: '',
    tasks: [],
    approvals: [],
    operations: [],
    releases: [],
    refinements: [],
    promptNotes: [],
    agentDefs: [],
    killSwitch: undefined,
    audit: undefined,
    snapshot: undefined,
    ledger: undefined,
    loadedOnce: false,
    events: [],
    screen: 'home',
    sel: { home: 0, agents: 0, waiting: 0, releases: 0, envs: 0, events: 0, refinements: 0 },
    followEvents: true,
    eventScroll: 0,
    prompt: { text: '', cursor: 0, focused: false },
    agentDefId: undefined,
    envs: [],
    envName: undefined,
    trees: {},
    traces: {},
    proposals: {},
    modal: undefined,
    toast: undefined,
    budgetMarker: 0.8,
    ...over,
  };
}

export type DataPatch = Partial<
  Pick<
    Model,
    'tasks' | 'approvals' | 'operations' | 'releases' | 'refinements' | 'promptNotes' | 'agentDefs' | 'killSwitch' | 'audit' | 'snapshot' | 'ledger'
  >
>;

export type Msg =
  | { readonly t: 'key'; readonly key: Key }
  | { readonly t: 'resize'; readonly cols: number; readonly rows: number }
  | { readonly t: 'tick'; readonly nowMs: number }
  | { readonly t: 'data'; readonly patch: DataPatch; readonly errors?: readonly string[] }
  | { readonly t: 'event'; readonly event: StreamEvent }
  | { readonly t: 'conn'; readonly state: Model['conn']; readonly error?: string }
  | { readonly t: 'toast'; readonly text: string; readonly kind: Toast['kind'] }
  | { readonly t: 'tree'; readonly taskId: string; readonly view: TaskTreeView | undefined }
  | { readonly t: 'trace'; readonly runId: string; readonly view: RunTraceView | undefined }
  | { readonly t: 'proposal'; readonly proposalId: string; readonly view: ProposalRow | undefined }
  | { readonly t: 'envs'; readonly envs: readonly Environment[] }
  | { readonly t: 'pickAgent'; readonly id: string; readonly name: string }
  | { readonly t: 'targetState'; readonly approval: ApprovalRow; readonly view: TargetStateView | undefined }
  | { readonly t: 'log'; readonly text: string };

// ---------------------------------------------------------------------------------------------
// Selectors
// ---------------------------------------------------------------------------------------------

export function ms(iso: string | undefined): number | undefined {
  if (iso === undefined) return undefined;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : undefined;
}

/** Tasks newest first (by creation, then id), the order every list shows them in. */
export function sortedTasks(m: Model): readonly TaskRow[] {
  return [...m.tasks].sort((a, b) => (ms(b.createdAt) ?? 0) - (ms(a.createdAt) ?? 0) || (a.id < b.id ? 1 : -1));
}

export function taskCounts(m: Model): { running: number; queued: number; waiting: number; failed: number } {
  let running = 0;
  let queued = 0;
  let waiting = 0;
  let failed = 0;
  for (const t of m.tasks) {
    if (t.status === 'running') running++;
    else if (t.status === 'queued') queued++;
    else if (t.status === 'waiting' || t.status === 'reconciling') waiting++;
    else if (t.status === 'failed' || t.status === 'blocked_output') failed++;
  }
  return { running, queued, waiting, failed };
}

/** A short name for a task: its prompt's first words. */
export function taskLabel(t: TaskRow): string {
  const flat = t.prompt.replace(/\s+/g, ' ').trim();
  return flat.length > 0 ? flat : t.id;
}

/** Milliseconds a task has been running (open tasks) or took (finished ones), or undefined. */
export function taskElapsedMs(t: TaskRow, nowMs: number): number | undefined {
  const start = ms(t.createdAt);
  if (start === undefined) return undefined;
  const open = t.status === 'running' || t.status === 'queued' || t.status === 'waiting' || t.status === 'reconciling';
  const end = open ? nowMs : (ms(t.updatedAt) ?? nowMs);
  return Math.max(0, end - start);
}

export type WaitingRow =
  | { readonly kind: 'approval'; readonly approval: ApprovalRow }
  | { readonly kind: 'operation'; readonly operation: OperationRow };

export function waitingRows(m: Model): readonly WaitingRow[] {
  return [
    ...m.approvals.map((approval): WaitingRow => ({ kind: 'approval', approval })),
    ...m.operations.map((operation): WaitingRow => ({ kind: 'operation', operation })),
  ];
}

/** The folder a task's CLI session started from, when it was launched from a workspace folder. */
export function taskWorkspace(t: TaskRow): string | undefined {
  const session = t.procedureInput?.session;
  if (session !== null && typeof session === 'object' && !Array.isArray(session)) {
    const ws = (session as Record<string, unknown>).workspace;
    if (typeof ws === 'string') return ws;
  }
  return undefined;
}

export function envOpenCount(m: Model, env: Environment): number {
  let n = 0;
  for (const t of m.tasks) {
    const open = t.status === 'running' || t.status === 'queued' || t.status === 'waiting' || t.status === 'reconciling';
    if (open && taskWorkspace(t) === env.workspace) n++;
  }
  return n;
}

export interface BudgetView {
  /** Fraction of the cost (else token, else step) limit used, or undefined when no limit is set. */
  readonly ratio: number | undefined;
  readonly basis: 'cost' | 'tokens' | 'steps' | 'none';
  readonly scopeId: string | undefined;
  readonly limitText: string;
  readonly spentText: string;
  readonly stepsText: string;
  readonly tokensText: string;
}

export function formatUsd(v: number): string {
  return `$${v.toFixed(v >= 100 ? 0 : 2)}`;
}

export function formatCount(v: number): string {
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(1)}M`;
  if (v >= 10_000) return `${Math.round(v / 1000)}k`;
  if (v >= 1000) return `${(v / 1000).toFixed(1)}k`;
  return String(v);
}

/** The budget scope the Budget panel follows: the newest task that has one. */
export function budgetScopeId(m: Model): string | undefined {
  for (const t of sortedTasks(m)) if (t.scopeId !== undefined) return t.scopeId;
  return undefined;
}

export function budgetView(m: Model): BudgetView {
  const l = m.ledger;
  if (l === undefined) {
    return { ratio: undefined, basis: 'none', scopeId: budgetScopeId(m), limitText: '-', spentText: '-', stepsText: '-', tokensText: '-' };
  }
  let ratio: number | undefined;
  let basis: BudgetView['basis'] = 'none';
  if (l.limits.maxCostUsd !== undefined && l.limits.maxCostUsd > 0) {
    ratio = l.usedCostUsd / l.limits.maxCostUsd;
    basis = 'cost';
  } else if (l.limits.maxTokens !== undefined && l.limits.maxTokens > 0) {
    ratio = l.usedTokens / l.limits.maxTokens;
    basis = 'tokens';
  } else if (l.limits.maxSteps !== undefined && l.limits.maxSteps > 0) {
    ratio = l.usedSteps / l.limits.maxSteps;
    basis = 'steps';
  }
  return {
    ratio,
    basis,
    scopeId: l.scopeId,
    limitText:
      basis === 'cost' ? formatUsd(l.limits.maxCostUsd!) : basis === 'tokens' ? formatCount(l.limits.maxTokens!) : basis === 'steps' ? String(l.limits.maxSteps) : 'none',
    spentText: formatUsd(l.usedCostUsd),
    stepsText: String(l.usedSteps),
    tokensText: formatCount(l.usedTokens),
  };
}

export interface HourBuckets {
  readonly counts: readonly number[];
  /** True for an hour in which a task failed, halted or was blocked. */
  readonly trouble: readonly boolean[];
}

/** Task status changes per hour over the last `hours` hours, oldest first, ending with the current hour. */
export function hourlyBuckets(activity: SnapshotView['recentActivity'], nowMs: number, hours = 24): HourBuckets {
  const counts = new Array<number>(hours).fill(0);
  const trouble = new Array<boolean>(hours).fill(false);
  const hourMs = 3_600_000;
  const currentHour = Math.floor(nowMs / hourMs);
  for (const a of activity ?? []) {
    const t = ms(a.occurredAt);
    if (t === undefined) continue;
    const age = currentHour - Math.floor(t / hourMs);
    if (age < 0 || age >= hours) continue;
    const idx = hours - 1 - age;
    counts[idx] = (counts[idx] ?? 0) + 1;
    if (a.status === 'failed' || a.status === 'halted' || a.status === 'blocked_output') trouble[idx] = true;
  }
  return { counts, trouble };
}

/** One line for the Events screen. */
export function describeEvent(ev: StreamEvent): string {
  const p = ev.payload ?? {};
  const bits: string[] = [];
  for (const [k, v] of Object.entries(p)) {
    if (k === 'taskId' && ev.taskId !== undefined) continue;
    bits.push(`${k}=${String(v)}`);
  }
  return bits.join(' ');
}

export function toEventLine(ev: StreamEvent): EventLine {
  return {
    seq: ev.seq,
    at: ev.occurredAt,
    type: ev.type,
    ...(ev.taskId !== undefined ? { taskId: ev.taskId } : {}),
    text: describeEvent(ev),
  };
}

export const EVENT_RING = 500;
