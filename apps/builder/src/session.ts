import type { AuthorityLevel } from '@neusym/sdk';
import { EXECUTOR_PORT, levelBaseline, type KitCatalog } from './catalog.js';
import { draftKitIds, readDraft, toggleKit, withKits, writeDraft, type Draft } from './draft.js';
import { planDraft, type PlanResult } from './plan.js';

export type ChangeSource = 'you' | 'builder';

export type DraftEvent =
  | { readonly t: 'changed'; readonly by: ChangeSource; readonly draft: Draft; readonly plan: PlanResult }
  | { readonly t: 'planned'; readonly plan: PlanResult }
  | { readonly t: 'backup'; readonly path: string };

/**
 * The draft being built and its latest plan, shared by the board (your edits) and the builder
 * agent's tools (its edits). Every change is written to the workspace file and planned before the
 * next one starts, so the board always shows what `neusym plan` says about the file on disk.
 */
export class DraftSession {
  readonly catalog: KitCatalog;
  readonly fallbackRoot: string | undefined;
  private current: Draft;
  private latest: PlanResult | undefined;
  private backedUp = false;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly listeners = new Set<(e: DraftEvent) => void>();

  constructor(dir: string, catalog: KitCatalog, fallbackRoot?: string) {
    this.catalog = catalog;
    this.fallbackRoot = fallbackRoot;
    this.current = readDraft(dir);
  }

  get draft(): Draft {
    return this.current;
  }

  get plan(): PlanResult | undefined {
    return this.latest;
  }

  get kitIds(): string[] {
    return draftKitIds(this.current, this.catalog);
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

  /** Plans the file on disk again (after an edit made outside the builder, say). */
  replan(): Promise<PlanResult> {
    return this.serial(async () => {
      this.current = readDraft(this.current.dir);
      this.latest = await planDraft(this.current, this.fallbackRoot);
      this.emit({ t: 'planned', plan: this.latest });
      return this.latest;
    });
  }

  /** Writes `next` (the first write over an existing file keeps a `.bak` copy) and plans it. */
  commit(next: Draft | ((d: Draft) => Draft), by: ChangeSource): Promise<PlanResult> {
    return this.serial(async () => {
      const draft = typeof next === 'function' ? next(this.current) : next;
      const { backup } = writeDraft(draft, this.catalog, this.backedUp);
      this.backedUp = true;
      if (backup !== undefined) this.emit({ t: 'backup', path: backup });
      this.current = draft;
      this.latest = await planDraft(draft, this.fallbackRoot);
      this.emit({ t: 'changed', by, draft, plan: this.latest });
      return this.latest;
    });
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
