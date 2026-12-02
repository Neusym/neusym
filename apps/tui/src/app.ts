import { ApiError, type NeusymClient } from './client.js';
import type { EnvStore } from './envstore.js';
import { flushKeys, parseKeys } from './keys.js';
import { initialModel, budgetScopeId, type DataPatch, type Effect, type Model, type Msg } from './model.js';
import { ENTER_TERMINAL, HIDE_CURSOR, LEAVE_TERMINAL, renderDiff, showCursor, type ColorDepth, type Screen } from './screen.js';
import { update } from './update.js';
import { view } from './views.js';

/** The terminal as the app sees it: bytes in, bytes out, a size. Tests supply a fake. */
export interface TerminalIo {
  write(bytes: string): void;
  size(): { readonly cols: number; readonly rows: number };
  /** Starts delivering input; returns a function that stops it. */
  onData(cb: (chunk: string) => void): () => void;
  onResize(cb: () => void): () => void;
  setRaw(on: boolean): void;
}

export interface AppOptions {
  readonly client: NeusymClient;
  readonly io: TerminalIo;
  readonly envStore: EnvStore;
  readonly where: string;
  readonly depth: ColorDepth;
  readonly now?: () => number;
  /** How often the clock and elapsed times tick, in ms (default 1000). */
  readonly tickMs?: number;
  /** Fewest ms between two data refreshes (default 400). */
  readonly refreshGapMs?: number;
  /** How often the audit chain is re-verified, in ms (default 60000). */
  readonly auditEveryMs?: number;
}

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const t = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => {
      clearTimeout(t);
      resolve();
    }, { once: true });
  });

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export class App {
  private model: Model;
  private prev: Screen | undefined;
  private readonly opts: AppOptions;
  private readonly abort = new AbortController();
  private readonly now: () => number;
  private pending = '';
  private escTimer: ReturnType<typeof setTimeout> | undefined;
  private renderQueued = false;
  private refreshing: Promise<void> | undefined;
  private refreshAgain = false;
  private lastRefreshAt = 0;
  private lastAuditAt = 0;
  private lastSeq: number | undefined;
  private finish: (() => void) | undefined;
  private stopped = false;
  private readonly cleanups: (() => void)[] = [];

  constructor(opts: AppOptions) {
    this.opts = opts;
    this.now = opts.now ?? (() => Date.now());
    const size = opts.io.size();
    this.model = initialModel({ cols: size.cols, rows: size.rows, where: opts.where, nowMs: this.now(), envs: opts.envStore.load() });
  }

  get state(): Model {
    return this.model;
  }

  /** Runs the UI until the person quits (resolves) . */
  start(): Promise<void> {
    const { io } = this.opts;
    const done = new Promise<void>((resolve) => {
      this.finish = resolve;
    });
    io.setRaw(true);
    io.write(ENTER_TERMINAL);
    this.cleanups.push(io.onData((chunk) => this.onData(chunk)));
    this.cleanups.push(io.onResize(() => this.dispatch({ t: 'resize', ...io.size() })));
    const tick = setInterval(() => this.dispatch({ t: 'tick', nowMs: this.now() }), this.opts.tickMs ?? 1000);
    tick.unref?.();
    this.cleanups.push(() => clearInterval(tick));
    this.render();
    void this.refreshNow();
    void this.followEvents();
    return done;
  }

  /** Leaves the alternate screen and stops every timer and stream. Safe to call twice. */
  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.abort.abort();
    if (this.escTimer !== undefined) clearTimeout(this.escTimer);
    for (const c of this.cleanups.splice(0)) c();
    this.opts.io.write(LEAVE_TERMINAL);
    this.opts.io.setRaw(false);
    this.finish?.();
  }

  dispatch(msg: Msg): void {
    if (this.stopped) return;
    const next = update(this.model, msg);
    this.model = next.model;
    for (const effect of next.effects) void this.run(effect);
    this.scheduleRender();
  }

  private onData(chunk: string): void {
    if (this.escTimer !== undefined) {
      clearTimeout(this.escTimer);
      this.escTimer = undefined;
    }
    const { keys, rest } = parseKeys(this.pending + chunk);
    this.pending = rest;
    for (const key of keys) this.dispatch({ t: 'key', key });
    if (rest.length > 0) {
      this.escTimer = setTimeout(() => {
        const held = this.pending;
        this.pending = '';
        for (const key of flushKeys(held)) this.dispatch({ t: 'key', key });
      }, 30);
    }
  }

  private scheduleRender(): void {
    if (this.renderQueued || this.stopped) return;
    this.renderQueued = true;
    queueMicrotask(() => {
      this.renderQueued = false;
      if (!this.stopped) this.render();
    });
  }

  /** Draws the current model: only the cells that changed since the last frame are written. */
  render(): void {
    const frame = view(this.model);
    const bytes = renderDiff(this.prev, frame.screen, this.opts.depth) + (frame.cursor !== undefined ? showCursor(frame.cursor.x, frame.cursor.y) : HIDE_CURSOR);
    this.prev = frame.screen;
    this.opts.io.write(bytes);
  }

  // -------------------------------------------------------------------------------------------
  // Data
  // -------------------------------------------------------------------------------------------

  /** Re-reads everything now; calls made while one is running collapse into one more run after it. */
  refreshNow(): Promise<void> {
    if (this.refreshing !== undefined) {
      this.refreshAgain = true;
      return this.refreshing;
    }
    const run = async () => {
      try {
        const wait = this.lastRefreshAt + (this.opts.refreshGapMs ?? 400) - this.now();
        if (wait > 0 && this.lastRefreshAt > 0) await sleep(wait, this.abort.signal);
        if (this.stopped) return;
        this.lastRefreshAt = this.now();
        await this.loadAll();
      } finally {
        this.refreshing = undefined;
        if (this.refreshAgain && !this.stopped) {
          this.refreshAgain = false;
          void this.refreshNow();
        }
      }
    };
    this.refreshing = run();
    return this.refreshing;
  }

  private async loadAll(): Promise<void> {
    const c = this.opts.client;
    const patch: { -readonly [K in keyof DataPatch]: DataPatch[K] } = {};
    const errors: string[] = [];
    let network = 0;
    let ok = 0;
    const note = (what: string, err: unknown) => {
      if (err instanceof ApiError && err.status === 0) network++;
      else errors.push(`${what}: ${message(err)}`);
    };
    const auditDue = this.now() - this.lastAuditAt > (this.opts.auditEveryMs ?? 60_000);
    await Promise.all([
      c.tasks(100).then((v) => { patch.tasks = v; ok++; }, (e: unknown) => note('Tasks', e)),
      c.approvals().then((v) => { patch.approvals = v; ok++; }, (e: unknown) => note('Approvals', e)),
      c.operations().then((v) => { patch.operations = v; ok++; }, (e: unknown) => note('Operations', e)),
      c.releases().then((v) => { patch.releases = v; ok++; }, (e: unknown) => note('Releases', e)),
      c.killSwitch().then((v) => { patch.killSwitch = v; ok++; }, (e: unknown) => note('Kill switch', e)),
      c.snapshot().then((v) => { patch.snapshot = v; ok++; }, (e: unknown) => note('Workspace', e)),
      c.agentDefs().then((v) => { patch.agentDefs = v.defs; ok++; }, (e: unknown) => note('Agents', e)),
      auditDue
        ? c.auditVerify().then((v) => { patch.audit = v; this.lastAuditAt = this.now(); ok++; }, (e: unknown) => note('Audit', e))
        : Promise.resolve(),
    ]);
    // The budget panel follows the newest task's scope, which is known only once the tasks are in.
    const scope = budgetScopeId({ ...this.model, tasks: patch.tasks ?? this.model.tasks });
    if (scope !== undefined) {
      await c.budgetScope(scope).then(
        (v) => { patch.ledger = v; ok++; },
        (e: unknown) => note('Budget', e)
      );
    }
    if (this.stopped) return;
    if (ok === 0 && network > 0) this.dispatch({ t: 'conn', state: 'offline', error: 'cannot reach the server' });
    this.dispatch({ t: 'data', patch, errors });
  }

  /** Follows the event stream, reconnecting from the last seen event with a growing pause. */
  private async followEvents(): Promise<void> {
    let pause = 500;
    while (!this.stopped) {
      try {
        await this.opts.client.streamEvents({
          ...(this.lastSeq !== undefined ? { afterSeq: this.lastSeq } : {}),
          signal: this.abort.signal,
          onOpen: () => {
            pause = 500;
            this.dispatch({ t: 'conn', state: 'live' });
          },
          onEvent: (event) => {
            this.lastSeq = event.seq;
            this.dispatch({ t: 'event', event });
          },
        });
        if (!this.stopped) this.dispatch({ t: 'conn', state: 'connecting' });
      } catch (err) {
        if (this.stopped) return;
        this.dispatch({ t: 'conn', state: 'offline', error: message(err) });
      }
      await sleep(pause, this.abort.signal);
      pause = Math.min(10_000, pause * 2);
    }
  }

  // -------------------------------------------------------------------------------------------
  // Effects
  // -------------------------------------------------------------------------------------------

  private ok(text: string): void {
    this.dispatch({ t: 'toast', text, kind: 'ok' });
    void this.refreshNow();
  }

  private fail(what: string, err: unknown): void {
    this.dispatch({ t: 'toast', text: `${what}: ${message(err)}`, kind: 'error' });
    void this.refreshNow();
  }

  /** Runs one effect; its outcome comes back as a toast and a refresh, never as an exception. */
  async run(effect: Effect): Promise<void> {
    const c = this.opts.client;
    try {
      switch (effect.t) {
        case 'quit':
          this.stop();
          return;
        case 'refresh':
          await this.refreshNow();
          return;
        case 'reviewTarget': {
          const view = await c.targetState(effect.approval.id);
          this.dispatch({ t: 'targetState', approval: effect.approval, view });
          return;
        }
        case 'decide':
          await c.decide(effect.approval, effect.decision, `${effect.decision} in neusym-tui`, effect.currentTargetStateHash);
          this.ok(`${effect.decision === 'approved' ? 'Approved' : 'Rejected'} ${effect.approval.toolName}.`);
          return;
        case 'reconcile':
          await c.reconcile(effect.opKey, effect.status, `${effect.status.toLowerCase()} in neusym-tui`);
          this.ok(`Operation marked ${effect.status.toLowerCase()}.`);
          return;
        case 'sweep':
          await c.sweepUnknown();
          this.ok('Swept UNKNOWN operations.');
          return;
        case 'rollback':
          await c.rollback(effect.name, 'rolled back in neusym-tui');
          this.ok(`Rolled back ${effect.name}.`);
          return;
        case 'killSwitch':
          await c.setKillSwitch(effect.enabled, effect.enabled ? 'turned on in neusym-tui' : 'turned off in neusym-tui');
          this.ok(effect.enabled ? 'Kill switch ON: writes are halted.' : 'Kill switch off.');
          return;
        case 'cancelTask':
          await c.cancelTask(effect.id, 'cancelled in neusym-tui');
          this.ok('Task cancelled.');
          return;
        case 'createTask': {
          // The server answers once the run settles, so this is not awaited: the task shows up in the list
          // through the event stream while it runs, and the toast below says how it ended.
          const started = c.createTask({
            prompt: effect.prompt,
            run: true,
            ...(effect.agentDefId !== undefined ? { agentDefId: effect.agentDefId } : {}),
            ...(effect.workerRole !== undefined ? { workerRole: effect.workerRole } : {}),
            ...(effect.scopeId !== undefined ? { scopeId: effect.scopeId } : {}),
            ...(effect.procedureInput !== undefined ? { procedureInput: effect.procedureInput } : {}),
          });
          void started.then(
            (task) => this.ok(`${task.id} ${task.status}.`),
            (err: unknown) => this.fail('Start failed', err)
          );
          return;
        }
        case 'registerAgent': {
          const def = await c.registerAgentDef({
            name: effect.name,
            instructions: effect.instructions,
            ...(effect.toolAllowlist !== undefined ? { toolAllowlist: effect.toolAllowlist } : {}),
            ...(effect.maxSteps !== undefined ? { maxSteps: effect.maxSteps } : {}),
          });
          await this.refreshNow();
          this.dispatch({ t: 'pickAgent', id: def.id, name: def.name });
          return;
        }
        case 'loadTree': {
          const view = await c.taskTree(effect.taskId);
          this.dispatch({ t: 'tree', taskId: effect.taskId, view });
          return;
        }
        case 'saveEnvs':
          this.opts.envStore.save(effect.envs);
          this.dispatch({ t: 'envs', envs: effect.envs });
          return;
      }
    } catch (err) {
      this.fail(effect.t === 'saveEnvs' ? 'Could not save environments' : 'Action failed', err);
    }
  }
}

/** The terminal behind `process.stdin` and `process.stdout`. */
export function processTerminal(stdin: NodeJS.ReadStream, stdout: NodeJS.WriteStream): TerminalIo {
  return {
    write: (bytes) => {
      stdout.write(bytes);
    },
    size: () => ({ cols: stdout.columns ?? 80, rows: stdout.rows ?? 24 }),
    onData(cb) {
      const handler = (d: Buffer | string) => cb(typeof d === 'string' ? d : d.toString('utf8'));
      stdin.on('data', handler);
      stdin.resume();
      return () => {
        stdin.off('data', handler);
        stdin.pause();
      };
    },
    onResize(cb) {
      stdout.on('resize', cb);
      return () => stdout.off('resize', cb);
    },
    setRaw(on) {
      if (stdin.isTTY) stdin.setRawMode(on);
    },
  };
}
