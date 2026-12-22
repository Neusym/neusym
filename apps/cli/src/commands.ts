// The commands that open a workspace session: which flags each takes, and the module that runs it
// (commands/*.ts, one per domain).

import type { WorkspaceSession } from './session.js';
import { type CommandResult, type ParsedArgs, parseArgs } from './commands/common.js';
import { blackboardCommand, sagasCommand, a2aCommand, convergenceCommand } from './commands/coordination.js';
import { listEvents, showSession, listSessions, showTrace } from './commands/events.js';
import {
  showWaiting,
  decideApproval,
  reconcileOperation,
  auditCommand,
  memoryCommand,
  killSwitchCommand,
  retentionCommand,
  grantsCommand,
  budgetCommand,
  reviewsCommand,
  choicesCommand,
  reversibilityCommand,
} from './commands/governance.js';
import {
  listRuns,
  report,
  feedback,
  evalCommand,
  simulateCommand,
  defectsCommand,
} from './commands/inspect.js';
import { proposalsCommand, releasesCommand, constraintsCommand } from './commands/releases.js';
import { noticesCommand } from './commands/notices.js';
import { admissionCommand } from './commands/admission.js';
import { refineCommand } from './commands/refine.js';
import { replayTrajectory } from './commands/replay.js';
import { seedsCommand } from './commands/seeds.js';
import { runTask, goalsCommand, plansCommand, cancelTask, listTasksCommand } from './commands/tasks.js';
import { work, showStatus } from './commands/work.js';

// The argument parsing every command shares lives in commands/common.ts; it stays importable from here.
export { parseArgs, type CommandResult, type ParsedArgs } from './commands/common.js';

