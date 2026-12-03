import {
  ENTER_TERMINAL,
  HIDE_CURSOR,
  LEAVE_TERMINAL,
  flushKeys,
  parseKeys,
  renderDiff,
  showCursor,
  type ColorDepth,
  type Screen,
  type TerminalIo,
} from '@neusym/lib-tui-primitives';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { BuilderAgent } from './agent.js';
import { projectFiles } from './pack.js';
import type { DraftSession } from './session.js';
import { draftView, initialModel, requiredKits, update, type Effect, type FileEntry, type LogLine, type Model, type Msg } from './state.js';
import type { ToolNote } from './tools.js';
import { view } from './view.js';

export interface AgentHooks {
  readonly onNote: (note: ToolNote) => void;
  readonly onText: (delta: string) => void;
}

export interface BuilderAppOptions {
  readonly io: TerminalIo;
  readonly depth: ColorDepth;
  readonly session: DraftSession;
  /** The folder name shown in the title. */
  readonly folder: string;
  /** Opens the builder agent; leave it out (with `agentOff`) to run the board alone. */
  readonly openAgent?: (hooks: AgentHooks) => Promise<BuilderAgent>;
  /** Where the agent's model answers from, shown when it is ready. */
  readonly agentLabel?: string;
  /** Why the agent is off, when `openAgent` is not given. */
  readonly agentOff?: string;
  /** Runs a question in the environment being built (`/try`). */
  readonly tryPrompt?: (prompt: string) => Promise<readonly LogLine[]>;
  readonly now?: () => number;
  /** Spinner frame interval in ms (default 100). */
  readonly tickMs?: number;
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

const MAX_PREVIEW_BYTES = 256 * 1024;

/** The folder's files, the ones written in this session marked. */
export function fileEntries(session: DraftSession): FileEntry[] {
  const changed = session.changedFiles;
  return projectFiles(session.draft.dir).map((path) => ({ path, changed: changed.has(path) }));
}

/** A file's text for the preview, or why it is not shown. */
export function readPreview(dir: string, path: string): string {
  const full = join(dir, path);
  if (!existsSync(full)) return '(the file is gone)';
  if (statSync(full).size > MAX_PREVIEW_BYTES) return '(too large to preview)';
  const text = readFileSync(full, 'utf8');
  return text.includes('\u0000') ? '(binary file)' : text;
}

/**
 * The builder's runtime: terminal in and out, the reducer, and the effects it asks for (draft
 * changes through the shared session, messages through the agent).
 */
export class BuilderApp {
  private model: Model;
  private prev: Screen | undefined;
  private readonly opts: BuilderAppOptions;
  private readonly now: () => number;
  private agent: BuilderAgent | undefined;
  private pending = '';
  private escTimer: ReturnType<typeof setTimeout> | undefined;
  private renderQueued = false;
  private stopped = false;
  private finish: (() => void) | undefined;
  private readonly cleanups: (() => void)[] = [];

  constructor(opts: BuilderAppOptions) {
    this.opts = opts;
    this.now = opts.now ?? (() => Date.now());
    const size = opts.io.size();
    this.model = initialModel({
      cols: size.cols,
      rows: size.rows,
      folder: opts.folder,
      catalog: opts.session.catalog,
      project: opts.session.project,
      files: fileEntries(opts.session),
      agent: opts.openAgent ? { t: 'opening' } : { t: 'off', why: opts.agentOff ?? 'not configured.' },
      nowMs: this.now(),
    });
  }

  get state(): Model {
    return this.model;
  }

