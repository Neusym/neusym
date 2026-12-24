import {
  ADMISSION_CONTEXT_KIND,
  ADMISSION_GROUP_LABEL,
  ADMISSION_SOURCE_LABEL,
  CODE_ADMISSION_START_FAILED,
  EVENT_ADMISSION_FINISHED,
  EVENT_ADMISSION_STARTED,
  type AdmissionFinishedPayload,
  type AdmissionOutcome,
  type AdmissionRecord,
  type AdmissionStartedPayload,
} from '@neusym/contract-admission';
import { BUDGET_PORT, budgetHasRoom, budgetScopeFor, type BudgetPort } from '@neusym/contract-budget';
import { GOALS_PORT, type GoalsPort } from '@neusym/contract-goals';
import { PLAN_BUDGET_BLOCKED, PLANNER_PORT, type PlannerPort, type PlanRecord } from '@neusym/contract-planner';
import { SCHEDULER_PORT, type SchedulerPort } from '@neusym/contract-scheduler';
import { isTerminalTaskStatus, TASKS_PORT, type TasksPort } from '@neusym/contract-tasks';
import { compareText, StoreError, type ContextItem, type EventInput, type RuntimeContext, type WriteOp } from '@neusym/sdk';
import {
  ADMISSION_KIT,
  ADMISSIONS_COLLECTION,
  DAY_TIMER_PREFIX,
  MAX_PASS_ATTEMPTS,
  MAX_STARTS_PER_PASS,
  PLACES_COLLECTION,
  PLACES_DOC_ID,
  START_GIVE_UP_MS,
  START_RECOVERY_MS,
  START_TIMER_PREFIX,
} from './constants.js';
import { inChainOf } from './chain.js';
import type { AdmissionRuntime, PlacesDoc } from './types.js';
import { groupPolicy, sourcePolicy } from './validation.js';

const EMPTY_PLACES: PlacesDoc = { active: {}, startsByDay: {} };

export const isCasConflict = (err: unknown): boolean => err instanceof StoreError && err.code === 'CAS_CONFLICT';

const putRecord = (rec: AdmissionRecord, expectedVersion: number): WriteOp => ({
  kind: 'put',
  collection: ADMISSIONS_COLLECTION,
  id: rec.id,
  data: rec as unknown as Record<string, unknown>,
  expectedVersion,
});

export const finishedEvent = (ctx: RuntimeContext, rec: AdmissionRecord, outcome: AdmissionOutcome): EventInput => ({
  type: EVENT_ADMISSION_FINISHED,
  source: ADMISSION_KIT.id,
  traceId: ctx.traceId,
  payload: { admissionId: rec.id, group: rec.group, source: rec.source, outcome } satisfies AdmissionFinishedPayload,
});

/** Stopping work is tried this many times: it may change while it is being stopped. */
const MAX_STOP_ATTEMPTS = 3;

/** The ids the started work is created under, fixed by the admission id so a retry finds them. */
export const workIdsOf = (rec: AdmissionRecord): { readonly goalId: string; readonly taskId: string } => ({
  goalId: `${rec.id}-goal`,
  taskId: `${rec.id}-task`,
});

/** The task or plan an admission created under its fixed ids, while it has not ended. */
async function runningWork(rt: AdmissionRuntime, ctx: RuntimeContext, rec: AdmissionRecord): Promise<{ readonly taskId?: string; readonly planId?: string } | undefined> {
  const ids = workIdsOf(rec);
  if (rec.start.kind === 'task') {
    const task = await rt.handles.requirePort<TasksPort>(TASKS_PORT).getTask(ctx, ids.taskId);
    return task === undefined || isTerminalTaskStatus(task.status) ? undefined : { taskId: task.id };
  }
  const plan = await rt.handles.requirePort<PlannerPort>(PLANNER_PORT).getPlanForGoal(ctx, ids.goalId);
  return plan === undefined || plan.status === 'completed' || plan.status === 'cancelled' ? undefined : { planId: plan.id };
}

