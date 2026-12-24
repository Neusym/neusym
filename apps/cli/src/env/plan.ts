// `neusym env plan`: plans every member, then checks that they make one environment.

import { createHash } from 'node:crypto';
import {
  loadDriverManifestByPackage,
  loadKitManifestByPackage,
  loadProfileBySpec,
  loadWorkspaceConfig,
  loadWorkspacePackManifests,
  mergeProfileBinding,
  resolveDriverConfigPaths,
  resolveWorkspaceDomain,
} from '@neusym/loader';
import { SEED_KIND_KEYS } from '@neusym/operator';
import { stableJson } from '@neusym/sdk';
import { planWorkspaceDir } from '../index.js';
import { memberEnv, type Environment, type EnvironmentMember } from './environment.js';

/** The ports every member must bind the same way: the shared store, bus and queue. */
export const SHARED_PORTS = ['store', 'bus', 'queue'] as const;

export type EnvironmentCheck =
  | 'member_plan'
  | 'shared_binding'
  | 'one_server'
  | 'role_served_once'
  | 'reviewer_role_served'
  | 'seed_conflict'
  | 'release_routing'
  | 'trial_role_served';

/** The collection an executor that runs agents by definition owns (its runs pin a version). */
const AGENT_DEFS_COLLECTION = 'agent_defs';
/** The level above which an evaluation trial may not run. */
const TRIAL_LEVELS: ReadonlySet<string> = new Set(['observe', 'review', 'draft']);

export interface EnvironmentFinding {
  readonly check: EnvironmentCheck;
  readonly members: readonly string[];
  /** What is wrong, in ids and names only: never a config value, a secret or a connection string. */
  readonly message: string;
}

export interface EnvironmentPlan {
  readonly name: string;
  readonly members: readonly { readonly id: string; readonly run: string; readonly level?: string; readonly kits?: number; readonly roles: readonly string[] }[];
  readonly findings: readonly EnvironmentFinding[];
  readonly ok: boolean;
}

const digest = (text: string): string => createHash('sha256').update(text).digest('hex');

interface MemberFacts {
  readonly member: EnvironmentMember;
  readonly level: string;
  readonly kits: number;
  /** Per shared port the member binds: its driver, config (paths resolved), and digests of its credentials. */
  readonly bindings: ReadonlyMap<string, { readonly driver: string; readonly config: string; readonly secrets: string }>;
  readonly roles: readonly string[];
  readonly reviewerRoles: readonly string[];
  /** Whether a kit provides `releases@1` here (a canary can take this member's runs). */
  readonly releases: boolean;
  /** Whether an executor here runs agents by definition (owns `agent_defs`). */
  readonly runsAgents: boolean;
  /** The worker role this member's evals give trial tasks, when it loads evals. */
  readonly trialRole?: string;
  /** `<kind>:<id>` -> digest of the declared seed. */
  readonly seeds: ReadonlyMap<string, string>;
}

/** A seed's id: what the store keeps it under. */
const seedIdOf = (seed: Record<string, unknown>): string | undefined => {
  for (const key of ['id', 'name', 'scopeId', 'actorId']) {
    if (typeof seed[key] === 'string' && (seed[key] as string).length > 0) return seed[key] as string;
  }
  return undefined;
};

