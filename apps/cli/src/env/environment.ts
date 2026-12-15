// The environment file: several workspaces run as one environment (`neusym env`), each a member
// that runs as a server or a worker process. Schema: schemas/environment.schema.json.

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { readConfigFile } from '@neusym/loader';

export interface EnvironmentMember {
  readonly id: string;
  /** The workspace folder, resolved against the environment file. */
  readonly workspaceDir: string;
  readonly run: 'server' | 'worker';
  /** The env file, resolved against the environment file. */
  readonly envFile?: string;
  readonly launcher?: readonly string[];
  readonly args?: readonly string[];
}

export interface Environment {
  readonly name: string;
  /** The environment file. */
  readonly file: string;
  /** Where pid files and logs are kept, resolved against the environment file. */
  readonly runDir: string;
  readonly sharedRoles: readonly string[];
  readonly members: readonly EnvironmentMember[];
}

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

const isStringArray = (v: unknown): v is string[] => Array.isArray(v) && v.every((s) => typeof s === 'string');

/** Reads and checks an environment file (JSON or YAML); every path in it is relative to it. */
export function loadEnvironment(file: string): Environment {
  const path = resolve(file);
  const base = dirname(path);
  const raw = readConfigFile<Record<string, unknown>>(path);
  const bad = (why: string): never => {
    throw new Error(`Environment file ${path}: ${why}`);
  };
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) bad('must be an object.');
  for (const key of Object.keys(raw)) {
    if (!['name', 'runDir', 'sharedRoles', 'members'].includes(key)) bad(`unknown key "${key}".`);
  }
  if (typeof raw.name !== 'string' || !NAME_RE.test(raw.name)) bad(`name must match ${NAME_RE}.`);
  if (raw.runDir !== undefined && (typeof raw.runDir !== 'string' || raw.runDir.length === 0)) bad('runDir must be a path.');
  if (raw.sharedRoles !== undefined && !isStringArray(raw.sharedRoles)) bad('sharedRoles must be a list of roles.');
  if (!Array.isArray(raw.members) || raw.members.length === 0) bad('members must be a non-empty list.');
  const seen = new Set<string>();
  const members = (raw.members as unknown[]).map((m, i): EnvironmentMember => {
    const at = `members[${i}]`;
    if (m === null || typeof m !== 'object' || Array.isArray(m)) bad(`${at} must be an object.`);
    const rec = m as Record<string, unknown>;
    for (const key of Object.keys(rec)) {
      if (!['id', 'workspace', 'run', 'envFile', 'launcher', 'args'].includes(key)) bad(`${at} has unknown key "${key}".`);
    }
    if (typeof rec.id !== 'string' || !NAME_RE.test(rec.id)) bad(`${at}.id must match ${NAME_RE}.`);
    if (seen.has(rec.id as string)) bad(`member id "${String(rec.id)}" is used twice.`);
    seen.add(rec.id as string);
    if (typeof rec.workspace !== 'string' || rec.workspace.length === 0) bad(`${at}.workspace must be a folder.`);
    if (rec.run !== 'server' && rec.run !== 'worker') bad(`${at}.run must be "server" or "worker".`);
    if (rec.envFile !== undefined && (typeof rec.envFile !== 'string' || rec.envFile.length === 0)) bad(`${at}.envFile must be a file.`);
    if (rec.launcher !== undefined && (!isStringArray(rec.launcher) || rec.launcher.length === 0)) bad(`${at}.launcher must be a non-empty list of strings.`);
    if (rec.args !== undefined && !isStringArray(rec.args)) bad(`${at}.args must be a list of strings.`);
    return {
      id: rec.id as string,
      workspaceDir: resolve(base, rec.workspace as string),
      run: rec.run as 'server' | 'worker',
      ...(typeof rec.envFile === 'string' ? { envFile: resolve(base, rec.envFile) } : {}),
      ...(rec.launcher !== undefined ? { launcher: rec.launcher as string[] } : {}),
      ...(rec.args !== undefined ? { args: rec.args as string[] } : {}),
    };
  });
  return {
    name: raw.name as string,
    file: path,
    runDir: resolve(base, typeof raw.runDir === 'string' ? raw.runDir : '.neusym-env'),
    sharedRoles: (raw.sharedRoles as string[] | undefined) ?? [],
    members,
  };
}

/** A member's environment: the host's, then its env file's KEY=VALUE lines (`#` comments, optional quotes). */
export function memberEnv(member: EnvironmentMember, base: Readonly<Record<string, string | undefined>>): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...base };
  if (member.envFile === undefined) return env;
  for (const line of readFileSync(member.envFile, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).replace(/^export\s+/, '').trim();
    let value = trimmed.slice(eq + 1).trim();
    if (value.length >= 2 && (value[0] === '"' || value[0] === "'") && value.endsWith(value[0]!)) value = value.slice(1, -1);
    env[key] = value;
  }
  return env;
}