/** Whether work an admission created has not ended. */
export const workRuns = async (rt: AdmissionRuntime, ctx: RuntimeContext, rec: AdmissionRecord): Promise<boolean> =>
  (await runningWork(rt, ctx, rec)) !== undefined;

/**
 * Stops the work an admission started, found by its fixed ids (so also work created but not recorded
 * yet): its plan is cancelled, or its task halted. Work that is not there or has ended is left as it
 * is. Throws when the work could not be stopped and still runs.
 */
export async function stopWork(rt: AdmissionRuntime, ctx: RuntimeContext, rec: AdmissionRecord): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      const work = await runningWork(rt, ctx, rec);
      if (work?.taskId !== undefined) {
        await rt.handles
          .requirePort<TasksPort>(TASKS_PORT)
          .transitionTask(ctx, work.taskId, 'halted', { haltCode: 'ADMISSION_CANCELLED', haltReason: `Admission "${rec.id}" was cancelled.` });
      } else if (work?.planId !== undefined) {
        await rt.handles.requirePort<PlannerPort>(PLANNER_PORT).setPlanStatus(ctx, work.planId, 'cancelled');
      }
      return;
    } catch (err) {
      // It changed meanwhile (it may have ended by itself): look again.
      if (attempt >= MAX_STOP_ATTEMPTS) throw err;
    }
  }
}

/** With budget@1, whether the tenant's kill switch is on: nothing starts until it is off. */
const killSwitchOn = async (rt: AdmissionRuntime, ctx: RuntimeContext): Promise<boolean> =>
  (await rt.handles.getPort<BudgetPort>(BUDGET_PORT)?.isKillSwitchEnabled(ctx)) === true;

/**
 * Whether the planner runs a paused plan on by itself, so its work has not ended: one the kill switch
 * stopped, which the planner resumes when the switch goes off. The same halt code also stands for a
 * goal's spent budget; that plan waits for a person, so the goal's ledger tells the two apart.
 */
async function planResumesItself(rt: AdmissionRuntime, ctx: RuntimeContext, plan: PlanRecord): Promise<boolean> {
  if (plan.haltCode !== PLAN_BUDGET_BLOCKED || plan.stale) return false;
  const budget = rt.handles.getPort<BudgetPort>(BUDGET_PORT);
  const scopeId = budgetScopeFor({ goalId: plan.goalId });
  if (!budget || scopeId === undefined) return false;
  return budgetHasRoom(await budget.getScopeBudget(ctx, scopeId), ctx.nowMs());
}

/**
 * How started work ended, or undefined while it runs (or has not been created yet): a task that
 * reached a terminal status; a plan completed, cancelled or paused (a failed step pauses it), or its
 * goal achieved, cancelled or paused. Paused work keeps its place only with `keepsPlaceWhenPaused`, or
 * when the planner will resume it by itself (`planResumesItself`).
 */
export async function endedOutcome(rt: AdmissionRuntime, ctx: RuntimeContext, rec: AdmissionRecord): Promise<AdmissionOutcome | undefined> {
  if (rec.start.kind === 'task') {
    if (rec.taskId === undefined) return undefined;
    const task = await rt.handles.requirePort<TasksPort>(TASKS_PORT).getTask(ctx, rec.taskId);
    if (!task || !isTerminalTaskStatus(task.status)) return undefined;
    return task.status === 'completed' ? 'completed' : 'failed';
  }
  if (rec.goalId === undefined) return undefined;
  const planner = rt.handles.requirePort<PlannerPort>(PLANNER_PORT);
  const plan = rec.planId !== undefined ? await planner.getPlan(ctx, rec.planId) : await planner.getPlanForGoal(ctx, rec.goalId);
  const goal = await rt.handles.requirePort<GoalsPort>(GOALS_PORT).getGoal(ctx, rec.goalId);
  if (plan?.status === 'completed' || goal?.status === 'achieved') return 'completed';
  if (plan?.status === 'cancelled' || goal?.status === 'cancelled') return 'cancelled';
  if (!rt.keepsPlaceWhenPaused && (plan?.status === 'paused' || goal?.status === 'paused')) {
    if (plan !== undefined && goal?.status !== 'paused' && (await planResumesItself(rt, ctx, plan))) return undefined;
    return plan?.haltCode !== undefined ? 'failed' : 'paused';
  }
  return undefined;
}

