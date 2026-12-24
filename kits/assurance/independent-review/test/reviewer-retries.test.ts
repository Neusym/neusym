import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ARTIFACTS_PORT, type ArtifactsPort } from '@neusym/contract-artifacts';
import { BUDGET_CONTRACT, BUDGET_PORT } from '@neusym/contract-budget';
import {
  CODE_INDEPENDENT_REVIEW_TIMED_OUT,
  EVENT_REVIEW_COMPLETED,
  REVIEW_PORT,
  REVIEW_REQUEST_TOOL,
  type ReviewPort,
  type ReviewVerdictOutput,
} from '@neusym/contract-review';
import { SCHEDULER_CONTRACT, SCHEDULER_PORT, TIMER_SIGNAL_KIND, type SchedulerPort } from '@neusym/contract-scheduler';
import { EVENT_SIGNAL_RESOLVED, TASKS_PORT, type TaskRecord, type TasksPort } from '@neusym/contract-tasks';
import { TOOLS_PORT, type ToolsPort } from '@neusym/contract-tools';
import memoryBlobsDriver from '@neusym/driver-blobs-memory';
import inprocBusDriver from '@neusym/driver-bus-inproc';
import memoryStoreDriver from '@neusym/driver-store-memory';
import artifactsKit from '@neusym/kit-artifacts';
import completionGateKit from '@neusym/kit-completion-gate';
import goalsKit from '@neusym/kit-goals';
import tasksKit from '@neusym/kit-tasks';
import toolGatewayKit from '@neusym/kit-tool-gateway';
import { EMPTY_CONFIG_SCHEMA, type DriverDefinition, type KitDefinition } from '@neusym/sdk';
import { createBaseplateHarness, FakeClock } from '@neusym/testkit';
import kitJson from '../kit.json' with { type: 'json' };
import { DEFAULT_NO_RETRY_HALT_CODES } from '../src/constants.js';
import { ensureFindingsArtifact } from '../src/findings.js';
import independentReviewKit from '../src/index.js';
import type { IndependentReviewRuntime } from '../src/types.js';

// A reviewer whose run ends without a valid verdict (no reply, a reply that is not a verdict, a run
// that failed) is asked again with a replacement task, and a verdict that never comes can reject.

/**
 * What a scripted reviewer does on one try: a verdict, a halt code it fails with, or a wait in the
 * queue until a time (a model provider's limit that resets then).
 */
type Script = ReviewVerdictOutput | { readonly fail: string } | { readonly queuedUntil: string };

const APPROVE: ReviewVerdictOutput = { verdict: 'approve', findings: [] };
const REJECT: ReviewVerdictOutput = { verdict: 'reject', findings: [{ severity: 'high', summary: 'wrong total' }] };

/** The timers a test's scheduler holds, and how many of the next `scheduleTimer` calls it refuses. */
interface TimerBook {
  readonly timers: { id: string; dueAtMs: number }[];
  refuse: number;
}

/**
 * A scheduler that records the timers asked for, one per id, as the real one keeps them; a test fires
 * them by publishing their signal.
 */
function recordingScheduler(book: TimerBook): SchedulerPort {
  const known = new Set<string>();
  return {
    async scheduleTimer(ctx, input) {
      if (book.refuse > 0) {
        book.refuse--;
        throw Object.assign(new Error('The queue is unavailable.'), { code: 'QUEUE_UNAVAILABLE' });
      }
      const id = input.id ?? ctx.nextId('tmr');
      const dueAtMs = input.dueAtMs ?? ctx.nowMs() + (input.delayMs ?? 0);
      if (!known.has(id)) book.timers.push({ id, dueAtMs });
      known.add(id);
      return { id, tenantId: ctx.tenantId, dueAtMs, status: 'scheduled', createdAt: ctx.nowIso(), updatedAt: ctx.nowIso() };
    },
    async cancelTimer() {
      return undefined;
    },
    async getTimer() {
      return undefined;
    },
    async listTimers() {
      return [];
    },
  };
}

/** A kit that provides the recording scheduler (and an empty budget port, which a scheduler needs). */
const stubSchedulerKit = (book: TimerBook): KitDefinition => ({
  manifest: {
    id: 'stub-scheduler',
    version: '0.1.0',
    needs: { minLevel: 'draft' },
    provides: [SCHEDULER_PORT, BUDGET_PORT],
    requires: [],
    optional: [],
    owns: [],
    collections: [],
    runs: [],
    contributes: [],
    events: { publishes: [], listens: [] },
    configSchema: EMPTY_CONFIG_SCHEMA,
  },
  contracts: { ports: [SCHEDULER_CONTRACT, BUDGET_CONTRACT] },
  create: () => ({ ports: { [SCHEDULER_PORT]: recordingScheduler(book), [BUDGET_PORT]: {} } }),
});

