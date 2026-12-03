import assert from 'node:assert/strict';
import type { TaskAcceptanceCriterion } from '@neusym/contract-tasks';
import type { EventContract, PortContract, RuntimeContext } from '@neusym/sdk';
import contractJson from '../contract.json' with { type: 'json' };

export const CONSTRAINTS_PORT = 'constraints@1' as const;

export const CONSTRAINTS_CONTRACT: PortContract = {
  port: CONSTRAINTS_PORT,
  kind: 'kit',
  capabilities: contractJson.capabilities,
  description: contractJson.description,
};

export const EVENT_CONSTRAINTS_CHANGED = 'constraints.changed' as const;
export const CONSTRAINTS_EVENTS: readonly EventContract[] = contractJson.events as readonly EventContract[];

export const MAX_CONSTRAINT_RULE_CHARS = 240;
export const MAX_CONSTRAINTS_PER_SET = 64;
export const CONSTRAINTS_CONTEXT_KIND = 'active_constraints' as const;
export const CODE_INVALID_CONSTRAINT_SET = 'INVALID_CONSTRAINT_SET' as const;

export type ConstraintKind = 'never' | 'always' | 'required_check' | 'split_rule';
export const CONSTRAINT_KINDS: readonly ConstraintKind[] = Object.freeze([
  'never',
  'always',
  'required_check',
  'split_rule',
] as const);

/**
 * Which work a constraint applies to. Resolvers fill `workerRole` (the task's role) and `paths` (its
 * lease paths); nothing fills a work kind, tool names or goal tags yet, so the constraints kit refuses
 * `workKinds`, `toolNames` and `goalTags` rather than store a rule that would never apply.
 */
export interface ConstraintScopeMatch {
  /** Reserved: refused at registration until a resolver supplies `workKind`. */
  readonly workKinds?: readonly string[];
  readonly workerRoles?: readonly string[];
  readonly pathPrefixes?: readonly string[];
  /** Reserved: refused at registration until a resolver supplies `toolNames`. */
  readonly toolNames?: readonly string[];
  /** Reserved: refused at registration until a resolver supplies `goalTags`. */
  readonly goalTags?: readonly string[];
}

export interface ConstraintSplitSpec {
  readonly strategy: 'by_path_prefix' | 'by_entity' | 'sequential_freeze';
  readonly maxScopeItems?: number;
  readonly disjointPathPrefixes?: readonly string[];
}

export interface ConstraintEntry {
  readonly id: string;
  readonly kind: ConstraintKind;
  /** Hard-capped <= 240 single-line chars: deterministic constraint, never a transcript. */
  readonly rule: string;
  readonly scopeMatch?: ConstraintScopeMatch;
  readonly checkSpec?: TaskAcceptanceCriterion;
  readonly splitSpec?: ConstraintSplitSpec;
}

export interface ConstraintSetVersionRecord {
  readonly id: string;
  readonly name: string;
  readonly version: number;
  readonly domain?: string;
  readonly entries: readonly ConstraintEntry[];
  readonly specHash: string;
  readonly createdAt: string;
  readonly createdBy?: string;
}

export interface ActiveConstraintSetPointer {
  readonly name: string;
  readonly constraintSetVersionId: string;
  readonly version: number;
  readonly releaseId?: string;
  readonly activatedAt: string;
  readonly activatedBy?: string;
}

export interface RegisterConstraintSetInput {
  readonly name: string;
  readonly domain?: string;
  readonly entries: readonly ConstraintEntry[];
}

export interface ActivateConstraintSetInput {
  readonly constraintSetVersionId: string;
  readonly releaseId?: string;
}

export interface ConstraintResolveScope {
  readonly workKind?: string;
  readonly workerRole?: string;
  readonly paths?: readonly string[];
  readonly toolNames?: readonly string[];
  readonly goalTags?: readonly string[];
}

export interface ConstraintsChangedPayload {
  /** `deactivated` names the version whose activation was removed. */
  readonly action: 'registered' | 'activated' | 'deactivated';
  readonly name: string;
  readonly constraintSetVersionId: string;
  readonly version: number;
  readonly releaseId?: string;
}

/**
 * A task's own acceptance criteria plus the operator `required_check` specs that apply to it. An
 * operator check is never dropped or replaced: a task criterion that reuses its id (for example one a
 * model wrote into a plan step) is checked as well, and only an exact copy of the check is merged
 * into one. Criteria are judged one by one, so two with the same id are simply both enforced.
 */
export function mergeRequiredChecks(
  taskCriteria: readonly TaskAcceptanceCriterion[] | undefined,
  requiredChecks: readonly TaskAcceptanceCriterion[]
): TaskAcceptanceCriterion[] {
  const merged: TaskAcceptanceCriterion[] = [];
  const seen = new Set<string>();
  for (const criterion of [...(taskCriteria ?? []), ...requiredChecks]) {
    const key = JSON.stringify(criterion);
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(criterion);
  }
  return merged;
}

export function matchesConstraintScope(
  match: ConstraintScopeMatch | undefined,
  scope: ConstraintResolveScope | undefined
): boolean {
  if (!match) return true;
  if (match.workKinds && match.workKinds.length > 0) {
    if (!scope?.workKind || !match.workKinds.includes(scope.workKind)) return false;
  }
  if (match.workerRoles && match.workerRoles.length > 0) {
    if (!scope?.workerRole || !match.workerRoles.includes(scope.workerRole)) return false;
  }
  if (match.pathPrefixes && match.pathPrefixes.length > 0) {
    if (!scope?.paths || scope.paths.length === 0) return false;
    const hit = scope.paths.some((p) => match.pathPrefixes!.some((pfx) => p.startsWith(pfx)));
    if (!hit) return false;
  }
  if (match.toolNames && match.toolNames.length > 0) {
    if (!scope?.toolNames || scope.toolNames.length === 0) return false;
    const hit = scope.toolNames.some((t) => match.toolNames!.includes(t));
    if (!hit) return false;
  }
  if (match.goalTags && match.goalTags.length > 0) {
    if (!scope?.goalTags || scope.goalTags.length === 0) return false;
    const hit = scope.goalTags.some((g) => match.goalTags!.includes(g));
    if (!hit) return false;
  }
  return true;
}

