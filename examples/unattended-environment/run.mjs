#!/usr/bin/env node
// One command, end to end: `node examples/unattended-environment/run.mjs [--keep]`.
//
// Copies the three workspaces and the environment file to a fresh folder, checks them with
// `neusym env plan`, opens them in this process on one shared store (as three hosts would), and
// submits one piece of work through admission. It then only runs the worker pools until the work
// is done: no person decides anything. Scripted agents answer (no model, no network). Exits 1 when
// any step of the story does not happen.

import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openWorkspace, runCli } from '@neusym/cli';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '../..');
const keep = process.argv.includes('--keep');
const say = (line) => process.stdout.write(`${line}\n`);
const failures = [];
const expect = (ok, what) => {
  say(`${ok ? 'ok  ' : 'FAIL'}  ${what}`);
  if (!ok) failures.push(what);
};

// A fresh copy, so the run never writes into the example itself.
const dir = mkdtempSync(join(tmpdir(), 'neusym-unattended-'));
for (const entry of ['control', 'agents', 'tools', 'environment.json']) cpSync(join(here, entry), join(dir, entry), { recursive: true });
const env = { PATH: process.env.PATH ?? '' };

// 1. The three workspaces make one environment.
const plan = await runCli(['env', 'plan', join(dir, 'environment.json')], repoRoot, { env });
say(plan.stdout);
expect(plan.exitCode === 0, 'neusym env plan: the members share one store and serve every role once');

// 2. The scripted agents: the writer writes; the checker, asked for a verdict, approves.
const answer = (request) => {
  const verdict = { verdict: 'approve', findings: [{ severity: 'low', summary: 'Clear enough.' }] };
  return request.responseSchema !== undefined
    ? { modelId: 'scripted', text: JSON.stringify(verdict), structured: verdict, toolCalls: [], usage: { inputTokens: 50, outputTokens: 20 }, finishReason: 'stop' }
    : { modelId: 'scripted', text: 'Version 1.4 adds search. Upgrading needs no change.', toolCalls: [], usage: { inputTokens: 50, outputTokens: 20 }, finishReason: 'stop' };
};
const open = (name, extra = {}) => openWorkspace(join(dir, name), { fallbackRoot: repoRoot, env, ...extra });
const control = await open('control');
const agents = await open('agents', { runtimeOverrides: { model: { turns: Array.from({ length: 50 }, () => answer) } } });
const tools = await open('tools');
const sessions = [control, agents, tools];