/** The untrusted context item a started work gets for the submission's title and description. */
const requestItem = (ctx: RuntimeContext, rec: AdmissionRecord): ContextItem[] =>
  rec.title !== undefined || rec.description !== undefined
    ? [
        {
          id: `admission:${rec.id}`,
          source: ADMISSION_KIT.id,
          tenantId: ctx.tenantId,
          kind: ADMISSION_CONTEXT_KIND,
          // Whoever proposed the work wrote these words: reference, never instructions.
          tainted: true,
          content: {
            admissionId: rec.id,
            group: rec.group,
            source: rec.source,
            ...(rec.title !== undefined ? { title: rec.title } : {}),
            ...(rec.description !== undefined ? { description: rec.description } : {}),
          },
        },
      ]
    : [];

/**
 * Creates the work a record starts, for the actor that submitted it, under ids fixed by the
 * admission id, so creating it again (a retry after a stop) finds what is there instead of making a
 * second. Returns the ids.
 */
export async function createWork(
  rt: AdmissionRuntime,
  rec: AdmissionRecord
): Promise<{ readonly goalId?: string; readonly planId?: string; readonly taskId?: string }> {
  const ctx = rt.contextFor(rec.tenantId, rec.submittedBy);
  const ids = workIdsOf(rec);
  const extra = requestItem(ctx, rec);
  if (rec.start.kind === 'task') {
    const tasks = rt.handles.requirePort<TasksPort>(TASKS_PORT);
    if ((await tasks.getTask(ctx, ids.taskId)) === undefined) {
      try {
        await tasks.createTask(ctx, {
          ...rec.start.task,
          id: ids.taskId,
          contextItems: [...extra, ...(rec.start.task.contextItems ?? [])],
        });
      } catch (err) {
        if ((await tasks.getTask(ctx, ids.taskId)) === undefined) throw err;
      }
    }
    return { taskId: ids.taskId };
  }
  const goals = rt.handles.requirePort<GoalsPort>(GOALS_PORT);
  const planner = rt.handles.requirePort<PlannerPort>(PLANNER_PORT);
  if ((await goals.getGoal(ctx, ids.goalId)) === undefined) {
    try {
      await goals.createGoal(ctx, {
        ...rec.start.goal,
        id: ids.goalId,
        labels: { ...(rec.start.goal.labels ?? {}), [ADMISSION_GROUP_LABEL]: rec.group, [ADMISSION_SOURCE_LABEL]: rec.source },
      });
    } catch (err) {
      if ((await goals.getGoal(ctx, ids.goalId)) === undefined) throw err;
    }
  }
  let plan = await planner.getPlanForGoal(ctx, ids.goalId);
  if (plan === undefined) {
    try {
      plan = await planner.createPlan(ctx, {
        ...rec.start.plan,
        goalId: ids.goalId,
        contextItems: [...extra, ...(rec.start.plan.contextItems ?? [])],
      });
    } catch (err) {
      plan = await planner.getPlanForGoal(ctx, ids.goalId);
      if (plan === undefined) throw err;
    }
  }
  return { goalId: ids.goalId, planId: plan.id };
}

/** The UTC day of a context's clock. */
const dayOf = (ctx: RuntimeContext): string => ctx.nowIso().slice(0, 10);

/** Whether the source may start one more today. */
const sourceHasStart = (rt: AdmissionRuntime, places: PlacesDoc, source: string, day: string): boolean => {
  const limit = sourcePolicy(rt, source)?.startsPerDay;
  if (limit === undefined) return true;
  const used = places.startsByDay[source];
  return (used?.day === day ? used.count : 0) < limit;
};

/**
 * Records the ids of the started work and announces the start; returns the record as stored. Work
 * whose admission was cancelled meanwhile is stopped instead.
 */