export interface ConstraintsPort {
  registerConstraintSet(ctx: RuntimeContext, input: RegisterConstraintSetInput): Promise<ConstraintSetVersionRecord>;
  getConstraintSet(ctx: RuntimeContext, versionId: string): Promise<ConstraintSetVersionRecord | undefined>;
  listConstraintSets(ctx: RuntimeContext, name?: string): Promise<readonly ConstraintSetVersionRecord[]>;
  setActiveConstraintSet(ctx: RuntimeContext, input: ActivateConstraintSetInput): Promise<ActiveConstraintSetPointer>;
  getActiveConstraintSet(ctx: RuntimeContext, name: string): Promise<ActiveConstraintSetPointer | undefined>;
  listActiveConstraintSets(ctx: RuntimeContext): Promise<readonly ConstraintSetVersionRecord[]>;
  /**
   * Switches the tenant's active version of `name` off, so none of its entries apply any more.
   * Returns the pointer that was removed, or `undefined` when nothing was active (no event then).
   * A static set of the same name from kit config is not tenant state and applies again.
   */
  deactivateConstraintSet?(ctx: RuntimeContext, name: string): Promise<ActiveConstraintSetPointer | undefined>;
  resolveMatchingConstraints(ctx: RuntimeContext, scope?: ConstraintResolveScope): Promise<readonly ConstraintEntry[]>;
  /**
   * Binds an inactive candidate version for shadow-mode evaluation under `ctx.traceId` without
   * mutating the live active pointer. Pass `undefined` to clear. Ignored in live mode.
   * Candidates of several sets may be bound for one trace; a provider may refuse a second version
   * of a set already bound there, and should keep bindings where every process sharing the store
   * sees them.
   */
  setShadowConstraintSetOverride?(ctx: RuntimeContext, versionId: string | undefined): Promise<void>;
}

export interface ConstraintsContractFixture {
  constraints: ConstraintsPort;
  ctx: RuntimeContext;
  otherTenantCtx: RuntimeContext;
  cleanup?: () => Promise<void> | void;
}

export type ConstraintsContractFixtureBuilder = () =>
  | Promise<ConstraintsContractFixture>
  | ConstraintsContractFixture;

export interface ConstraintsContractCase {
  name: string;
  run(): Promise<void>;
}

export function buildConstraintsContractCases(
  createFixture: ConstraintsContractFixtureBuilder
): readonly ConstraintsContractCase[] {
  const withFixture = async (body: (f: ConstraintsContractFixture) => Promise<void>): Promise<void> => {
    const fixture = await createFixture();
    try {
      await body(fixture);
    } finally {
      await fixture.cleanup?.();
    }
  };

  return [
    {
      name: 'registers monotonic versions, activates pointers, matches scopes fail-safely, and rejects transcripts > 240 chars',
      run: () =>
        withFixture(async ({ constraints, ctx, otherTenantCtx }) => {
          // Rejects multi-line or > 240-char rules
          await assert.rejects(
            () =>
              constraints.registerConstraintSet(ctx, {
                name: 'bad-long',
                entries: [{ id: 'c1', kind: 'never', rule: 'x'.repeat(241) }],
              }),
            (err: { code?: string }) => err.code === CODE_INVALID_CONSTRAINT_SET
          );
          await assert.rejects(
            () =>
              constraints.registerConstraintSet(ctx, {
                name: 'bad-multiline',
                entries: [{ id: 'c1', kind: 'never', rule: 'line1\nline2' }],
              }),
            (err: { code?: string }) => err.code === CODE_INVALID_CONSTRAINT_SET
          );

          const v1 = await constraints.registerConstraintSet(ctx, {
            name: 'safety-core',
            domain: 'ops',
            entries: [
              { id: 'global-1', kind: 'never', rule: 'Never skip validation before shipping.' },
              {
                id: 'api-only',
                kind: 'always',
                rule: 'Always preserve backward-compatible response fields.',
                scopeMatch: { pathPrefixes: ['src/api/'] },
              },
            ],
          });
          assert.equal(v1.id, 'safety-core@v1');
          assert.equal(v1.version, 1);

          // Not active yet -> resolve returns []
          assert.deepEqual(await constraints.resolveMatchingConstraints(ctx, { paths: ['src/api/v1.ts'] }), []);

          const ptr = await constraints.setActiveConstraintSet(ctx, { constraintSetVersionId: v1.id });
          assert.equal(ptr.constraintSetVersionId, 'safety-core@v1');

          // Scope matching: global-1 matches everywhere; api-only only when pathPrefixes matches
          const generic = await constraints.resolveMatchingConstraints(ctx, { paths: ['docs/readme.md'] });
          assert.deepEqual(generic.map((e) => e.id), ['global-1']);

          const apiMatched = await constraints.resolveMatchingConstraints(ctx, { paths: ['src/api/users.ts'] });
          assert.deepEqual(apiMatched.map((e) => e.id), ['global-1', 'api-only']);

          // Tenant isolation
          assert.equal(await constraints.getConstraintSet(otherTenantCtx, v1.id), undefined);
          assert.deepEqual(await constraints.listActiveConstraintSets(otherTenantCtx), []);
        }),
    },
  ];
}