/** What a member declares, read the way it boots, without booting it. */
function factsOf(member: EnvironmentMember, fallbackDirs: readonly string[], hostEnv: Readonly<Record<string, string | undefined>>): MemberFacts {
  const wsDir = member.workspaceDir;
  const ws = loadWorkspaceConfig(wsDir);
  const profile = loadProfileBySpec(ws.profile, wsDir, [...fallbackDirs]);
  const env = memberEnv(member, hostEnv);
  const bindings = new Map<string, { driver: string; config: string; secrets: string }>();
  for (const port of SHARED_PORTS) {
    const merged = mergeProfileBinding(profile.bindings[port], ws.bindingOverrides?.[port]);
    if (!merged.driver) continue;
    let config = merged.config ?? {};
    try {
      const manifest = loadDriverManifestByPackage(merged.driver, wsDir, [...fallbackDirs]);
      config = resolveDriverConfigPaths(config, manifest.configSchema, wsDir);
    } catch {
      // A driver that cannot be read shows in the member's own plan.
    }
    // Credentials are compared by a digest of what they resolve to in the member's environment, so
    // two members naming one variable that holds different values differ, and no value is shown.
    const secrets: Record<string, string> = {};
    for (const [name, ref] of Object.entries(merged.secrets ?? {})) {
      const envName = typeof ref === 'string' && ref.startsWith('env:') ? ref.slice('env:'.length) : undefined;
      const value = envName !== undefined ? env[envName] : undefined;
      secrets[name] = value !== undefined ? `value:${digest(value)}` : `ref:${String(ref)}`;
    }
    bindings.set(port, { driver: merged.driver.replace(/@[^@/]*$/, ''), config: stableJson(config), secrets: stableJson(secrets) });
  }
  const kitManifests = ws.kits.map((spec) => loadKitManifestByPackage(spec, wsDir, [...fallbackDirs]));
  const packs = loadWorkspacePackManifests(wsDir, ws.packs, [...fallbackDirs]);
  const domain = resolveWorkspaceDomain({ workspaceDir: wsDir, workspace: ws, packs, kits: kitManifests });
  const configOf = (kitId: string): Record<string, unknown> | undefined =>
    kitManifests.some((k) => k.id === kitId) ? (domain.kitConfigs[kitId] ?? ws.kitConfigs?.[kitId] ?? {}) : undefined;
  const pool = configOf('worker-pool');
  const roles = Array.isArray(pool?.allowedRoles) ? (pool!.allowedRoles as unknown[]).filter((r): r is string => typeof r === 'string') : [];
  const review = configOf('independent-review');
  const reviewerRoles = typeof review?.reviewerRole === 'string' ? [review.reviewerRole] : [];
  const evals = configOf('evals');
  const trialRole = evals !== undefined ? (typeof evals.trialRole === 'string' ? evals.trialRole : 'eval') : undefined;
  // Named as `neusym seeds` names them (`<kind>:<id>`); lists it does not compare keep their own key.
  const kindOf = new Map<string, string>(Object.entries(SEED_KIND_KEYS).map(([kind, key]) => [key, kind]));
  const seeds = new Map<string, string>();
  for (const [key, list] of Object.entries(domain.seeds)) {
    for (const seed of list as readonly Record<string, unknown>[]) {
      const id = seedIdOf(seed);
      if (id === undefined) continue;
      // `activate: true` is what a seed without it means: the two say the same.
      const { activate, ...content } = seed;
      seeds.set(`${kindOf.get(key) ?? key}:${id}`, digest(stableJson(activate === false ? seed : content)));
    }
  }
  return {
    member,
    level: ws.level,
    kits: ws.kits.length,
    bindings,
    roles,
    reviewerRoles,
    releases: kitManifests.some((k) => k.provides.includes('releases@1')),
    runsAgents: kitManifests.some((k) => k.collections.some((c) => c.name === AGENT_DEFS_COLLECTION)),
    ...(trialRole !== undefined ? { trialRole } : {}),
    seeds,
  };
}

/**
 * Plans every member (as `neusym plan` does), then checks the set: every member binds the same store,
 * bus and queue (compared by driver, resolved config and credential digests); at most one is the
 * server; each worker role is served by exactly one member's pool, unless the file marks it shared;
 * the reviewer role of every independent-review is served by some member's pool; and no two members
 * seed the same kind and id with different content. Findings name members, ports, roles and seed ids,
 * never a value.
 */
