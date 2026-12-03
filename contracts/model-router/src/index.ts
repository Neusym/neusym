import assert from 'node:assert/strict';
import type { EventContract, PortContract, RuntimeContext } from '@neusym/sdk';
import contractJson from '../contract.json' with { type: 'json' };

export const MODEL_ROUTER_PORT = 'model-router@1' as const;
export const EVENT_MODEL_ROUTE_FALLBACK = 'model.route_fallback' as const;

export const MODEL_ROUTER_CONTRACT: PortContract = {
  port: MODEL_ROUTER_PORT,
  kind: 'kit',
  capabilities: contractJson.capabilities,
  description: contractJson.description,
};

export const MODEL_ROUTER_EVENTS: readonly EventContract[] = contractJson.events as readonly EventContract[];

/** Declarative routing rule for a named tier or route (e.g. `default`, `fast`, `reasoning`, `synthesis`). */
export interface ModelRouteRule {
  readonly id: string;
  /** Ordered model identifiers (primary first, then fallbacks), e.g. `['anthropic/claude-sonnet-4', 'openai/gpt-4.1']`. */
  readonly candidates: readonly string[];
  /**
   * Optional list-price ceiling per 1M input tokens (USD). Soft: cataloged models above it are
   * filtered out when cheaper options exist; when none do, the ceiling is relaxed and the decision
   * says so with `priceCeilingRelaxed`.
   */
  readonly maxInputUsdPerMillion?: number;
  /** Optional list-price ceiling per 1M output tokens (USD); soft, like `maxInputUsdPerMillion`. */
  readonly maxOutputUsdPerMillion?: number;
  readonly requireTools?: boolean;
  readonly requireJsonSchema?: boolean;
}

export interface RouteSelectInput {
  readonly routeId?: string;
  /**
   * Optional task category key for online contextual bandit (`ucb1`) model selection; when absent,
   * the provider derives one from the task (for `kit-model-router`: its `workerRole`, else the
   * default route). Inside a run, the first selection fixes the category for the whole run, and the
   * run's samples are recorded under it.
   */
  readonly taskCategory?: string;
  /** Model explicitly requested by an agent definition or caller; tried first when present. */
  readonly requestedModel?: string;
  readonly step?: number;
  readonly synthesis?: boolean;
  readonly requireTools?: boolean;
  readonly requireJsonSchema?: boolean;
  /** Estimated prompt input tokens; used to filter candidates by context window and `maxCostUsd`. */
  readonly estimatedInputTokens?: number;
  /** Optional per-call USD budget ceiling; filters candidates whose estimated input cost alone exceeds it. */
  readonly maxCostUsd?: number;
}

/**
 * A hard per-call requirement a candidate must meet: tool calling (`requireTools`), JSON-schema
 * output (`requireJsonSchema`), a context window that holds `estimatedInputTokens`, and an
 * estimated input cost within `maxCostUsd`. The router never relaxes these.
 */
export type ModelRouteRequirement = 'tools' | 'json_schema' | 'context_window' | 'max_cost';

/**
 * Halt code for an executor step whose route had candidates but none met the call's hard
 * requirements (`ModelRouteDecision.unmetRequirements`). The step fails rather than falling back
 * to a default model that may not support what the call needs.
 */
export const CODE_MODEL_ROUTE_REQUIREMENTS_UNMET = 'MODEL_ROUTE_REQUIREMENTS_UNMET' as const;

export interface ModelRouteDecision {
  readonly routeId: string;
  /** Deterministic hash of the active route rule and requested model, pinned on the run manifest. */
  readonly policyHash: string;
  /** First candidate to try, or empty string when no candidates are configured (caller falls back to driver default). */
  readonly primaryModel: string;
  /** Ordered candidates to attempt in sequence. */
  readonly candidates: readonly string[];
  /** Candidates temporarily skipped because they are in cooldown. */
  readonly skippedInCooldown: readonly string[];
  /**
   * Set when route candidates existed but none that is not deprecated met the call's hard
   * requirements: `candidates` is then empty, and this lists (sorted) every requirement that
   * removed a candidate. A caller should not treat this like an unconfigured route.
   */
  readonly unmetRequirements?: readonly ModelRouteRequirement[];
  /** `true` when every candidate meeting the requirements was above the route's soft price ceiling, so it was relaxed. */
  readonly priceCeilingRelaxed?: boolean;
}

export interface ModelRouteOutcomeInput {
  readonly routeId?: string;
  readonly modelId: string;
  readonly ok: boolean;
  readonly errorCode?: string;
  readonly retryable?: boolean;
  readonly retryAfterMs?: number;
  readonly fallbackToModelId?: string;
  readonly policyHash?: string;
}