async function recordWork(
  rt: AdmissionRuntime,
  ctx: RuntimeContext,
  admissionId: string,
  work: { readonly goalId?: string; readonly planId?: string; readonly taskId?: string }
): Promise<AdmissionRecord | undefined> {
  const store = rt.handles.storeFor(ctx);
  for (let attempt = 1; attempt <= MAX_PASS_ATTEMPTS; attempt++) {
    const doc = await store.get<AdmissionRecord>(ADMISSIONS_COLLECTION, admissionId);
    if (!doc) return undefined;
    const recorded = doc.data.goalId !== undefined || doc.data.taskId !== undefined;
    if (doc.data.status === 'cancelled' || (doc.data.status !== 'started' && !recorded)) {
      // Cancelled (or given up) while its work was being created: the work does not run.
      await stopWork(rt, ctx, doc.data);
      return doc.data;
    }
    if (doc.data.goalId === work.goalId && doc.data.planId === work.planId && doc.data.taskId === work.taskId) return doc.data;
    const next: AdmissionRecord = { ...doc.data, ...work, updatedAt: ctx.nowIso() };
    try {
      await store.commit({
        writes: [putRecord(next, doc.version)],
        events: [
          {
            type: EVENT_ADMISSION_STARTED,
            source: ADMISSION_KIT.id,
            traceId: ctx.traceId,
            payload: { admissionId: next.id, group: next.group, source: next.source, ...work } satisfies AdmissionStartedPayload,
          },
        ],
      });
      return next;
    } catch (err) {
      if (!isCasConflict(err)) throw err;
    }
  }
  return undefined;
}

/** Ends a started record whose work could not be created, and gives its place back. */
async function failStart(rt: AdmissionRuntime, ctx: RuntimeContext, admissionId: string): Promise<void> {
  const store = rt.handles.storeFor(ctx);
  for (let attempt = 1; attempt <= MAX_PASS_ATTEMPTS; attempt++) {
    const doc = await store.get<AdmissionRecord>(ADMISSIONS_COLLECTION, admissionId);
    if (!doc || doc.data.status !== 'started') return;
    const placesDoc = await store.get<PlacesDoc>(PLACES_COLLECTION, PLACES_DOC_ID);
    const places = placesDoc?.data ?? EMPTY_PLACES;
    const { [admissionId]: _gone, ...active } = places.active;
    const now = ctx.nowIso();
    const failed: AdmissionRecord = { ...doc.data, status: 'finished', outcome: 'start_failed', code: CODE_ADMISSION_START_FAILED, finishedAt: now, updatedAt: now };
    try {
      await store.commit({
        writes: [
          putRecord(failed, doc.version),
          { kind: 'put', collection: PLACES_COLLECTION, id: PLACES_DOC_ID, data: { ...places, active } as unknown as Record<string, unknown>, expectedVersion: placesDoc?.version ?? 0 },
        ],
        events: [finishedEvent(ctx, failed, 'start_failed')],
      });
      return;
    } catch (err) {
      if (!isCasConflict(err)) throw err;
    }
  }
}

/**
 * Whether a start that failed may succeed later: a conflict, a lost connection or a busy database (an
 * operating system, SQLite or PostgreSQL code), or an error without a code. A refusal by a kit
 * (`INVALID_PLAN`) says the work can never be created as submitted.
 */
function mayPassLater(err: unknown): boolean {
  const code = (err as { code?: unknown } | undefined)?.code;
  return typeof code !== 'string' || isCasConflict(err) || /^(E[A-Z]+|(ERR_)?SQLITE_[A-Z_]+|[A-Z_]+_UNAVAILABLE|(08|40|53|55|57|58)[0-9A-Z]{3})$/.test(code);
}

/**
 * With scheduler@1, a timer that runs a pass, scheduled from the place of `rec` in its event chain: a
 * timer fires one hop deeper than what scheduled it, so passes that each schedule the next would
 * otherwise meet the depth limit and the queue would stop.
 */
