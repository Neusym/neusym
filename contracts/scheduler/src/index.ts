import assert from 'node:assert/strict';
import type { CompositionDiagnostic, CompositionRule, EventContract, PortContract, RuntimeContext } from '@neusym/sdk';
import contractJson from '../contract.json' with { type: 'json' };

export const SCHEDULER_PORT = 'scheduler@1' as const;
export const EVENT_SCHEDULE_TICK = 'schedule.tick' as const;

export const SCHEDULER_EVENTS: readonly EventContract[] = (contractJson.events ?? []) as readonly EventContract[];

export interface ScheduleTickPayload {
  readonly scheduleId: string;
  readonly scheduleKey: string;
  readonly tickCount: number;
  readonly dueAtMs: number;
  readonly purpose?: string;
}

/** The `signal.resolved` kind a timer publishes when it fires; its `ref` is the timer id. */
export const TIMER_SIGNAL_KIND = 'timer' as const;
/** The `signal.resolved` outcome of a timer that fired. */
export const TIMER_FIRED = 'fired' as const;

/**
 * The tool a scheduler provider may register (opt-in) so an agent can pause its own run until a time
 * passes: the call parks the run on a timer, and when the timer fires the task wakes and the same
 * call answers `{ status: "elapsed" }`.
 */
export const SCHEDULER_WAIT_TOOL = 'scheduler.wait' as const;

/** The port whose provider Z10 requires next to a scheduler (named here, so this contract imports no other). */
const BUDGET_PORT = 'budget@1';

/**
 * Z10: a workspace that binds `scheduler@1` binds `budget@1` too. A timer resumes or starts work that
 * no caller is waiting on, so that work must always spend under a limit the budget enforces.
 */
export const Z10_SCHEDULER_NEEDS_BUDGET: CompositionRule = {
  id: 'Z10',
  description: 'A workspace that binds scheduler@1 must bind budget@1, so work a timer resumes spends under a limit.',
  check(plan) {
    const scheduler = plan.portProviders.get(SCHEDULER_PORT);
    if (scheduler === undefined || plan.portProviders.has(BUDGET_PORT)) return [];
    const diag: CompositionDiagnostic = {
      rule: 'Z10',
      severity: 'error',
      subject: scheduler,
      message: `Kit "${scheduler}" provides ${SCHEDULER_PORT}, which resumes work no caller waits on: load a ${BUDGET_PORT} provider so that work spends under a limit.`,
    };
    return [diag];
  },
};

/** The rules this contract declares in `contract.json` (`rules`), for loaders that read them by package. */
export const CONTRACT_RULES: readonly CompositionRule[] = [Z10_SCHEDULER_NEEDS_BUDGET];

export const SCHEDULER_CONTRACT: PortContract = {
  port: SCHEDULER_PORT,
  kind: 'kit',
  capabilities: contractJson.capabilities,
  rules: CONTRACT_RULES,
  description: contractJson.description,
};

/**
 * - `scheduled`: waiting for its time.
 * - `fired`: went off; its `signal.resolved` is on the log. Never changes again.
 * - `cancelled`: will never fire. Never changes again.
 */
export type TimerStatus = 'scheduled' | 'fired' | 'cancelled';

export interface TimerRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly status: TimerStatus;
  /** When the timer is due (epoch milliseconds). It fires on the first host tick at or after this time. */
  readonly dueAtMs: number;
  /** The task the firing is for: its `signal.resolved` names the task, so only that task wakes. */
  readonly taskId?: string;
  /** What the timer is for (for example `approval-expiry`), for whoever lists timers. */
  readonly purpose?: string;
  /** Optional recurring interval in milliseconds; when set, each firing emits `schedule.tick` and reschedules. */
  readonly intervalMs?: number;
  /** Logical key identifying a recurring schedule (defaults to the timer id). */
  readonly scheduleKey?: string;
  /** Maximum ticks before a recurring schedule completes automatically (omit for unlimited). */
  readonly maxTicks?: number;
  /** Completed tick count for a recurring schedule. */
  readonly tickCount?: number;
  /** The actor that scheduled it. */
  readonly createdBy?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly firedAt?: string;
  readonly cancelledAt?: string;
}