export async function planEnvironment(
  environment: Environment,
  fallbackRoot: string | undefined,
  hostEnv: Readonly<Record<string, string | undefined>>
): Promise<EnvironmentPlan> {
  const fallbackDirs = fallbackRoot !== undefined ? [fallbackRoot] : [];
  const findings: EnvironmentFinding[] = [];
  const facts: MemberFacts[] = [];
  const planned = new Map<string, { level: string; kits: number }>();
  for (const member of environment.members) {
    try {
      const summary = await planWorkspaceDir(member.workspaceDir, fallbackRoot, { env: memberEnv(member, hostEnv) });
      planned.set(member.id, { level: summary.level, kits: summary.kits.length });
      facts.push(factsOf(member, fallbackDirs, hostEnv));
    } catch (err) {
      // The whole reason (a composition error lists each problem on its own line), joined on one line.
      const message = (err instanceof Error ? err.message : String(err)).split('\n').map((l) => l.trim()).filter(Boolean).join(' ');
      findings.push({ check: 'member_plan', members: [member.id], message: `Member "${member.id}" does not plan: ${message}` });
    }
  }

  for (const port of SHARED_PORTS) {
    const bound = facts.filter((f) => f.bindings.has(port));
    if (bound.length < 2) continue;
    const first = bound[0]!;
    const a = first.bindings.get(port)!;
    for (const other of bound.slice(1)) {
      const b = other.bindings.get(port)!;
      const parts = [
        ...(a.driver !== b.driver ? [`driver (${a.driver} / ${b.driver})`] : []),
        ...(a.config !== b.config ? ['config'] : []),
        ...(a.secrets !== b.secrets ? ['credentials'] : []),
      ];
      if (parts.length > 0) {
        findings.push({
          check: 'shared_binding',
          members: [first.member.id, other.member.id],
          message: `Members "${first.member.id}" and "${other.member.id}" bind ${port} differently: ${parts.join(', ')} differ.`,
        });
      }
    }
  }

  const servers = environment.members.filter((m) => m.run === 'server');
  if (servers.length > 1) {
    findings.push({ check: 'one_server', members: servers.map((m) => m.id), message: `At most one member runs the server; ${servers.map((m) => `"${m.id}"`).join(', ')} do.` });
  }

  const servedBy = new Map<string, string[]>();
  for (const f of facts) for (const role of f.roles) servedBy.set(role, [...(servedBy.get(role) ?? []), f.member.id]);
  for (const [role, members] of servedBy) {
    if (members.length > 1 && !environment.sharedRoles.includes(role)) {
      findings.push({
        check: 'role_served_once',
        members,
        message: `Worker role "${role}" is served by ${members.map((m) => `"${m}"`).join(' and ')}; serve it in one member, or list it in sharedRoles.`,
      });
    }
  }
  for (const f of facts) {
    for (const role of f.reviewerRoles) {
      if (!servedBy.has(role)) {
        findings.push({
          check: 'reviewer_role_served',
          members: [f.member.id],
          message: `The reviewers of member "${f.member.id}" (role "${role}") are served by no member's worker pool.`,
        });
      }
    }
  }

  // A run resolves its agent's name through its own workspace's releases@1: a member that runs agents
  // without one is never taken by a canary that another member started.
  if (facts.some((f) => f.releases)) {
    for (const f of facts) {
      if (f.runsAgents && !f.releases) {
        findings.push({
          check: 'release_routing',
          members: [f.member.id],
          message: `Member "${f.member.id}" runs agents but loads no releases@1 provider, so a canary started in this environment never takes its tasks; load release-manager there too.`,
        });
      }
    }
  }
  // An evaluation trial runs only at draft or below: its role must be served by such a member.
  for (const f of facts) {
    if (f.trialRole === undefined) continue;
    const servers = facts.filter((o) => o.roles.includes(f.trialRole!));
    if (!servers.some((o) => TRIAL_LEVELS.has(o.level))) {
      findings.push({
        check: 'trial_role_served',
        members: [f.member.id, ...servers.map((o) => o.member.id)],
        message: `The eval trials of member "${f.member.id}" (role "${f.trialRole}") are served by no member at draft or below${servers.length > 0 ? ` (${servers.map((o) => `"${o.member.id}" runs at ${o.level}`).join(', ')})` : ''}; a trial refuses to run above draft.`,
      });
    }
  }

  const seededBy = new Map<string, { member: string; digest: string }[]>();
  for (const f of facts) for (const [key, d] of f.seeds) seededBy.set(key, [...(seededBy.get(key) ?? []), { member: f.member.id, digest: d }]);
  for (const [key, list] of seededBy) {
    if (new Set(list.map((s) => s.digest)).size > 1) {
      findings.push({
        check: 'seed_conflict',
        members: list.map((s) => s.member),
        message: `Members ${list.map((s) => `"${s.member}"`).join(', ')} seed ${key} with different content.`,
      });
    }
  }

  return {
    name: environment.name,
    members: environment.members.map((m) => ({
      id: m.id,
      run: m.run,
      ...(planned.get(m.id) !== undefined ? { level: planned.get(m.id)!.level, kits: planned.get(m.id)!.kits } : {}),
      roles: facts.find((f) => f.member.id === m.id)?.roles ?? [],
    })),
    findings,
    ok: findings.length === 0,
  };
}