  /** Runs until the person quits. */
  start(): Promise<void> {
    const { io, session } = this.opts;
    const done = new Promise<void>((resolve) => {
      this.finish = resolve;
    });
    io.setRaw(true);
    io.write(ENTER_TERMINAL);
    this.cleanups.push(io.onData((chunk) => this.onData(chunk)));
    this.cleanups.push(
      io.onResize(() => {
        this.prev = undefined;
        this.dispatch({ t: 'resize', ...io.size() });
      })
    );
    this.cleanups.push(
      session.subscribe((e) => {
        if (e.t === 'backup') this.dispatch({ t: 'backup', path: e.path });
        else if (e.t === 'git-init') this.dispatch({ t: 'log', text: `Started a git repository in ${e.dir}.` });
        else
          this.dispatch({
            t: 'draft',
            view: draftView(session.project, session.catalog),
            required: requiredKits(session.catalog, session.draft.level),
            plan: e.plan,
            files: fileEntries(session),
          });
      })
    );
    const tick = setInterval(() => {
      const m = this.model;
      if (m.planning || m.agent.t === 'busy' || m.agent.t === 'opening' || m.trying !== undefined) this.dispatch({ t: 'tick', nowMs: this.now() });
    }, this.opts.tickMs ?? 100);
    tick.unref?.();
    this.cleanups.push(() => clearInterval(tick));
    this.render();
    for (const problem of session.loadProblems) this.dispatch({ t: 'error', message: problem });
    void session.replan().catch((err: unknown) => this.dispatch({ t: 'error', message: message(err) }));
    if (this.opts.openAgent) {
      this.opts
        .openAgent({
          onNote: (note) => this.dispatch({ t: 'note', note }),
          onText: (delta) => this.dispatch({ t: 'stream', delta }),
        })
        .then(
          (agent) => {
            if (this.stopped) {
              void agent.close();
              return;
            }
            this.agent = agent;
            this.dispatch({ t: 'agent', state: { t: 'ready', ...(this.opts.agentLabel !== undefined ? { label: this.opts.agentLabel } : {}) } });
          },
          (err: unknown) => this.dispatch({ t: 'agent', state: { t: 'off', why: message(err) } })
        );
    }
    return done;
  }

  /** Leaves the alternate screen and closes the agent. Safe to call twice. */
  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    if (this.escTimer !== undefined) clearTimeout(this.escTimer);
    for (const c of this.cleanups.splice(0)) c();
    this.opts.io.write(LEAVE_TERMINAL);
    this.opts.io.setRaw(false);
    const agent = this.agent;
    this.agent = undefined;
    void (agent ? agent.close().catch(() => undefined) : Promise.resolve()).then(() => this.finish?.());
  }

  dispatch(msg: Msg): void {
    if (this.stopped) return;
    const next = update(this.model, msg);
    this.model = next.model;
    for (const effect of next.effects) this.run(effect);
    this.scheduleRender();
  }

  private run(effect: Effect): void {
    const { session } = this.opts;
    const failed = (err: unknown) => this.dispatch({ t: 'error', message: message(err) });
    switch (effect.t) {
      case 'toggle':
        void session.toggle(effect.id).catch(failed);
        return;
      case 'level':
        void session.setLevel(effect.level).catch(failed);
        return;
      case 'fill':
        void session.fillLevel().catch(failed);
        return;
      case 'replan':
        void session.replan().catch(failed);
        return;
      case 'send': {
        const agent = this.agent;
        if (!agent) {
          this.dispatch({ t: 'turn-error', message: 'The builder agent is not running.' });
          return;
        }
        agent.send(effect.text).then(
          (result) => this.dispatch({ t: 'turn', result }),
          (err: unknown) => this.dispatch({ t: 'turn-error', message: message(err) })
        ).finally(() => {
          void agent.usage().then(
            (u) => {
              if (u) this.dispatch({ t: 'usage', usedUsd: u.usedUsd, ...(u.limitUsd !== undefined ? { limitUsd: u.limitUsd } : {}) });
            },
            () => undefined
          );
        });
        return;
      }
      case 'try': {
        const run = this.opts.tryPrompt;
        if (!run) {
          this.dispatch({ t: 'tried', lines: [{ who: 'error', text: 'Trying the environment is not available here.' }] });
          return;
        }
        run(effect.prompt).then(
          (lines) => this.dispatch({ t: 'tried', lines }),
          (err: unknown) => this.dispatch({ t: 'tried', lines: [{ who: 'error', text: `The environment did not run: ${message(err)}` }] })
        );
        return;
      }
      case 'preview':
        try {
          this.dispatch({ t: 'preview', path: effect.path, text: readPreview(session.draft.dir, effect.path) });
        } catch (err) {
          this.dispatch({ t: 'preview', path: effect.path, text: `(could not read it: ${message(err)})` });
        }
        return;
      case 'stop':
        void this.agent?.cancel().catch(failed);
        return;
      case 'quit':
        this.stop();
        return;
    }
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

  render(): void {
    const frame = view(this.model);
    const bytes = renderDiff(this.prev, frame.screen, this.opts.depth) + (frame.cursor !== undefined ? showCursor(frame.cursor.x, frame.cursor.y) : HIDE_CURSOR);
    this.prev = frame.screen;
    this.opts.io.write(bytes);
  }
}
