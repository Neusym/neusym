import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AuthorityLevel } from '@neusym/sdk';
import { EXECUTOR_PORT, levelBaseline, type KitCatalog } from './catalog.js';
import { draftKitIds, readDraft, toggleKit, withKits, writeDraft, type Draft } from './draft.js';
import { readPack, writePack, type PackContent } from './pack.js';
import { planDraft, type PlanResult } from './plan.js';
import { readNotes, writeRepoFiles, type ProjectNotes } from './repo.js';

export type ChangeSource = 'you' | 'builder';

/** Everything the builder writes: the workspace file, its domain pack, and what it knows about the job. */
export interface Project {
  readonly draft: Draft;
  readonly pack: PackContent | undefined;
  readonly notes: ProjectNotes;
}

export type DraftEvent =
  | { readonly t: 'changed'; readonly by: ChangeSource; readonly draft: Draft; readonly plan: PlanResult; readonly files: readonly string[] }
  | { readonly t: 'planned'; readonly plan: PlanResult }
  | { readonly t: 'backup'; readonly path: string }
  | { readonly t: 'git-init'; readonly dir: string };

/** The pack the builder manages in a workspace: a `./packs/<id>/pack.yaml` entry whose file it wrote. */
function managedPackId(d: Draft): string | undefined {
  for (const entry of d.packs) {
    const m = /^\.\/packs\/([a-z][a-z0-9-]*)\/pack\.yaml$/.exec(entry);
    if (!m) continue;
    const file = join(d.dir, 'packs', m[1]!, 'pack.yaml');
    if (existsSync(file) && readFileSync(file, 'utf8').includes('written by neusym-build')) return m[1];
  }
  return undefined;
}

export interface SessionOptions {
  /** Start a git repository in a folder that is in none (default true). */
  readonly gitInit?: boolean;
}

/**
 * The environment being built and its latest plan, shared by the board (your edits) and the
 * builder agent's tools (its edits). Every change writes the workspace file, the pack, the README
 * and package.json, and plans the folder before the next change starts, so the screen always
 * shows what `neusym plan` says about the files on disk.
 */
export class DraftSession {
  readonly catalog: KitCatalog;
  readonly fallbackRoot: string | undefined;
  private current: Project;
  private latest: PlanResult | undefined;
  private backedUp = false;
  private readonly options: SessionOptions;
  private readonly touched = new Set<string>();
  private written: readonly string[] = [];
  /** What could not be read when the session opened (a broken pack file, say); the rest still loads. */
  readonly loadProblems: readonly string[];
  private queue: Promise<unknown> = Promise.resolve();
  private readonly listeners = new Set<(e: DraftEvent) => void>();

  constructor(dir: string, catalog: KitCatalog, fallbackRoot?: string, options: SessionOptions = {}) {
    this.catalog = catalog;
    this.fallbackRoot = fallbackRoot;
    this.options = options;
    const draft = readDraft(dir);
    const problems: string[] = [];
    let pack: PackContent | undefined;
    const packId = managedPackId(draft);
    if (packId !== undefined) {
      try {
        pack = readPack(draft.dir, packId);
      } catch (err) {
        // The builder must still open, so the pack can be repaired from it (pack_write writes it whole).
        problems.push(`Could not read the pack in packs/${packId}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    this.loadProblems = problems;
    this.current = { draft, pack, notes: readNotes(draft.dir) };
  }

  get draft(): Draft {
    return this.current.draft;
  }

  get project(): Project {
    return this.current;
  }

  get plan(): PlanResult | undefined {
    return this.latest;
  }

  get kitIds(): string[] {
    return draftKitIds(this.current.draft, this.catalog);
  }

  /** Files the last change wrote, relative to the environment folder. */
  get lastWritten(): readonly string[] {
    return this.written;
  }

  /** Files written in this session, relative to the environment folder. */
  get changedFiles(): ReadonlySet<string> {
    return this.touched;
  }

  subscribe(listener: (e: DraftEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(e: DraftEvent): void {
    for (const l of this.listeners) l(e);
  }

  /** Runs `job` after every earlier change and plan has finished. */
  private serial<T>(job: () => Promise<T>): Promise<T> {
    const next = this.queue.then(job, job);
    this.queue = next.catch(() => undefined);
    return next;
  }

  /** Plans the files on disk again (after an edit made outside the builder, say). */
  replan(): Promise<PlanResult> {
    return this.serial(async () => {
      const draft = readDraft(this.current.draft.dir);
      this.current = { ...this.current, draft };
      this.latest = await planDraft(draft, this.fallbackRoot);
      this.emit({ t: 'planned', plan: this.latest });
      return this.latest;
    });
  }

  /**
   * Writes the project (the first write over an existing workspace file keeps a `.bak` copy),
   * plans it, then writes the README and package.json, which report what the plan found.
   */
  update(next: (p: Project) => Project, by: ChangeSource): Promise<PlanResult> {
    return this.serial(async () => {
      const project = next(this.current);
      const files: string[] = [];
      const { backup } = writeDraft(project.draft, this.catalog, this.backedUp);
      this.backedUp = true;
      if (backup !== undefined) this.emit({ t: 'backup', path: backup });
      files.push(project.draft.file.slice(project.draft.dir.length + 1));
      if (project.pack !== undefined) files.push(...writePack(project.draft.dir, project.pack).map((f) => f.path));
      this.current = project;
      this.latest = await planDraft(project.draft, this.fallbackRoot);
      const repo = writeRepoFiles(project.draft, this.catalog, project.notes, project.pack, this.latest, { gitInit: this.options.gitInit !== false });
      files.push(...repo.written);
      if (repo.gitInit) this.emit({ t: 'git-init', dir: project.draft.dir });
      for (const f of files) this.touched.add(f);
      this.written = files;
      this.emit({ t: 'changed', by, draft: project.draft, plan: this.latest, files });
      return this.latest;
    });
  }

  /** Changes only the workspace file (and keeps the pack and notes). */
  commit(next: Draft | ((d: Draft) => Draft), by: ChangeSource): Promise<PlanResult> {
    return this.update((p) => ({ ...p, draft: typeof next === 'function' ? next(p.draft) : next }), by);
  }

  toggle(id: string, by: ChangeSource = 'you'): Promise<PlanResult> {
    return this.commit((d) => toggleKit(d, this.catalog, id), by);
  }

  setLevel(level: AuthorityLevel, by: ChangeSource = 'you'): Promise<PlanResult> {
    return this.commit((d) => ({ ...d, level }), by);
  }

  /**
   * Adds what `level` requires to the kits already chosen (and the `harness` executor when the
   * draft has none), keeping every kit that is there.
   */
  fillLevel(by: ChangeSource = 'you'): Promise<PlanResult> {
    return this.commit((d) => {
      const ids = draftKitIds(d, this.catalog);
      const hasExecutor = ids.some((id) => this.catalog.byId(id)?.provides.includes(EXECUTOR_PORT));
      const base = levelBaseline(this.catalog, d.level, [...ids, ...(hasExecutor ? [] : ['harness'])]);
      return withKits(d, this.catalog, base.kits.map((k) => k.id));
    }, by);
  }
}