export interface ModelHealthRecord {
  readonly modelId: string;
  readonly state: 'healthy' | 'cooldown';
  readonly consecutiveFailures: number;
  readonly cooldownUntilMs: number;
  readonly lastErrorCode?: string;
  readonly updatedAt: string;
}

export interface ModelRouteFallbackPayload {
  readonly routeId: string;
  readonly fromModel: string;
  readonly toModel: string;
  readonly errorCode: string;
  readonly policyHash?: string;
}

export interface ModelRouteVersionRecord {
  readonly id: string;
  readonly name: string;
  readonly version: number;
  readonly rule: ModelRouteRule;
  readonly specHash: string;
  readonly createdAt: string;
  readonly createdBy?: string;
}

export interface RegisterRouteVersionInput {
  readonly name: string;
  readonly candidates: readonly string[];
  readonly maxInputUsdPerMillion?: number;
  readonly maxOutputUsdPerMillion?: number;
  readonly requireTools?: boolean;
  readonly requireJsonSchema?: boolean;
}

export interface ActivateRouteVersionInput {
  readonly routeVersionId: string;
  readonly releaseId?: string;
}

export interface ActiveRoutePointer {
  readonly name: string;
  readonly routeVersionId: string;
  readonly version: number;
  readonly releaseId?: string;
  readonly activatedAt: string;
  readonly activatedBy?: string;
}

export interface ModelRouteBanditStats {
  readonly taskCategory: string;
  readonly modelId: string;
  readonly count: number;
  readonly successes: number;
  readonly qualityMean: number;
  readonly meanCostUsd: number;
  readonly p95LatencyMs: number;
  readonly updatedAt: string;
}

export interface RecordBanditSampleInput {
  readonly taskCategory?: string;
  readonly modelId: string;
  readonly succeeded: boolean;
  readonly costUsd?: number;
  readonly latencyMs?: number;
}

export interface ModelRouterPort {
  setRoute(ctx: RuntimeContext, rule: ModelRouteRule): Promise<ModelRouteRule>;
  getRoute(ctx: RuntimeContext, routeId: string): Promise<ModelRouteRule | undefined>;
  listRoutes(ctx: RuntimeContext): Promise<readonly ModelRouteRule[]>;
  selectRoute(ctx: RuntimeContext, input?: RouteSelectInput): Promise<ModelRouteDecision>;
  recordOutcome(ctx: RuntimeContext, outcome: ModelRouteOutcomeInput): Promise<ModelHealthRecord>;
  getHealth(ctx: RuntimeContext, modelId: string): Promise<ModelHealthRecord | undefined>;
  registerRouteVersion?(ctx: RuntimeContext, input: RegisterRouteVersionInput): Promise<ModelRouteVersionRecord>;
  getRouteVersion?(ctx: RuntimeContext, routeVersionId: string): Promise<ModelRouteVersionRecord | undefined>;
  listRouteVersions?(ctx: RuntimeContext, name?: string): Promise<readonly ModelRouteVersionRecord[]>;
  setActiveRouteVersion?(ctx: RuntimeContext, input: ActivateRouteVersionInput): Promise<ActiveRoutePointer>;
  getActiveRouteVersion?(ctx: RuntimeContext, name: string): Promise<ActiveRoutePointer | undefined>;
  /**
   * Switches the tenant's active version of route `name` off: the pointer goes, and so does the
   * live route the activation wrote (unless the route was changed since), so the route from kit
   * config applies again. Returns the pointer that was removed, or `undefined` when nothing was
   * active.
   */
  deactivateRouteVersion?(ctx: RuntimeContext, name: string): Promise<ActiveRoutePointer | undefined>;
  /**
   * Binds an inactive candidate route version for shadow-mode evaluation under `ctx.traceId`
   * without mutating the live route. Pass `undefined` to clear. Ignored in live mode.
   * Candidates of several routes may be bound for one trace; a provider may refuse a second version
   * of a route already bound there, and should keep bindings where every process sharing the store
   * sees them.
   */
  setShadowRouteOverride?(ctx: RuntimeContext, routeVersionId: string | undefined): Promise<void>;
  recordBanditSample?(ctx: RuntimeContext, input: RecordBanditSampleInput): Promise<ModelRouteBanditStats>;
  getBanditStats?(ctx: RuntimeContext, taskCategory?: string): Promise<readonly ModelRouteBanditStats[]>;
}

export interface ModelRouterContractFixture {
  router: ModelRouterPort;
  ctx: RuntimeContext;
  /** A context of another tenant. */
  otherTenantCtx: RuntimeContext;
  cleanup?: () => Promise<void> | void;
}