export interface ScheduleTimerInput {
  /**
   * An id the caller chooses, unique in the tenant (default a new id). Scheduling an id that already
   * exists returns that timer unchanged, so a caller can schedule "its" timer more than once safely.
   */
  readonly id?: string;
  /** When it is due (epoch milliseconds). Give this or `delayMs`, not both. */
  readonly dueAtMs?: number;
  /** Due this many milliseconds from now. Give this or `dueAtMs`, not both. */
  readonly delayMs?: number;
  readonly taskId?: string;
  readonly purpose?: string;
  /** Optional positive recurring interval (ms). When set, firing emits `schedule.tick` and arms the next tick. */
  readonly intervalMs?: number;
  /** Optional logical schedule key emitted on `schedule.tick` (defaults to timer id). */
  readonly scheduleKey?: string;
  /** Optional maximum tick count before the recurring schedule stops. */
  readonly maxTicks?: number;
  /**
   * The id of an earlier timer this one follows: work that repeats, where each round sets the timer of
   * the next. The timer keeps the earlier one's place in its event chain (as the ticks of a recurring
   * timer all keep one), so round after round stays as deep as the first instead of nearing the event
   * depth limit. Never deeper than the scheduling context; an id with no timer changes nothing.
   */
  readonly continues?: string;
}

export interface ListTimersFilter {
  readonly status?: TimerStatus;
  readonly taskId?: string;
}

/**
 * `scheduler@1`: durable one-shot timers. A timer that comes due fires once: it is marked `fired` and
 * a `signal.resolved` of kind `TIMER_SIGNAL_KIND` (ref: the timer id, outcome `TIMER_FIRED`, and the
 * timer's `taskId`) is committed with that change. A task parked on `{ kind: 'timer', ref }` wakes
 * then, and any kit may react to the signal. Timers fire when the host calls `timers@1` `fireDue`.
 */
export interface SchedulerPort {
  /** Refuses a time that is not a finite number, or both or neither of `dueAtMs` and `delayMs`. */
  scheduleTimer(ctx: RuntimeContext, input: ScheduleTimerInput): Promise<TimerRecord>;
  /** Cancels a scheduled timer. A timer that already fired or was cancelled is returned unchanged. */
  cancelTimer(ctx: RuntimeContext, timerId: string): Promise<TimerRecord | undefined>;
  getTimer(ctx: RuntimeContext, timerId: string): Promise<TimerRecord | undefined>;
  listTimers(ctx: RuntimeContext, filter?: ListTimersFilter): Promise<readonly TimerRecord[]>;
}

/** A `signal.resolved` payload as the fixture reads it back from a tenant's event log. */
export interface ObservedSignal {
  readonly kind: string;
  readonly ref: string;
  readonly taskId?: string;
  readonly outcome?: string;
}

export interface SchedulerContractFixture {
  scheduler: SchedulerPort;
  ctx: RuntimeContext;
  otherTenantCtx: RuntimeContext;
  /** Moves the workspace clock forward. */
  advance(ms: number): void;
  /** Fires every due timer (the host's `timers@1` `fireDue`) and returns how many fired. */
  fireDue(): Promise<number>;
  /** The `signal.resolved` payloads on a tenant's event log, in order. */
  signals(tenantId: string): Promise<readonly ObservedSignal[]>;
  cleanup?: () => Promise<void> | void;
}

export interface SchedulerContractCase {
  name: string;
  run(): Promise<void>;
}

