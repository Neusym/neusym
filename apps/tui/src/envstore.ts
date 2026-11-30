import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Environment } from './model.js';

export interface EnvStore {
  load(): readonly Environment[];
  save(envs: readonly Environment[]): void;
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim().length > 0 ? v.trim() : undefined);

/** Keeps the entries of a parsed JSON value that are well-formed environments, in order, dropping duplicates by name. */
export function parseEnvironments(raw: unknown): readonly Environment[] {
  const list = Array.isArray(raw) ? raw : raw !== null && typeof raw === 'object' && Array.isArray((raw as { environments?: unknown }).environments) ? (raw as { environments: unknown[] }).environments : [];
  const out: Environment[] = [];
  for (const item of list) {
    if (item === null || typeof item !== 'object') continue;
    const o = item as Record<string, unknown>;
    const name = str(o.name);
    const workspace = str(o.workspace);
    if (name === undefined || workspace === undefined || out.some((e) => e.name === name)) continue;
    const baseDir = str(o.baseDir);
    const agentDefId = str(o.agentDefId);
    const workerRole = str(o.workerRole);
    const scopeId = str(o.scopeId);
    out.push({
      name,
      workspace,
      ...(baseDir !== undefined ? { baseDir } : {}),
      ...(agentDefId !== undefined ? { agentDefId } : {}),
      ...(workerRole !== undefined ? { workerRole } : {}),
      ...(scopeId !== undefined ? { scopeId } : {}),
    });
  }
  return out;
}

/** Where environment presets live: `$NEUSYM_TUI_HOME/environments.json`, else `~/.neusym/tui/environments.json`. */
export function defaultEnvFile(env: Readonly<Record<string, string | undefined>>): string {
  const home = env.NEUSYM_TUI_HOME?.trim();
  if (home) return join(home, 'environments.json');
  return join(env.HOME ?? env.USERPROFILE ?? '.', '.neusym', 'tui', 'environments.json');
}

/** A JSON file of environment presets, written atomically (temp file, then rename) and readable only by its owner. */
export function fileEnvStore(path: string): EnvStore {
  return {
    load() {
      if (!existsSync(path)) return [];
      try {
        return parseEnvironments(JSON.parse(readFileSync(path, 'utf8')));
      } catch {
        return [];
      }
    },
    save(envs) {
      mkdirSync(dirname(path), { recursive: true });
      const tmp = `${path}.tmp`;
      writeFileSync(tmp, `${JSON.stringify({ environments: envs }, null, 2)}\n`, { mode: 0o600 });
      renameSync(tmp, path);
      try {
        chmodSync(path, 0o600);
      } catch {
        // Not every filesystem supports modes; the write already succeeded.
      }
    },
  };
}

/** An in-memory store, for tests and for runs with no writable home. */
export function memoryEnvStore(initial: readonly Environment[] = []): EnvStore & { readonly saved: readonly (readonly Environment[])[] } {
  let current = initial;
  const saved: (readonly Environment[])[] = [];
  return {
    load: () => current,
    save(envs) {
      current = envs;
      saved.push(envs);
    },
    saved,
  };
}