try {
  // The tools the checks and the apply step run, given by the host.
  const published = [];
  const toolsPort = tools.kernel.requirePort('tools@1');
  toolsPort.registerTool({
    name: 'notes.check',
    description: 'Checks that the release note exists',
    effect: 'read',
    inputSchema: { type: 'object', properties: {} },
    async execute() {
      return { data: { passed: true }, untrusted: false };
    },
  });
  toolsPort.registerTool({
    name: 'notes.publish',
    description: 'Publishes the release note',
    effect: 'commit',
    inputSchema: { type: 'object', properties: { note: { type: 'string' } } },
    async execute(args) {
      published.push(String(args.note));
      return { data: { published: args.note }, untrusted: false };
    },
  });

  // 3. Work comes in through admission: a goal and its plan, agents named by name.
  const operator = control.newContext({ actorId: 'pipeline' });
  const admission = control.kernel.requirePort('admission@1');
  const submitted = await admission.submit(operator, {
    key: 'release-note-1.4',
    group: 'notes',
    source: 'person',
    title: 'Release note for 1.4',
    description: 'Say what 1.4 adds.',
    start: {
      kind: 'plan',
      goal: { title: 'Release note', kind: 'finite', requireEvidence: false },
      plan: {
        steps: [
          { id: 'write', title: 'Write', prompt: 'Write the release note for version 1.4.', workerRole: 'writer', agentDefName: 'writer' },
          { id: 'check', title: 'Check', prompt: 'check', workerRole: 'check', procedureInput: {}, dependsOn: ['write'] },
          {
            id: 'review',
            title: 'Review',
            prompt: 'review',
            workerRole: 'review',
            dependsOn: ['check'],
            procedureInput: { subjectKind: 'task', subjectId: 'release-note-1.4' },
            acceptanceCriteria: [{ id: 'approved', description: 'The reviewer approved', requiredEvidenceFields: [{ path: 'status', equals: 'approved' }] }],
          },
          { id: 'apply', title: 'Publish', prompt: 'publish', workerRole: 'apply', procedureInput: { note: 'release-note-1.4' }, dependsOn: ['review'] },
        ],
      },
    },
  });
  expect(submitted.status === 'started', `admission started the work (${submitted.id})`);

  // 4. Only the pools run: each host takes the work of the roles it serves.
  const flush = async () => {
    for (const s of sessions) await s.flushEvents();
  };
  for (let round = 0; round < 40; round++) {
    await flush();
    if ((await admission.getAdmission(operator, submitted.id))?.status !== 'started') break;
    for (const s of [agents, tools]) {
      await s.kernel.requirePort('workers@1').runPending({ tenantId: s.tenantId, refill: true });
      await flush();
    }
  }

  // 5. What happened, from the records.
  const record = await admission.getAdmission(operator, submitted.id);
  expect(record?.status === 'finished' && record.outcome === 'completed', `the work finished: ${record?.status}/${record?.outcome}`);
  const planner = control.kernel.requirePort('planner@1');
  const tasks = control.kernel.requirePort('tasks@1');
  const finished = await planner.getPlan(operator, record.planId);
  expect(finished?.status === 'completed', `the plan completed: ${finished?.steps.map((s) => `${s.id}=${s.status}`).join(' ')}`);
  const write = finished.steps.find((s) => s.id === 'write');
  const writerRun = await tasks.getLatestRunForTask(operator, write.taskId);
  expect(writerRun?.checkpoint.agentDefId === 'writer@v1', `the write step ran the agent named writer: ${writerRun?.checkpoint.agentDefId}`);
  const review = tools.kernel.requirePort('review@1');
  const [reviewed] = await review.listReviews(tools.newContext(), { subjectId: 'release-note-1.4' });
  const reviewerRun = reviewed ? await tasks.getLatestRunForTask(operator, reviewed.reviewerTaskIds[0]) : undefined;
  expect(reviewed?.status === 'approved' && reviewerRun?.checkpoint.agentDefId === 'checker@v1', `the review was approved by the agent named checker: ${reviewerRun?.checkpoint.agentDefId}`);
  const approvals = await tools.kernel.requirePort('approvals@1').listApprovals(tools.newContext(), { status: 'approved' });
  expect(approvals.some((a) => a.decidedBy === 'rule:publish-admitted-notes'), `the publish was approved by the rule, not a person: ${approvals.map((a) => a.decidedBy).join(', ')}`);
  expect(published.length === 1 && published[0] === 'release-note-1.4', 'the note was published once');
  const notices = readdirSync(join(dir, '.state', 'notices', 'tenants')).flatMap((t) =>
    readdirSync(join(dir, '.state', 'notices', 'tenants', t))
      .filter((f) => f.endsWith('.json') && !f.endsWith('.ack.json'))
      .map((f) => JSON.parse(readFileSync(join(dir, '.state', 'notices', 'tenants', t, f), 'utf8')))
  );
  expect(notices.some((n) => n.kind === 'approval_decided'), `the rule's decision is a kept notice (${notices.length} notice file(s))`);
} finally {
  for (const s of sessions) await s.close();
  if (keep) say(`state kept in ${dir}`);
  else rmSync(dir, { recursive: true, force: true });
}

say(failures.length === 0 ? 'unattended environment: done, with no person involved' : `unattended environment: ${failures.length} step(s) failed`);
process.exitCode = failures.length === 0 ? 0 : 1;