async function boot(config: Record<string, unknown> = {}) {
  const clock = new FakeClock();
  const book: TimerBook = { timers: [], refuse: 0 };
  const { timers } = book;
  const h = await createBaseplateHarness({
    clock,
    level: 'draft',
    levelRules: [],
    kits: [tasksKit, goalsKit, artifactsKit, completionGateKit, toolGatewayKit, stubSchedulerKit(book), independentReviewKit],
    kitConfigs: { 'independent-review': config, tasks: { allowedCreateRoles: ['*'] } },
    driverDefinitions: new Map<string, DriverDefinition>([
      ['store', memoryStoreDriver],
      ['bus', inprocBusDriver],
      ['blobs', memoryBlobsDriver],
    ]),
  });
  const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);
  // Each reviewer slot follows its script, one entry per try, in the order its tasks run.
  const scripts = new Map<number, Script[]>();
  const slotOf = (taskId: string): number => Number(/-r(\d+)(?:-a\d+)?$/.exec(taskId)![1]) - 1;
  tasks.registerExecutor(async (runCtx, task) => {
    const next = scripts.get(slotOf(task.id))?.shift() ?? APPROVE;
    if ('fail' in next) return tasks.transitionTask(runCtx, task.id, 'failed', { haltCode: next.fail });
    if ('queuedUntil' in next) return tasks.transitionTask(runCtx, task.id, 'queued', { notBefore: next.queuedUntil });
    return (await tasks.completeTask(runCtx, task.id, { output: JSON.stringify(next), structuredOutput: next })).task;
  });
  const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'op-1' });
  const review = h.kernel.requirePort<ReviewPort>(REVIEW_PORT);
  /** Runs every queued reviewer task of the review until it settles or nothing is left to run. */
  const runReviewers = async (reviewId: string) => {
    for (let round = 0; round < 10; round++) {
      const current = (await review.getReview(ctx, reviewId))!;
      if (current.status !== 'pending') return current;
      const queued: TaskRecord[] = [];
      for (const id of current.reviewerTaskIds) {
        const t = await tasks.getTask(ctx, id);
        if (t?.status === 'queued') queued.push(t);
      }
      if (queued.length === 0) return current;
      for (const t of queued) await tasks.runTask(ctx, t.id);
      await h.kernel.drainEvents('t1');
    }
    return (await review.getReview(ctx, reviewId))!;
  };
  /** Fires every recorded timer that is due by the test clock, as the scheduler would. */
  const fireDueTimers = async () => {
    const due = timers.filter((t) => t.dueAtMs <= clock.nowMs());
    for (const t of due) timers.splice(timers.indexOf(t), 1);
    for (const timer of due) {
      await h.store.commit({
        tenantId: 't1',
        events: [
          {
            type: EVENT_SIGNAL_RESOLVED,
            source: 'scheduler',
            traceId: ctx.traceId,
            payload: { kind: TIMER_SIGNAL_KIND, ref: timer.id, outcome: 'fired', byClock: true },
          },
        ],
      });
      await h.kernel.drainEvents('t1');
    }
  };
  return { h, clock, ctx, tasks, review, scripts, runReviewers, timers, book, fireDueTimers };
}