/** Allowed value flags and boolean switches per command so misspelled flags fail loudly. */
const COMMAND_FLAGS: Readonly<Record<string, { values: readonly string[]; switches: readonly string[] }>> = {
  run: { values: ['session', 'resume', 'agent-def', 'agent', 'role', 'goal', 'procedure-input'], switches: ['full', 'json'] },
  cancel: { values: ['as', 'reason'], switches: ['json'] },
  tasks: { values: ['status', 'goal', 'role', 'limit'], switches: ['include-trials', 'json'] },
  runs: { values: ['run', 'status', 'category', 'feedback', 'limit'], switches: ['shadow', 'json'] },
  report: { values: ['by', 'release'], switches: ['shadow', 'json'] },
  feedback: { values: ['task', 'comment', 'correction', 'label', 'source'], switches: ['json'] },
  'eval:capture': {
    values: ['suite', 'run', 'task', 'name', 'expect-includes', 'expect-excludes', 'expect-status', 'max-steps'],
    switches: ['held-out', 'json'],
  },
  'eval:configure': { values: ['kind', 'description'], switches: ['held-out', 'lock', 'json'] },
  'eval:trial-add': {
    values: ['suite', 'file', 'name', 'prompt', 'expect-status', 'expect-includes', 'expect-excludes', 'source-run'],
    switches: ['json'],
  },
  'eval:trial-start': {
    values: [
      'max-cost',
      'max-tokens',
      'max-steps',
      'repeats',
      'deadline-ms',
      'agent-def',
      'target-kind',
      'target-id',
      'pair-with',
      'pair-with-target-kind',
      'pair-with-target-id',
    ],
    switches: ['json'],
  },
  'eval:trial-status': { values: [], switches: ['json'] },
  'eval:trial-cancel': { values: [], switches: ['json'] },
  'eval:run': { values: ['repeats', 'session', 'agent-def'], switches: ['json'] },
  'eval:list': { values: [], switches: ['json'] },
  'eval:prune': { values: ['days'], switches: ['json'] },
  events: {
    values: ['run', 'task', 'trace', 'session', 'cause', 'type', 'after', 'limit', 'consumer', 'seq'],
    switches: ['failures', 'redeliver', 'json'],
  },
  work: { values: ['interval'], switches: ['watch', 'json'] },
  waiting: { values: [], switches: ['json'] },
  'notices:list': { values: ['status', 'kind'], switches: ['json'] },
  'notices:ack': { values: [], switches: ['json'] },
  'admission:list': { values: ['status', 'group'], switches: ['json'] },
  'admission:release': { values: ['as', 'reason'], switches: ['json'] },
  'admission:cancel': { values: ['as', 'reason'], switches: ['json'] },
  status: { values: ['role'], switches: ['json'] },
  approve: { values: ['as', 'reason', 'target-state'], switches: ['json'] },
  reject: { values: ['as', 'reason'], switches: ['json'] },
  reconcile: { values: ['as', 'note', 'error-code', 'limit'], switches: ['sweep', 'json'] },
  'audit:anchor': { values: [], switches: ['json'] },
  'audit:witness': { values: ['out'], switches: ['json'] },
  'audit:verify': { values: ['anchor', 'witness'], switches: ['json'] },
  'audit:decisions': { values: ['rule'], switches: ['json'] },
  'proposals:list': { values: ['agent-def', 'target-kind', 'target-name', 'state'], switches: ['json'] },
  'proposals:get': { values: [], switches: ['json'] },
  'proposals:draft': {
    values: ['max-runs', 'as', 'target-kind', 'target-name', 'trial-max-cost'],
    switches: ['auto-route', 'json'],
  },
  'proposals:reject': { values: ['as', 'reason'], switches: ['json'] },
  'releases:list': { values: ['name', 'state'], switches: ['json'] },
  'releases:get': { values: [], switches: ['json'] },
  'releases:evaluate': { values: ['suite', 'repeats', 'max-judge-cost'], switches: ['json'] },
  'releases:promote': { values: ['as', 'eval-run'], switches: ['allow-cost-increase', 'bootstrap', 'json'] },
  'releases:rollback': { values: ['as', 'name', 'to', 'reason'], switches: ['json'] },
  'releases:revoke': { values: ['as', 'reason'], switches: ['json'] },
  'releases:canary': {
    values: ['as', 'reason', 'eval-run', 'stages', 'min-samples', 'max-error-delta', 'max-cost-ratio', 'auto-promote'],
    switches: ['allow-cost-increase', 'json'],
  },
  'defects:define': {
    values: ['title', 'severity', 'owner-layer', 'remediation-target', 'description', 'as'],
    switches: ['json'],
  },
  'defects:tag': {
    values: ['source', 'summary', 'evidence', 'dedupe-key', 'as'],
    switches: ['json'],
  },
  'defects:list': {
    values: ['run', 'defect', 'limit'],
    switches: ['definitions', 'json'],
  },
  'grants:list': { values: ['goal', 'status'], switches: ['seals', 'json'] },
  'grants:issue': {
    values: [
      'tool',
      'effect',
      'id',
      'actor',
      'goal',
      'goal-revision',
      'task',
      'op-key',
      'params-hash',
      'max-uses',
      'policy-version',
      'as',
    ],
    switches: ['json'],
  },
  'grants:revoke': { values: ['as', 'reason'], switches: ['json'] },
  'grants:seal': {
    values: ['work-kind', 'tool', 'effect', 'id', 'policy-version', 'as'],
    switches: ['json'],
  },
  'grants:unseal': { values: ['as'], switches: ['json'] },
  'budget:status': { values: ['scope'], switches: ['json'] },
  'budget:set': {
    values: ['scope', 'max-cost', 'max-tokens', 'max-steps', 'max-actions', 'max-duration-ms', 'as'],
    switches: ['json'],
  },
  'blackboard:leases': { values: ['scope', 'task', 'limit'], switches: ['json'] },
  'blackboard:contracts': {
    values: ['scope', 'key', 'limit'],
    switches: ['frozen-only', 'include-invalidated', 'json'],
  },
  'blackboard:notes': { values: ['scope', 'kind', 'limit'], switches: ['json'] },
  'sagas:list': { values: ['status', 'task'], switches: ['json'] },
  'sagas:get': { values: [], switches: ['json'] },
  'sagas:compensate': { values: ['reason', 'as'], switches: ['json'] },
  'a2a:card': { values: [], switches: ['json'] },
  'a2a:exchanges': { values: ['direction'], switches: ['json'] },
  'goals:create': {
    values: ['title', 'id', 'kind', 'description', 'file', 'as', 'label'],
    switches: ['no-evidence', 'json'],
  },
  'goals:list': { values: ['status', 'limit', 'label'], switches: ['json'] },
  'goals:get': { values: [], switches: ['json'] },
  'plans:create': {
    values: ['file', 'goal', 'check-interval-ms', 'check-prompt', 'as'],
    switches: ['continue-on-step-failure', 'json'],
  },
  'plans:list': { values: ['status', 'goal'], switches: ['json'] },
  'plans:get': { values: [], switches: ['json'] },
  'plans:status': { values: ['as'], switches: ['json'] },
  'memory:claims': { values: ['query', 'kind', 'status', 'source', 'limit', 'as'], switches: ['json'] },
  'memory:verify': { values: ['as'], switches: ['json'] },
  'memory:invalidate': { values: ['as', 'reason'], switches: ['json'] },
  'memory:export': { values: ['as'], switches: ['json'] },
  'kill-switch:status': { values: [], switches: ['json'] },
  'kill-switch:on': { values: ['as', 'reason'], switches: ['json'] },
  'kill-switch:off': { values: ['as', 'reason'], switches: ['json'] },
  'retention:prune': { values: ['days', 'before', 'target'], switches: ['json'] },
  'reviews:list': { values: ['status', 'subject'], switches: ['json'] },
  'reviews:request': {
    values: ['subject-kind', 'subject-id', 'artifact', 'evidence', 'args', 'args-hash', 'instructions', 'reviewers', 'arbiter', 'as'],
    switches: ['json'],
  },
  'reviews:resolve': { values: ['decision', 'note', 'as'], switches: ['json'] },
  'choices:list': { values: ['status', 'task', 'goal'], switches: ['json'] },
  'choices:show': { values: [], switches: ['json'] },
  'choices:answer': { values: ['option', 'note', 'as'], switches: ['json'] },
  'constraints:list': { values: ['name'], switches: ['json'] },
  'constraints:register': { values: ['name', 'domain', 'file', 'as'], switches: ['activate', 'json'] },
  'constraints:activate': { values: ['release', 'as'], switches: ['json'] },
  'convergence:show': { values: [], switches: ['json'] },
  'convergence:reset': { values: ['as'], switches: ['json'] },
  'reversibility:list': { values: [], switches: ['active-only', 'json'] },
  'reversibility:upsert': { values: ['file', 'as'], switches: ['json'] },
  'seeds:status': { values: [], switches: ['fail-on-drift', 'json'] },
  'seeds:apply': { values: ['only', 'as', 'reason'], switches: ['json'] },
  simulate: { values: ['file', 'get', 'id', 'goal', 'goal-revision', 'as'], switches: ['json'] },
  session: { values: ['limit'], switches: ['full', 'json'] },
  sessions: { values: ['limit'], switches: ['json'] },
  trace: { values: ['run', 'session', 'limit', 'export'], switches: ['spans', 'trajectory', 'no-trajectory', 'full', 'json'] },
  replay: { values: ['agent-def'], switches: ['recorded-turns', 'live', 'json'] },
  'refine:request': {
    values: ['scope', 'session', 'layer', 'target-key', 'agent-def', 'run', 'defect', 'reason', 'as', 'note-key', 'note-title', 'note-content'],
    switches: ['json'],
  },
  'refine:history': { values: ['scope', 'session', 'status', 'layer', 'limit'], switches: ['json'] },
  'refine:list': { values: ['scope', 'session', 'status', 'layer', 'limit'], switches: ['json'] },
  'refine:get': { values: [], switches: ['json'] },
  'refine:rollback': { values: ['as', 'reason'], switches: ['json'] },
  'refine:components': { values: ['layer', 'session', 'limit'], switches: ['active-only', 'json'] },
  'refine:notes': { values: ['session', 'key', 'limit'], switches: ['active-only', 'include-expired', 'json'] },
  'refine:purge': { values: ['as', 'reason'], switches: ['json'] },
};

