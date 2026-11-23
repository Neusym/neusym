import assert from 'node:assert/strict';
import type { EventContract, PortContract, RuntimeContext } from '@nsym/sdk';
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
  /** Optional list-price ceiling per 1M input tokens (USD); cataloged models above it are filtered out when cheaper options exist. */
  readonly maxInputUsdPerMillion?: number;
  /** Optional list-price ceiling per 1M output tokens (USD). */
  readonly maxOutputUsdPerMillion?: number;
  readonly requireTools?: boolean;
  readonly requireJsonSchema?: boolean;
}

export interface RouteSelectInput {
  readonly routeId?: string;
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

export interface ModelRouteDecision {
  readonly routeId: string;
  /** Deterministic Z1 hash of the active route rule and requested model, suitable for `RunManifest` pinning. */
  readonly policyHash: string;
  /** First candidate to try, or empty string when no candidates are configured (caller falls back to engine default). */
  readonly primaryModel: string;
  /** Ordered candidates to attempt in sequence. */
  readonly candidates: readonly string[];
  /** Candidates temporarily skipped because they are in cooldown. */
  readonly skippedInCooldown: readonly string[];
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

export interface ModelRouterPort {
  setRoute(ctx: RuntimeContext, rule: ModelRouteRule): Promise<ModelRouteRule>;
  getRoute(ctx: RuntimeContext, routeId: string): Promise<ModelRouteRule | undefined>;
  listRoutes(ctx: RuntimeContext): Promise<readonly ModelRouteRule[]>;
  selectRoute(ctx: RuntimeContext, input?: RouteSelectInput): Promise<ModelRouteDecision>;
  recordOutcome(ctx: RuntimeContext, outcome: ModelRouteOutcomeInput): Promise<ModelHealthRecord>;
  getHealth(ctx: RuntimeContext, modelId: string): Promise<ModelHealthRecord | undefined>;
}

export interface ModelRouterContractFixture {
  router: ModelRouterPort;
  ctx: RuntimeContext;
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
  ];
}