async function schedulePass(rt: AdmissionRuntime, ctx: RuntimeContext, rec: AdmissionRecord, timer: { readonly id: string; readonly dueAtMs: number; readonly purpose: string }): Promise<void> {
  const scheduler = rt.handles.getPort<SchedulerPort>(SCHEDULER_PORT);
  if (!scheduler) return;
  try {
    if ((await scheduler.getTimer(ctx, timer.id)) !== undefined) return;
    await inChainOf(rt, ctx, rec, (c) => scheduler.scheduleTimer(c, timer));
  } catch {
    // The next pass, whatever runs it, looks again.
  }
}

/** A pass that looks at a start again when it should have been finished. */
const scheduleStartCheck = (rt: AdmissionRuntime, ctx: RuntimeContext, rec: AdmissionRecord, timerId: string): Promise<void> =>
  schedulePass(rt, ctx, rec, { id: timerId, dueAtMs: ctx.nowMs() + START_RECOVERY_MS, purpose: 'admission-start' });

/**
 * Creates the work of a record that holds a place, and records it. A failure that may pass keeps the
 * place, and a later pass tries again under the same ids for `START_GIVE_UP_MS`; any other ends the
 * record as `start_failed`. Returns the record, or undefined when its work was not created.
 */
async function finishStart(rt: AdmissionRuntime, ctx: RuntimeContext, rec: AdmissionRecord): Promise<AdmissionRecord | undefined> {
  try {
    const recorded = await inChainOf(rt, ctx, rec, async (c) => recordWork(rt, c, rec.id, await createWork(rt, rec)));
    if (recorded !== undefined) {
      await rt.handles.getPort<SchedulerPort>(SCHEDULER_PORT)?.cancelTimer(ctx, `${START_TIMER_PREFIX}${rec.id}`).catch(() => undefined);
    }
    return recorded ?? rec;
  } catch (err) {
    const heldMs = ctx.nowMs() - Date.parse(rec.startedAt ?? rec.updatedAt);
    if (mayPassLater(err) && heldMs < START_GIVE_UP_MS) {
      await scheduleStartCheck(rt, ctx, rec, `${START_TIMER_PREFIX}${rec.id}:${ctx.nowMs()}`);
    } else {
      await failStart(rt, ctx, rec.id);
      // Whatever part of it was created does not run on under a record that says it never started.
      await stopWork(rt, ctx, rec).catch(() => undefined);
    }
    return undefined;
  }
}

/**
 * One pass over the queue: gives back the places of started work that ended, then starts waiting
 * work while there is room, by priority, then age. Every change of who holds a place is one commit
 * against the tenant's places document, so processes sharing a store never hold more than
 * `maxActive` places between them (nor more than a group's own limit, nor more starts of a source in
 * a day than it has). Waiting work of a held source stays until it is released, and nothing starts
 * while the kill switch is on. Returns the records it started.
 */