function assertAllowedFlags(commandKey: string, args: ParsedArgs): void {
  const spec = COMMAND_FLAGS[commandKey];
  if (!spec) return;
  const allowedValues = new Set(spec.values);
  const allowedSwitches = new Set(spec.switches);
  for (const name of args.values.keys()) {
    if (!allowedValues.has(name)) {
      throw new Error(`Unknown option "--${name}" for command "${commandKey.replace(':', ' ')}".`);
    }
  }
  for (const name of args.switches) {
    if (!allowedSwitches.has(name)) {
      throw new Error(`Unknown option "--${name}" for command "${commandKey.replace(':', ' ')}".`);
    }
  }
}

/** Commands that take a subcommand before `<dir>` (e.g. `neusym eval run <dir> ...`). */
export const SUBCOMMAND_COMMANDS: ReadonlySet<string> = new Set([
  'eval',
  'audit',
  'proposals',
  'releases',
  'defects',
  'grants',
  'budget',
  'blackboard',
  'sagas',
  'a2a',
  'goals',
  'plans',
  'memory',
  'kill-switch',
  'retention',
  'notices',
  'admission',
  'reviews',
  'choices',
  'constraints',
  'convergence',
  'reversibility',
  'refine',
  'seeds',
]);

/** Commands that open a workspace session. */
export const SESSION_COMMANDS: ReadonlySet<string> = new Set([
  'run',
  'cancel',
  'tasks',
  'runs',
  'report',
  'feedback',
  'eval',
  'events',
  'work',
  'waiting',
  'status',
  'approve',
  'reject',
  'reconcile',
  'audit',
  'proposals',
  'releases',
  'defects',
  'grants',
  'budget',
  'blackboard',
  'sagas',
  'a2a',
  'goals',
  'plans',
  'memory',
  'kill-switch',
  'retention',
  'notices',
  'admission',
  'reviews',
  'choices',
  'constraints',
  'convergence',
  'reversibility',
  'simulate',
  'session',
  'sessions',
  'trace',
  'replay',
  'refine',
  'seeds',
]);