export type ModelRouterContractFixtureBuilder = () =>
  | Promise<ModelRouterContractFixture>
  | ModelRouterContractFixture;

export interface ModelRouterContractCase {
  name: string;
  run(): Promise<void>;
}

export function buildModelRouterContractCases(
  createFixture: ModelRouterContractFixtureBuilder
): readonly ModelRouterContractCase[] {
  const withFixture = async (body: (f: ModelRouterContractFixture) => Promise<void>): Promise<void> => {
    const fixture = await createFixture();
    try {
      await body(fixture);
    } finally {
      await fixture.cleanup?.();
    }
  };

  return [
    {
      name: 'persists routes, selects deterministic ordered candidates with a stable policyHash, and skips cooling-down models',
      run: () =>
        withFixture(async ({ router, ctx }) => {
          await router.setRoute(ctx, {
            id: 'primary',
            candidates: ['anthropic/claude-sonnet-4', 'openai/gpt-4.1'],
          });

          const saved = await router.getRoute(ctx, 'primary');
          assert.deepEqual(saved?.candidates, ['anthropic/claude-sonnet-4', 'openai/gpt-4.1']);

          const first = await router.selectRoute(ctx, { routeId: 'primary' });
          const second = await router.selectRoute(ctx, { routeId: 'primary' });
          assert.equal(first.primaryModel, 'anthropic/claude-sonnet-4');
          assert.deepEqual(first.candidates, ['anthropic/claude-sonnet-4', 'openai/gpt-4.1']);
          assert.equal(first.policyHash, second.policyHash);
          assert.ok(first.policyHash.length > 0);

          await router.recordOutcome(ctx, {
            routeId: 'primary',
            modelId: 'anthropic/claude-sonnet-4',
            ok: false,
            errorCode: 'MODEL_RATE_LIMITED',
            retryable: true,
            retryAfterMs: 60_000,
            fallbackToModelId: 'openai/gpt-4.1',
            policyHash: first.policyHash,
          });

          const health = await router.getHealth(ctx, 'anthropic/claude-sonnet-4');
          assert.equal(health?.state, 'cooldown');

          const afterCooldown = await router.selectRoute(ctx, { routeId: 'primary' });
          assert.equal(afterCooldown.primaryModel, 'openai/gpt-4.1');
          assert.deepEqual(afterCooldown.skippedInCooldown, ['anthropic/claude-sonnet-4']);

          await router.recordOutcome(ctx, {
            routeId: 'primary',
            modelId: 'anthropic/claude-sonnet-4',
            ok: true,
          });
          const recovered = await router.getHealth(ctx, 'anthropic/claude-sonnet-4');
          assert.equal(recovered?.state, 'healthy');
        }),
    },
    {
      name: 'contract review #30: keeps routes and model health per tenant',
      run: () =>
        withFixture(async ({ router, ctx, otherTenantCtx }) => {
          await router.setRoute(ctx, { id: 'private', candidates: ['openai/gpt-4.1'] });
          assert.equal(await router.getRoute(otherTenantCtx, 'private'), undefined);
          assert.ok((await router.listRoutes(otherTenantCtx)).every((r) => r.id !== 'private'));

          await router.recordOutcome(ctx, { modelId: 'openai/gpt-4.1', ok: false, retryable: true, retryAfterMs: 60_000 });
          assert.equal((await router.getHealth(ctx, 'openai/gpt-4.1'))?.state, 'cooldown');
          assert.equal(await router.getHealth(otherTenantCtx, 'openai/gpt-4.1'), undefined);
        }),
    },
    {
      name: 'contract review #30: a non-retryable refusal does not cool a model down, and a price cap filters candidates',
      run: () =>
        withFixture(async ({ router, ctx }) => {
          await router.recordOutcome(ctx, { modelId: 'openai/gpt-4o', ok: false, retryable: false, errorCode: 'MODEL_HTTP_CLIENT_ERROR' });
          assert.equal((await router.getHealth(ctx, 'openai/gpt-4o'))?.state, 'healthy');

          // gpt-4o lists at $2.50 per 1M input tokens, gpt-4o-mini at $0.15.
          await router.setRoute(ctx, {
            id: 'cheap',
            candidates: ['openai/gpt-4o', 'openai/gpt-4o-mini'],
            maxInputUsdPerMillion: 1,
          });
          const decision = await router.selectRoute(ctx, { routeId: 'cheap' });
          assert.equal(decision.primaryModel, 'openai/gpt-4o-mini');
          assert.deepEqual(decision.candidates, ['openai/gpt-4o-mini']);
        }),
    },
  ];
}
