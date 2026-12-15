// What every command module shares: the parsed arguments and their readers, the result type, and
// the small helpers commands use to reach a port, print JSON and name who decides.

import type { WorkspaceSession } from '../session.js';

export interface CommandResult {
  exitCode: number;
  stdout: string;
}

export interface ParsedArgs {
  positionals: string[];
  /** Every value given for each `--flag value` (repeatable flags keep all of them). */
  values: Map<string, string[]>;
  /** Flags given without a value. */
  switches: Set<string>;
}

/** Flags that never take a value. */
const SWITCHES = new Set([
  'json',
  'full',
  'shadow',
  'failures',
  'redeliver',
  'watch',
  'held-out',
  'lock',
  'definitions',
  'seals',
  'no-evidence',
  'allow-cost-increase',
  'bootstrap',
  'continue-on-step-failure',
  'include-trials',
  'auto-route',
  'activate',
  'active-only',
  'frozen-only',
  'include-invalidated',
  'include-expired',
  'spans',
  'trajectory',
  'no-trajectory',
  'recorded-turns',
  'live',
  'sweep',
  'fail-on-drift',
]);

export function parseArgs(argv: readonly string[]): ParsedArgs {
  const parsed: ParsedArgs = { positionals: [], values: new Map(), switches: new Set() };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (!arg.startsWith('--')) {
      parsed.positionals.push(arg);
      continue;
    }
    const name = arg.slice(2);
    if (SWITCHES.has(name)) {
      parsed.switches.add(name);
      continue;
    }
    const value = argv[i + 1];
    if (value === undefined || value.startsWith('--')) throw new Error(`Option --${name} needs a value.`);
    parsed.values.set(name, [...(parsed.values.get(name) ?? []), value]);
    i++;
  }
  return parsed;
}

export function one(args: ParsedArgs, name: string): string | undefined {
  return args.values.get(name)?.at(-1);
}

export function all(args: ParsedArgs, name: string): string[] {
  return args.values.get(name) ?? [];
}

export function positiveInt(args: ParsedArgs, name: string): number | undefined {
  const raw = one(args, name);
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) throw new Error(`--${name} must be a positive integer, got "${raw}".`);
  return n;
}

export function requirePort<T>(session: WorkspaceSession, port: string): T {
  const found = session.port<T>(port);
  if (!found) throw new Error(`This workspace loads no kit providing ${port}; add it to workspace.json "kits".`);
  return found;
}

export function json(value: unknown): CommandResult {
  return { exitCode: 0, stdout: JSON.stringify(value, null, 2) };
}

/**
 * The person a decision is recorded for (`--as`). The CLI trusts whoever runs it with the workspace,
 * so it never decides as itself: separation of duties compares this name with the requester's, and
 * the record keeps it as `decidedBy` / `reconciledBy`. (`@neusym/server` takes it from the caller's token.)
 */
export function decider(args: ParsedArgs, usage: string): string {
  const actorId = one(args, 'as')?.trim();
  if (!actorId) throw new Error(`Name who decides with --as <actorId>.\n${usage}`);
  return actorId;
}