export function buildSchedulerContractCases(
  createFixture: () => Promise<SchedulerContractFixture> | SchedulerContractFixture
): readonly SchedulerContractCase[] {
  const withFixture = async (body: (f: SchedulerContractFixture) => Promise<void>): Promise<void> => {
    const fixture = await createFixture();
    try {
      await body(fixture);
    } finally {
      await fixture.cleanup?.();
    }
  };

  return [
    {
      name: 'fires a timer once when it comes due, with its signal.resolved committed alongside',
      run: () =>
        withFixture(async ({ scheduler, ctx, advance, fireDue, signals }) => {
          const timer = await scheduler.scheduleTimer(ctx, { delayMs: 1000, taskId: 'task-1', purpose: 'test' });
          assert.equal(timer.status, 'scheduled');
          assert.equal(timer.dueAtMs, ctx.nowMs() + 1000);

          assert.equal(await fireDue(), 0, 'not due yet');
          advance(1000);
          assert.equal(await fireDue(), 1);
          assert.equal(await fireDue(), 0, 'a timer fires once');

          assert.equal((await scheduler.getTimer(ctx, timer.id))?.status, 'fired');
          assert.deepEqual(await signals(ctx.tenantId), [
            { kind: TIMER_SIGNAL_KIND, ref: timer.id, taskId: 'task-1', outcome: TIMER_FIRED, byClock: true },
          ]);
        }),
    },
    {
      name: 'never fires a cancelled timer, and leaves a fired one as it is',
      run: () =>
        withFixture(async ({ scheduler, ctx, advance, fireDue, signals }) => {
          const cancelled = await scheduler.scheduleTimer(ctx, { delayMs: 500 });
          const kept = await scheduler.scheduleTimer(ctx, { delayMs: 500 });
          assert.equal((await scheduler.cancelTimer(ctx, cancelled.id))?.status, 'cancelled');
          advance(500);
          assert.equal(await fireDue(), 1);
          assert.deepEqual((await signals(ctx.tenantId)).map((s) => s.ref), [kept.id]);
          assert.equal((await scheduler.cancelTimer(ctx, kept.id))?.status, 'fired');
          assert.equal(await scheduler.cancelTimer(ctx, 'no-such-timer'), undefined);
        }),
    },
    {
      name: 'keeps one timer per id, refuses a malformed time, and keeps tenants apart',
      run: () =>
        withFixture(async ({ scheduler, ctx, otherTenantCtx, advance, fireDue, signals }) => {
          const first = await scheduler.scheduleTimer(ctx, { id: 'expire:1', delayMs: 100 });
          const again = await scheduler.scheduleTimer(ctx, { id: 'expire:1', delayMs: 9999 });
          assert.equal(again.id, first.id);
          assert.equal(again.dueAtMs, first.dueAtMs);
          await assert.rejects(() => scheduler.scheduleTimer(ctx, {}));
          await assert.rejects(() => scheduler.scheduleTimer(ctx, { dueAtMs: ctx.nowMs(), delayMs: 1 }));
          await assert.rejects(() => scheduler.scheduleTimer(ctx, { dueAtMs: Number.NaN }));

          // The same id in another tenant is another timer, and neither tenant sees the other's.
          const foreign = await scheduler.scheduleTimer(otherTenantCtx, { id: 'expire:1', delayMs: 100 });
          assert.equal(foreign.tenantId, otherTenantCtx.tenantId);
          assert.equal((await scheduler.listTimers(ctx)).length, 1);
          // review #15: read by the shared id, each tenant gets its own (this used to cancel an id no
          // tenant had, which nothing could fail; cross-tenant cancel is its own case below).
          assert.equal((await scheduler.getTimer(otherTenantCtx, 'expire:1'))?.tenantId, otherTenantCtx.tenantId);
          assert.equal((await scheduler.getTimer(ctx, 'expire:1'))?.tenantId, ctx.tenantId);

          advance(100);
          assert.equal(await fireDue(), 2);
          assert.deepEqual((await signals(ctx.tenantId)).map((s) => s.ref), ['expire:1']);
          assert.deepEqual((await signals(otherTenantCtx.tenantId)).map((s) => s.ref), ['expire:1']);
          assert.deepEqual((await scheduler.listTimers(ctx, { status: 'fired' })).map((t) => t.id), ['expire:1']);
        }),
    },
    {
      name: 'a timer that continues an earlier one, or one that is gone, is a timer like any other',
      run: () =>
        withFixture(async ({ scheduler, ctx, advance, fireDue, signals }) => {
          await scheduler.scheduleTimer(ctx, { id: 'round:1', delayMs: 100 });
          advance(100);
          assert.equal(await fireDue(), 1);
          const second = await scheduler.scheduleTimer(ctx, { id: 'round:2', delayMs: 100, continues: 'round:1' });
          assert.equal(second.dueAtMs, ctx.nowMs() + 100);
          await scheduler.scheduleTimer(ctx, { id: 'round:3', delayMs: 100, continues: 'never-scheduled' });
          assert.equal((await scheduler.getTimer(ctx, 'round:1'))?.status, 'fired', 'the earlier timer is left as it is');
          advance(100);
          assert.equal(await fireDue(), 2);
          assert.deepEqual((await signals(ctx.tenantId)).map((s) => s.ref).sort(), ['round:1', 'round:2', 'round:3']);
          await assert.rejects(() => scheduler.scheduleTimer(ctx, { delayMs: 1, continues: '' }));
        }),
    },
    {
      name: 'review #15: a timer cannot be read, listed or cancelled from another tenant, and still fires in its own',
      run: () =>
        withFixture(async ({ scheduler, ctx, otherTenantCtx, advance, fireDue, signals }) => {
          const mine = await scheduler.scheduleTimer(ctx, { id: 'only-in-a', delayMs: 100, taskId: 'task-a' });
          // The other tenant has timers of its own, so an empty answer there is about the tenant, not
          // an empty store; one shares an id with this tenant's.
          const theirs = await scheduler.scheduleTimer(otherTenantCtx, { id: 'only-in-b', delayMs: 100, taskId: 'task-b' });
          const sharedMine = await scheduler.scheduleTimer(ctx, { id: 'shared', delayMs: 100 });
          const sharedTheirs = await scheduler.scheduleTimer(otherTenantCtx, { id: 'shared', delayMs: 100 });
          assert.equal(sharedTheirs.tenantId, otherTenantCtx.tenantId);

          // The owner reads and lists its timer, so the misses below are not a provider that finds nothing.
          assert.equal((await scheduler.getTimer(ctx, mine.id))?.status, 'scheduled');
          assert.deepEqual((await scheduler.listTimers(ctx, { taskId: 'task-a' })).map((t) => t.id), [mine.id]);

          assert.equal(await scheduler.getTimer(otherTenantCtx, mine.id), undefined);
          assert.deepEqual((await scheduler.listTimers(otherTenantCtx)).map((t) => t.id).sort(), [theirs.id, 'shared'].sort());
          assert.deepEqual(
            (await scheduler.listTimers(otherTenantCtx, { status: 'scheduled' })).map((t) => t.id).sort(),
            [theirs.id, 'shared'].sort()
          );
          assert.deepEqual(await scheduler.listTimers(otherTenantCtx, { taskId: 'task-a' }), []);

          // Cancelling from the other tenant finds nothing and changes nothing; cancelling the other
          // tenant's own timer of the same id leaves this tenant's alone.
          assert.equal(await scheduler.cancelTimer(otherTenantCtx, mine.id), undefined);
          assert.equal((await scheduler.cancelTimer(otherTenantCtx, 'shared'))?.status, 'cancelled');
          assert.equal((await scheduler.getTimer(ctx, mine.id))?.status, 'scheduled');
          assert.equal((await scheduler.getTimer(ctx, sharedMine.id))?.status, 'scheduled');

          advance(100);
          assert.equal(await fireDue(), 3);
          assert.deepEqual((await signals(ctx.tenantId)).map((s) => s.ref).sort(), [mine.id, 'shared'].sort());
          assert.deepEqual((await signals(otherTenantCtx.tenantId)).map((s) => s.ref), [theirs.id]);
          assert.equal((await scheduler.getTimer(ctx, mine.id))?.status, 'fired');
          assert.equal((await scheduler.getTimer(otherTenantCtx, 'shared'))?.status, 'cancelled');

          // Fired, it is still not the other tenant's to read or list.
          assert.equal(await scheduler.getTimer(otherTenantCtx, mine.id), undefined);
          assert.deepEqual((await scheduler.listTimers(otherTenantCtx, { status: 'fired' })).map((t) => t.id), [theirs.id]);
        }),
    },
    {
      name: 'review #15: a cancelled timer never fires: not when it was already due, not on later calls, not when scheduled again',
      run: () =>
        withFixture(async ({ scheduler, ctx, advance, fireDue, signals }) => {
          const timer = await scheduler.scheduleTimer(ctx, { id: 'cancel-me', delayMs: 100, taskId: 'task-c' });
          // Due at the same time and not cancelled: it fires, so fireDue does fire due timers here.
          const kept = await scheduler.scheduleTimer(ctx, { id: 'keep-me', delayMs: 100 });

          // Due but not fired yet: a timer fires on the host's next tick, so until then it is still
          // scheduled, and cancelling it means it never fires.
          advance(100);
          assert.equal((await scheduler.cancelTimer(ctx, timer.id))?.status, 'cancelled');
          assert.equal(await fireDue(), 1);

          // Scheduling its id again returns it unchanged: a cancelled id is not armed again.
          assert.equal((await scheduler.scheduleTimer(ctx, { id: timer.id, delayMs: 100 })).status, 'cancelled');
          assert.equal((await scheduler.cancelTimer(ctx, timer.id))?.status, 'cancelled');

          // Later calls, past any lease or retry delay a provider might use, fire nothing.
          for (const ms of [100, 60_000, 3_600_000, 86_400_000]) {
            advance(ms);
            assert.equal(await fireDue(), 0, `a cancelled timer fired ${ms} ms later`);
          }
          assert.equal((await scheduler.getTimer(ctx, timer.id))?.status, 'cancelled');
          assert.deepEqual((await scheduler.listTimers(ctx, { status: 'cancelled' })).map((t) => t.id), [timer.id]);
          assert.deepEqual((await signals(ctx.tenantId)).map((s) => s.ref), [kept.id]);
        }),
    },
    {
      name: 'review #15: a timer fires once, and not again on any later fireDue',
      run: () =>
        withFixture(async ({ scheduler, ctx, advance, fireDue, signals }) => {
          const timer = await scheduler.scheduleTimer(ctx, { delayMs: 1000, taskId: 'task-once' });
          advance(1000);
          assert.equal(await fireDue(), 1);
          const fired = await scheduler.getTimer(ctx, timer.id);
          assert.equal(fired?.status, 'fired');

          // An immediate second call proves little (the first call may still hold the timer): later
          // calls, past any lease or retry delay a provider might use, find nothing to fire.
          for (const ms of [1, 60_000, 3_600_000, 86_400_000]) {
            advance(ms);
            assert.equal(await fireDue(), 0, `fired again ${ms} ms later`);
          }

          // Scheduling its id again returns it unchanged, and does not arm it again.
          assert.deepEqual(await scheduler.scheduleTimer(ctx, { id: timer.id, delayMs: 10 }), fired);
          advance(10);
          assert.equal(await fireDue(), 0);

          assert.deepEqual(await signals(ctx.tenantId), [
            { kind: TIMER_SIGNAL_KIND, ref: timer.id, taskId: 'task-once', outcome: TIMER_FIRED, byClock: true },
          ]);
          assert.deepEqual(await scheduler.getTimer(ctx, timer.id), fired, 'a fired timer never changes again');
        }),
    },
  ];
}
