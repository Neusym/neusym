import { existsSync } from 'node:fs';
import { planWorkspaceDir } from '@neusym/cli';
import type { Draft } from './draft.js';

export type PlanResult =
  | {
      readonly ok: true;
      readonly level: string;
      readonly profile: string;
      readonly kits: readonly string[];
      /** Port → driver id the profile binds for it. */
      readonly drivers: Readonly<Record<string, string>>;
    }
  | { readonly ok: false; readonly errors: readonly string[] };

const COMPOSITION_FAILED = /^Workspace composition failed with \d+ error\(s\):/;

/** Splits a planner failure into one line per error (`[Z5] ...`), or keeps it whole. */
export function planErrors(message: string): string[] {
  if (!COMPOSITION_FAILED.test(message)) return [message.trim()];
  const lines = message.split('\n').slice(1).map((l) => l.trim()).filter((l) => l.length > 0);
  return lines.length > 0 ? lines : [message.trim()];
}

/**
 * Runs `neusym plan` on the draft's folder: the same checks, by the same code, as the CLI. It never
 * throws; a refused plan comes back as its error lines.
 */
export async function planDraft(draft: Draft, fallbackRoot?: string): Promise<PlanResult> {
  if (!existsSync(draft.file)) return { ok: false, errors: ['There is no workspace file yet: add a kit or write the draft first.'] };
  try {
    const summary = await planWorkspaceDir(draft.dir, fallbackRoot);
    return { ok: true, level: summary.level, profile: summary.profile, kits: summary.kits, drivers: summary.drivers };
  } catch (err) {
    return { ok: false, errors: planErrors(err instanceof Error ? err.message : String(err)) };
  }
}