/**
 * Commands that open the workspace without applying its domain seeds: `neusym seeds` compares them
 * with the store, and applies only the entries it is told to.
 */
export const SEEDLESS_COMMANDS: ReadonlySet<string> = new Set(['seeds']);

/**
 * Runs one command against an open session. `args` excludes the workspace directory (and, for
 * subcommand commands, the subcommand, passed as `sub`).
 */
export async function executeCommand(
  session: WorkspaceSession,
  command: string,
  argv: readonly string[],
  sub?: string
): Promise<CommandResult> {
  const args = parseArgs(argv);
  const flagKey = SUBCOMMAND_COMMANDS.has(command) && sub !== undefined ? `${command}:${sub}` : command;
  assertAllowedFlags(flagKey, args);
  switch (command) {
    case 'run':
      return runTask(session, args);
    case 'cancel':
      return cancelTask(session, args);
    case 'tasks':
      return listTasksCommand(session, args);
    case 'runs':
      return listRuns(session, args);
    case 'report':
      return report(session, args);
    case 'feedback':
      return feedback(session, args);
    case 'eval':
      return evalCommand(session, sub, args);
    case 'events':
      return listEvents(session, args);
    case 'work':
      return work(session, args);
    case 'waiting':
      return showWaiting(session, args);
    case 'status':
      return showStatus(session, args);
    case 'approve':
      return decideApproval(session, 'approved', args);
    case 'reject':
      return decideApproval(session, 'rejected', args);
    case 'reconcile':
      return reconcileOperation(session, args);
    case 'audit':
      return auditCommand(session, sub, args);
    case 'proposals':
      return proposalsCommand(session, sub, args);
    case 'releases':
      return releasesCommand(session, sub, args);
    case 'defects':
      return defectsCommand(session, sub, args);
    case 'grants':
      return grantsCommand(session, sub, args);
    case 'budget':
      return budgetCommand(session, sub, args);
    case 'blackboard':
      return blackboardCommand(session, sub, args);
    case 'sagas':
      return sagasCommand(session, sub, args);
    case 'a2a':
      return a2aCommand(session, sub, args);
    case 'goals':
      return goalsCommand(session, sub, args);
    case 'plans':
      return plansCommand(session, sub, args);
    case 'memory':
      return memoryCommand(session, sub, args);
    case 'kill-switch':
      return killSwitchCommand(session, sub, args);
    case 'retention':
      return retentionCommand(session, sub, args);
    case 'notices':
      return noticesCommand(session, sub, args);
    case 'admission':
      return admissionCommand(session, sub, args);
    case 'reviews':
      return reviewsCommand(session, sub, args);
    case 'choices':
      return choicesCommand(session, sub, args);
    case 'constraints':
      return constraintsCommand(session, sub, args);
    case 'convergence':
      return convergenceCommand(session, sub, args);
    case 'reversibility':
      return reversibilityCommand(session, sub, args);
    case 'simulate':
      return simulateCommand(session, args);
    case 'session':
      return showSession(session, args);
    case 'sessions':
      return listSessions(session, args);
    case 'trace':
      return showTrace(session, args);
    case 'replay':
      return replayTrajectory(session, args);
    case 'refine':
      return refineCommand(session, sub, args);
    case 'seeds':
      return seedsCommand(session, sub, args);
    default:
      throw new Error(`Unknown command "${command}".`);
  }
}