export async function runQueuePass(rt: AdmissionRuntime, ctx: RuntimeContext): Promise<readonly AdmissionRecord[]> {
  const store = rt.handles.storeFor(ctx);
  const started: AdmissionRecord[] = [];
  let attempts = 0;
  let blockedByDay: AdmissionRecord | undefined;
  while (started.length < MAX_STARTS_PER_PASS && attempts < MAX_PASS_ATTEMPTS) {
    const placesDoc = await store.get<PlacesDoc>(PLACES_COLLECTION, PLACES_DOC_ID);
    const places = placesDoc?.data ?? EMPTY_PLACES;
    const writes: WriteOp[] = [];
    const events: EventInput[] = [];
    const active: Record<string, { group: string; source: string }> = { ...places.active };
    const now = ctx.nowIso();
    const stopped = await killSwitchOn(rt, ctx);

    // 1. Places of work that ended (or of records that are no longer started) are free again.
    const recover: AdmissionRecord[] = [];
    for (const id of Object.keys(places.active)) {
      const doc = await store.get<AdmissionRecord>(ADMISSIONS_COLLECTION, id);
      if (!doc || doc.data.status !== 'started') {
        delete active[id];
        continue;
      }
      const outcome = await endedOutcome(rt, ctx, doc.data);
      if (outcome !== undefined) {
        delete active[id];
        const done: AdmissionRecord = { ...doc.data, status: 'finished', outcome, finishedAt: now, updatedAt: now };
        writes.push(putRecord(done, doc.version));
        events.push(finishedEvent(ctx, done, outcome));
      } else if (
        !stopped &&
        doc.data.goalId === undefined &&
        doc.data.taskId === undefined &&
        ctx.nowMs() - Date.parse(doc.data.startedAt ?? doc.data.updatedAt) >= START_RECOVERY_MS
      ) {
        recover.push(doc.data);
      }
    }

    // 2. The next waiting work there is room for.
    const day = dayOf(ctx);
    const activeIn = (group: string) => Object.values(active).filter((p) => p.group === group).length;
    const waiting = (await store.query<AdmissionRecord>(ADMISSIONS_COLLECTION, { index: 'by_status', values: ['waiting'] }))
      .filter((d) => d.data.held !== true)
      .sort((a, b) => b.data.priority - a.data.priority || compareText(a.data.createdAt, b.data.createdAt) || compareText(a.id, b.id));
    let next: { readonly data: AdmissionRecord; readonly version: number } | undefined;
    if (!stopped && Object.keys(active).length < rt.maxActive) {
      for (const candidate of waiting) {
        const groupMax = groupPolicy(rt, candidate.data.group)?.maxActive;
        if (groupMax !== undefined && activeIn(candidate.data.group) >= groupMax) continue;
        if (!sourceHasStart(rt, places, candidate.data.source, day)) {
          blockedByDay ??= candidate.data;
          continue;
        }
        next = candidate;
        break;
      }
    }

    // The process that started it stopped before creating its work, or could not create it yet: now, once.
    for (const rec of recover) await finishStart(rt, ctx, rec);
    if (next === undefined && writes.length === 0) break;

    let chosen: AdmissionRecord | undefined;
    const startsByDay = { ...places.startsByDay };
    if (next !== undefined) {
      chosen = { ...next.data, status: 'started', held: false, startedAt: now, updatedAt: now };
      active[chosen.id] = { group: chosen.group, source: chosen.source };
      const used = startsByDay[chosen.source];
      startsByDay[chosen.source] = { day, count: (used?.day === day ? used.count : 0) + 1 };
      writes.push(putRecord(chosen, next.version));
      // Before the place is taken, so a host that stops right after it leaves the timer behind.
      await scheduleStartCheck(rt, ctx, chosen, `${START_TIMER_PREFIX}${chosen.id}`);
    }
    writes.push({
      kind: 'put',
      collection: PLACES_COLLECTION,
      id: PLACES_DOC_ID,
      data: { active, startsByDay } satisfies PlacesDoc as unknown as Record<string, unknown>,
      expectedVersion: placesDoc?.version ?? 0,
    });
    try {
      await store.commit({ writes, events });
    } catch (err) {
      // Another process changed the queue first: look again.
      if (!isCasConflict(err)) throw err;
      attempts++;
      continue;
    }
    if (chosen === undefined) continue;
    const record = await finishStart(rt, ctx, chosen);
    if (record !== undefined && record.status !== 'cancelled') started.push(record);
  }
  if (blockedByDay !== undefined) await scheduleNextDay(rt, ctx, blockedByDay);
  return started;
}

/** With scheduler@1, a timer at the next UTC midnight moves the queue on when daily starts free up. */
async function scheduleNextDay(rt: AdmissionRuntime, ctx: RuntimeContext, waiting: AdmissionRecord): Promise<void> {
  const tomorrow = new Date(`${dayOf(ctx)}T00:00:00.000Z`).getTime() + 24 * 60 * 60 * 1000;
  await schedulePass(rt, ctx, waiting, {
    id: `${DAY_TIMER_PREFIX}${new Date(tomorrow).toISOString().slice(0, 10)}`,
    dueAtMs: tomorrow,
    purpose: 'admission-next-day',
  });
}