describe('@neusym/kit-independent-review: a reviewer whose run failed is asked again', () => {
  it('keeps its default halt codes in step with the manifest', () => {
    assert.deepEqual(kitJson.configSchema.properties.noRetryHaltCodes.default, [...DEFAULT_NO_RETRY_HALT_CODES]);
    assert.equal(kitJson.configSchema.properties.reviewerRetries.default, 1);
    assert.equal(kitJson.configSchema.properties.onMissingVerdict.default, 'escalate');
  });

  it('replaces a reviewer that failed once with the same task, and approves on its verdict', async () => {
    const { h, ctx, tasks, review, scripts, runReviewers } = await boot({ defaultReviewerCount: 2, reviewerRole: 'checker' });
    try {
      const parent = await tasks.createTask(ctx, { prompt: 'produce' });
      scripts.set(0, [{ fail: 'MODEL_EMPTY_REPLY' }, APPROVE]);
      const req = await review.requestReview(ctx, {
        subjectKind: 'task',
        subjectId: 'change-1',
        parentTaskId: parent.id,
        reviewerAgentDefIds: ['checker@v1'],
        reviewerProcedureInput: { session: { baseDir: 'base' } },
      });
      assert.deepEqual([req.reviewerRetries, req.onMissingVerdict], [1, 'escalate'], 'the rules come from the config');
      const done = await runReviewers(req.id);
      assert.equal(done.status, 'approved');
      assert.deepEqual(done.reviewerTaskIds, [`${req.id}-r1-a2`, `${req.id}-r2`]);
      assert.deepEqual(
        done.failedReviewerTasks?.map((f) => [f.reviewerIndex, f.taskId, f.status, f.haltCode, f.replacedBy]),
        [[0, `${req.id}-r1`, 'failed', 'MODEL_EMPTY_REPLY', `${req.id}-r1-a2`]]
      );
      assert.equal(done.reviewerVerdicts.every((v) => v.noVerdict === undefined), true);

      // The replacement is the same task under a new id: prompt, context, input, role, agent and goal.
      const first = (await tasks.getTask(ctx, `${req.id}-r1`))!;
      const second = (await tasks.getTask(ctx, `${req.id}-r1-a2`))!;
      for (const field of ['prompt', 'contextItems', 'outputSchema', 'procedureInput', 'workerRole', 'agentDefId', 'agentDefName', 'goalId'] as const) {
        assert.deepEqual(second[field], first[field], field);
      }
      assert.equal(second.goalId, req.reviewerGoalId, 'its spend goes to the same review goal');
    } finally {
      await h.stop();
    }
  });

  it('also replaces a reviewer whose reply was not a verdict at all', async () => {
    const { h, ctx, review, scripts, runReviewers } = await boot({ defaultReviewerCount: 1 });
    try {
      // An executor fails a task whose reply holds no value that fits its output schema.
      scripts.set(0, [{ fail: 'OUTPUT_SCHEMA_INVALID' }, APPROVE]);
      const done = await runReviewers((await review.requestReview(ctx, { subjectKind: 'task', subjectId: 'c' })).id);
      assert.equal(done.status, 'approved');
      assert.deepEqual(done.failedReviewerTasks?.map((f) => [f.status, f.haltCode]), [['failed', 'OUTPUT_SCHEMA_INVALID']]);
    } finally {
      await h.stop();
    }
  });

  it('never retries a valid verdict, whatever it says', async () => {
    const { h, ctx, review, scripts, runReviewers } = await boot({ defaultReviewerCount: 1, reviewerRetries: 3 });
    try {
      scripts.set(0, [REJECT, APPROVE]);
      const done = await runReviewers((await review.requestReview(ctx, { subjectKind: 'task', subjectId: 'c' })).id);
      assert.equal(done.status, 'rejected');
      assert.equal(done.failedReviewerTasks, undefined);
    } finally {
      await h.stop();
    }
  });

  it('settles a reviewer that always fails disagreed by default, after exactly its retries', async () => {
    const { h, ctx, review, scripts, runReviewers } = await boot({ defaultReviewerCount: 1, reviewerRetries: 2 });
    try {
      scripts.set(0, [{ fail: 'CRASH' }, { fail: 'CRASH' }, { fail: 'CRASH' }, APPROVE]);
      const req = await review.requestReview(ctx, { subjectKind: 'task', subjectId: 'c' });
      const done = await runReviewers(req.id);
      assert.equal(done.status, 'disagreed');
      assert.deepEqual(done.failedReviewerTasks?.map((f) => f.taskId), [`${req.id}-r1`, `${req.id}-r1-a2`]);
      assert.deepEqual(done.reviewerTaskIds, [`${req.id}-r1-a3`]);
      assert.deepEqual(done.reviewerVerdicts[0]?.noVerdict, { status: 'failed', haltCode: 'CRASH' });
      assert.equal(done.reviewerVerdicts[0]?.verdict, 'escalate');
    } finally {
      await h.stop();
    }
  });

  it('settles a reviewer that always fails rejected under onMissingVerdict "reject", naming the reviewer and its halt code', async () => {
    const { h, ctx, tasks, review, scripts, runReviewers } = await boot({ defaultReviewerCount: 2, onMissingVerdict: 'reject' });
    try {
      scripts.set(1, [{ fail: 'CRASH_A' }, { fail: 'CRASH_B' }]);
      const parent = await tasks.createTask(ctx, { prompt: 'produce' });
      const req = await review.requestReview(ctx, { subjectKind: 'task', subjectId: 'c', parentTaskId: parent.id });
      const done = await runReviewers(req.id);
      assert.equal(done.status, 'rejected', 'one approval and one missing verdict reject; nothing waits for a person');
      const missing = done.reviewerVerdicts.find((v) => v.reviewerIndex === 1)!;
      assert.deepEqual(missing.noVerdict, { status: 'failed', haltCode: 'CRASH_B' });
      assert.match(missing.findings[0]!.summary, /reviewer 2.*CRASH_B|CRASH_B.*reviewer 2/);
      assert.equal((await h.kernel.readEvents('t1')).filter((e) => e.type === EVENT_REVIEW_COMPLETED).length, 1);

      // The findings artifact (saved for the requesting task) holds the halt code of every failed try.
      const asParent = h.kernel.createContext({ tenantId: 't1', actorId: 'op-1', taskId: parent.id });
      const artifacts = h.kernel.requirePort<ArtifactsPort>(ARTIFACTS_PORT);
      const rt = { handles: { requirePort: () => artifacts, getPort: () => undefined } } as unknown as IndependentReviewRuntime;
      const id = (await ensureFindingsArtifact(rt, asParent, done))!;
      const doc = JSON.parse((await artifacts.getArtifactContent(asParent, id))!.text!) as {
        reviewers: { reviewerIndex: number; noVerdict?: { haltCode?: string } }[];
        failedAttempts: { reviewerIndex: number; haltCode?: string }[];
      };
      assert.deepEqual(doc.failedAttempts.map((f) => [f.reviewerIndex, f.haltCode]), [[1, 'CRASH_A']]);
      assert.equal(doc.reviewers.find((r) => r.reviewerIndex === 1)?.noVerdict?.haltCode, 'CRASH_B');
    } finally {
      await h.stop();
    }
  });

  it('approves without a reviewer that gave no verdict when the others reach the quorum, in either mode', async () => {
    const { h, ctx, review, scripts, runReviewers } = await boot({
      defaultReviewerCount: 3,
      quorumMode: 'majority',
      reviewerRetries: 0,
      onMissingVerdict: 'reject',
    });
    try {
      scripts.set(2, [{ fail: 'CRASH' }]);
      const done = await runReviewers((await review.requestReview(ctx, { subjectKind: 'task', subjectId: 'c' })).id);
      assert.equal(done.status, 'approved');
      assert.equal(done.reviewerVerdicts.filter((v) => v.verdict === 'approve').length, 2, 'the missing verdict did not count');
    } finally {
      await h.stop();
    }
  });

  it('gives no replacement for a halt code another try cannot help, nor when retries are off', async () => {
    const { h, ctx, review, scripts, runReviewers } = await boot({ defaultReviewerCount: 1 });
    try {
      for (const code of ['BUDGET_TOKENS_EXCEEDED', 'KILL_SWITCH_ACTIVE', 'AGENT_DEF_NOT_FOUND', 'CLI_ADAPTER_NOT_FOUND']) {
        scripts.set(0, [{ fail: code }]);
        const done = await runReviewers((await review.requestReview(ctx, { subjectKind: 'task', subjectId: code })).id);
        assert.deepEqual([done.status, done.failedReviewerTasks, done.reviewerVerdicts[0]?.noVerdict?.haltCode], ['disagreed', undefined, code], code);
      }
    } finally {
      await h.stop();
    }
    const off = await boot({ defaultReviewerCount: 1, reviewerRetries: 0, noRetryHaltCodes: ['ONLY_THIS'] });
    try {
      off.scripts.set(0, [{ fail: 'CRASH' }]);
      const done = await off.runReviewers((await off.review.requestReview(off.ctx, { subjectKind: 'task', subjectId: 'c' })).id);
      assert.deepEqual([done.status, done.failedReviewerTasks], ['disagreed', undefined]);
    } finally {
      await off.h.stop();
    }
  });

  it('never replaces a reviewer someone stopped, nor one another actor ended, whose rights a replacement would get', async () => {
    const { h, ctx, tasks, review } = await boot({ defaultReviewerCount: 1, noRetryHaltCodes: ['ONLY_THIS'] });
    try {
      const operator = h.kernel.createContext({ tenantId: 't1', actorId: 'root-operator' });
      for (const [by, haltCode] of [[operator, 'TASK_CANCELLED'], [ctx, 'TASK_CANCELLED'], [operator, 'STALLED']] as const) {
        const req = await review.requestReview(ctx, { subjectKind: 'task', subjectId: `${by.actorId}-${haltCode}` });
        await tasks.transitionTask(by, `${req.id}-r1`, 'halted', { haltCode });
        await h.kernel.drainEvents('t1');
        const done = (await review.getReview(ctx, req.id))!;
        assert.deepEqual([done.status, done.failedReviewerTasks, done.reviewerVerdicts[0]?.noVerdict?.haltCode], ['disagreed', undefined, haltCode]);
        assert.equal(await tasks.getTask(ctx, `${req.id}-r1-a2`), undefined);
      }
    } finally {
      await h.stop();
    }
  });

  it('gives a replacement the failed task\'s actor and capture', async () => {
    const { h, tasks, review, scripts } = await boot({ defaultReviewerCount: 1 });
    try {
      const agent = h.kernel.createContext({ tenantId: 't1', actorId: 'agent-writer', capture: 'metadata' });
      scripts.set(0, [{ fail: 'CRASH' }]);
      const req = await review.requestReview(agent, { subjectKind: 'task', subjectId: 'c' });
      await tasks.runTask(agent, `${req.id}-r1`);
      await h.kernel.drainEvents('t1');
      const second = await tasks.getTask(agent, `${req.id}-r1-a2`);
      assert.deepEqual([second?.status, second?.actorId, second?.capture], ['queued', 'agent-writer', 'metadata']);
    } finally {
      await h.stop();
    }
  });

  it('takes the retry rules from the config only, never from a review.request call', async () => {
    const { h, ctx } = await boot({ defaultReviewerCount: 1 });
    try {
      const tools = h.kernel.requirePort<ToolsPort>(TOOLS_PORT);
      for (const extra of [{ reviewerRetries: 3 }, { onMissingVerdict: 'reject' }, { noRetryHaltCodes: [] }]) {
        const res = await tools.invoke(ctx, { toolName: REVIEW_REQUEST_TOOL, args: { subjectKind: 'task', subjectId: 'c', ...extra }, modelFree: true });
        assert.notEqual(res.status, 'ok', JSON.stringify(extra));
      }
    } finally {
      await h.stop();
    }
  });

  it('gives a replacement the full timeout, and never times out a reviewer only because it waited for a provider limit', async () => {
    const { h, clock, ctx, tasks, review, scripts, timers, fireDueTimers } = await boot({ defaultReviewerCount: 1, reviewTimeoutMs: 60_000 });
    try {
      // A replacement made late in the first try's time gets the whole timeout from its creation.
      scripts.set(0, [{ fail: 'CRASH' }, APPROVE]);
      const req = await review.requestReview(ctx, { subjectKind: 'task', subjectId: 'c' });
      assert.deepEqual(timers.map((t) => t.id), [`review-timeout:${req.id}`]);
      clock.advance(50_000);
      await tasks.runTask(ctx, `${req.id}-r1`);
      await h.kernel.drainEvents('t1');
      const replaced = (await review.getReview(ctx, req.id))!;
      assert.deepEqual([replaced.expiresAtMs, replaced.reviewTimeoutMs], [clock.nowMs() + 60_000, 60_000]);
      clock.advance(20_000);
      await fireDueTimers();
      assert.equal((await review.getReview(ctx, req.id))?.status, 'pending', 'the first deadline passed, the replacement still has time');
      await tasks.runTask(ctx, `${req.id}-r1-a2`);
      await h.kernel.drainEvents('t1');
      assert.equal((await review.getReview(ctx, req.id))?.status, 'approved');

      // A reviewer that waits in the queue for a limit to reset gets the full timeout from the reset.
      const resetAt = clock.nowMs() + 4 * 3_600_000;
      scripts.set(0, [{ queuedUntil: new Date(resetAt).toISOString() }, APPROVE]);
      const limited = await review.requestReview(ctx, { subjectKind: 'task', subjectId: 'd' });
      await tasks.runTask(ctx, `${limited.id}-r1`);
      await h.kernel.drainEvents('t1');
      clock.advance(61_000);
      await fireDueTimers();
      const waiting = (await review.getReview(ctx, limited.id))!;
      assert.deepEqual([waiting.status, waiting.expiresAtMs], ['pending', resetAt + 60_000]);
      clock.advance(resetAt - clock.nowMs() + 1_000);
      await tasks.runTask(ctx, `${limited.id}-r1`);
      await h.kernel.drainEvents('t1');
      assert.equal((await review.getReview(ctx, limited.id))?.status, 'approved');
    } finally {
      await h.stop();
    }
  });

  it('never loses a deadline: a review whose timer could not be set is refused, and a moved deadline gets its timer later', async () => {
    const { h, clock, ctx, tasks, review, scripts, timers, book, fireDueTimers } = await boot({ defaultReviewerCount: 1, reviewTimeoutMs: 60_000 });
    try {
      book.refuse = 1;
      await assert.rejects(review.requestReview(ctx, { subjectKind: 'task', subjectId: 'a' }), { code: 'QUEUE_UNAVAILABLE' });
      assert.deepEqual(await review.listReviews(ctx, {}), []);
      assert.deepEqual(await tasks.listTasks!(ctx, {}), [], 'no reviewer works for a review that is not there');

      // The timer of a replacement's deadline is refused: the first deadline's timer sets it.
      scripts.set(0, [{ fail: 'CRASH' }]);
      const req = await review.requestReview(ctx, { subjectKind: 'task', subjectId: 'c' });
      clock.advance(50_000);
      book.refuse = 1;
      await tasks.runTask(ctx, `${req.id}-r1`);
      await h.kernel.drainEvents('t1');
      assert.equal(book.refuse, 0, 'the scheduler was asked, and refused');
      const moved = (await review.getReview(ctx, req.id))!.expiresAtMs!;
      assert.deepEqual(timers.map((t) => t.id), [`review-timeout:${req.id}`]);
      clock.advance(10_000);
      await fireDueTimers();
      assert.deepEqual(timers, [{ id: `review-timeout:${req.id}@${moved}`, dueAtMs: moved }]);
      clock.advance(50_000);
      await fireDueTimers();
      assert.equal((await review.getReview(ctx, req.id))?.status, 'timed_out', 'the replacement never answered');

      // The same when the deadline moves for a provider limit, as its own timer fires.
      const resetAt = clock.nowMs() + 3_600_000;
      scripts.set(0, [{ queuedUntil: new Date(resetAt).toISOString() }]);
      const limited = await review.requestReview(ctx, { subjectKind: 'task', subjectId: 'd' });
      await tasks.runTask(ctx, `${limited.id}-r1`);
      await h.kernel.drainEvents('t1');
      clock.advance(61_000);
      book.refuse = 1;
      await fireDueTimers();
      for (let i = 0; i < 5 && timers.length === 0; i++) {
        clock.advance(60_000);
        await h.kernel.drainEvents('t1');
      }
      assert.deepEqual(timers, [{ id: `review-timeout:${limited.id}@${resetAt + 60_000}`, dueAtMs: resetAt + 60_000 }]);
    } finally {
      await h.stop();
    }
  });

  it('settles a review that times out rejected under onMissingVerdict "reject", timed_out by default', async () => {
    for (const mode of ['escalate', 'reject'] as const) {
      const { h, clock, ctx, review, fireDueTimers, tasks } = await boot({ defaultReviewerCount: 2, reviewTimeoutMs: 1_000, onMissingVerdict: mode });
      try {
        const req = await review.requestReview(ctx, { subjectKind: 'task', subjectId: 'c' });
        await tasks.runTask(ctx, `${req.id}-r1`);
        await h.kernel.drainEvents('t1');
        clock.advance(2_000);
        await fireDueTimers();
        const done = (await review.getReview(ctx, req.id))!;
        if (mode === 'escalate') {
          assert.equal(done.status, 'timed_out');
        } else {
          assert.equal(done.status, 'rejected');
          const missing = done.reviewerVerdicts.find((v) => v.reviewerIndex === 1)!;
          assert.deepEqual(missing.noVerdict, { status: 'queued', haltCode: CODE_INDEPENDENT_REVIEW_TIMED_OUT });
          assert.match(missing.findings[0]!.summary, /Reviewer 2/);
          const signals = (await h.kernel.readEvents('t1')).filter((e) => e.type === EVENT_SIGNAL_RESOLVED);
          assert.ok(signals.some((e) => (e.payload as { ref?: string; outcome?: string }).ref === req.id && (e.payload as { outcome?: string }).outcome === 'rejected'));
        }
      } finally {
        await h.stop();
      }
    }
  });
});
