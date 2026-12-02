import assert from 'node:assert/strict';
import type {
  EventContract,
  EventWhereClause,
  PortContract,
  RuntimeContext,
  StoredEvent,
} from '@neusym/sdk';
import contractJson from '../contract.json' with { type: 'json' };

export const EVENT_ROUTER_PORT = 'event-router@1' as const;

export const EVENT_ROUTE_DECIDED = 'route.decided' as const;
export const EVENT_ROUTE_IGNORED = 'route.ignored' as const;
export const EVENT_ROUTE_ESCALATED = 'route.escalated' as const;

export const EVENT_ROUTER_EVENTS: readonly EventContract[] = (contractJson.events ??
  []) as readonly EventContract[];

export const EVENT_ROUTER_CONTRACT: PortContract = {
  port: EVENT_ROUTER_PORT,
  kind: 'kit',
  capabilities: contractJson.capabilities,
  description: contractJson.description,
};

/**
 * How a catalog route matches events:
 * - `rule`: fast deterministic symbolic routing in the bus handler (`<1ms`, zero LLM cost).
 * - `semantic_llm`: queues a governed read-only LLM check task with a closed-enum `outputSchema`
 *   to decide whether to route, ignore, or escalate for human review.
 * - `hybrid`: attempts deterministic `where` fast-path first; if unmet (or if no `where` is set),
 *   falls back to the queued LLM semantic check.
 */
export type EventRouteMode = 'rule' | 'semantic_llm' | 'hybrid';

export type RoutingUrgency = 'low' | 'high';
export type RoutingStrategy = 'rule' | 'semantic_llm' | 'fallback';
export type RoutingVerdictDecision = 'ignore' | 'route' | 'escalate_human';
export type RouteContextMode = 'tainted_payload' | 'envelope_only';

export type RoutingDecisionStatus =
  | 'pending_llm_check'
  | 'routed'
  | 'ignored'
  | 'escalated'
  | 'failed';

export interface RouteTargetSpec {
  /**
   * Operator-authored prompt template for the downstream task. May only reference kernel-stamped
   * envelope fields (`{{type}}`, `{{id}}`, `{{source}}`, `{{runId}}`, `{{taskId}}`, `{{actorId}}`)
   * and validated scalar routing fields (`{{routeId}}`, `{{urgency}}`, `{{reasonCode}}`, `{{entityIds}}`).
   */
  readonly promptTemplate: string;
  readonly workerRole?: string;
  readonly agentDefId?: string;
  readonly goalId?: string;
  readonly procedureInput?: Readonly<Record<string, unknown>>;
  /**
   * - `tainted_payload` (default): attaches the source event payload as `tainted: true`.
   * - `envelope_only`: attaches only kernel-stamped scalar envelope metadata (`tainted: false`)
   *   so clean downstream actors stay untainted and read raw data through a `declassifies` tool.
   *   It is a tasks@1 `trusted_envelope` item; when a field is not an identifier-like scalar it is
   *   attached tainted instead (`findUntrustedEnvelopeContent`).
   */
  readonly contextMode?: RouteContextMode;
}

export interface EventRouteDefinition {
  readonly id: string;
  /** Semantic description presented to the LLM router when choosing among candidate routes. */
  readonly description: string;
  /** Optional short examples illustrating when this route applies. */
  readonly examples?: readonly string[];
  readonly mode: EventRouteMode;
  /** Event type pattern (`exact`, `<prefix>.*`, or `*`). */
  readonly on?: string;
  /** List of event type patterns (`exact`, `<prefix>.*`, or `*`). */
  readonly onAny?: readonly string[];
  /** Symbolic predicate pre-filter (required for `rule` specificity; optional fast-path for `hybrid`). */
  readonly where?: EventWhereClause;
  readonly target: RouteTargetSpec;
  readonly urgencyDefault?: RoutingUrgency;
  readonly notifyOnEscalate?: boolean;
  readonly enabled?: boolean;
  /** Higher priority routes are evaluated earlier in rule fast-path order (default `0`). */
  readonly priority?: number;
}

export interface EventRouteRecord extends EventRouteDefinition {
  readonly tenantId: string;
  readonly version: number;
  readonly enabled: boolean;
  readonly priority: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly createdBy?: string;
}

/** Strict closed-schema verdict returned by the read-only LLM semantic check task. */
export interface SemanticCheckVerdict {
  readonly decision: RoutingVerdictDecision;
  readonly routeId: string;
  readonly urgency: RoutingUrgency;
  readonly confidence: number;
  readonly entityIds?: readonly string[];
  readonly reasonCode: string;
}

export interface RoutingDecisionRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly sourceEventId: string;
  readonly sourceEventType: string;
  readonly sourceEventSource: string;
  readonly strategy: RoutingStrategy;
  readonly status: RoutingDecisionStatus;
  readonly routeId?: string;
  readonly candidateRouteIds?: readonly string[];
  readonly routerTaskId?: string;
  readonly targetTaskId?: string;
  readonly urgency?: RoutingUrgency;
  readonly confidence?: number;
  readonly entityIds?: readonly string[];
  readonly reasonCode?: string;
  /**
   * When a `pending_llm_check` decision stops waiting for its check task (set only when the provider
   * has a check timeout). Past it, the decision settles under the failure policy with reason code
   * `ROUTER_TASK_TIMEOUT`, so an event whose check never finishes is never left unrouted.
   */
  readonly checkDeadlineAt?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** The reason code of a decision whose semantic check did not finish before `checkDeadlineAt`. */
export const REASON_ROUTER_TASK_TIMEOUT = 'ROUTER_TASK_TIMEOUT' as const;

export interface RouteDecidedPayload {
  readonly decisionId: string;
  readonly sourceEventId: string;
  readonly sourceEventType: string;
  readonly strategy: RoutingStrategy;
  readonly routeId: string;
  readonly urgency: RoutingUrgency;
  readonly confidence?: number;
  readonly reasonCode?: string;
  readonly targetTaskId: string;
  readonly routerTaskId?: string;
}

export interface RouteIgnoredPayload {
  readonly decisionId: string;
  readonly sourceEventId: string;
  readonly sourceEventType: string;
  readonly strategy: RoutingStrategy;
  readonly confidence?: number;
  readonly reasonCode?: string;
  readonly routerTaskId?: string;
}

export interface RouteEscalatedPayload {
  readonly decisionId: string;
  readonly sourceEventId: string;
  readonly sourceEventType: string;
  readonly strategy: RoutingStrategy;
  readonly routeId?: string;
  readonly urgency: RoutingUrgency;
  readonly confidence?: number;
  readonly reasonCode?: string;
  readonly routerTaskId?: string;
}

export interface ListEventRoutesFilter {
  readonly mode?: EventRouteMode;
  readonly enabledOnly?: boolean;
}

export interface ListRoutingDecisionsFilter {
  readonly status?: RoutingDecisionStatus;
  readonly sourceEventId?: string;
  readonly limit?: number;
}

export interface EventRouterPort {
  registerRoute(ctx: RuntimeContext, route: EventRouteDefinition): Promise<EventRouteRecord>;
  removeRoute(ctx: RuntimeContext, routeId: string): Promise<boolean>;
  getRoute(ctx: RuntimeContext, routeId: string): Promise<EventRouteRecord | undefined>;
  listRoutes(ctx: RuntimeContext, filter?: ListEventRoutesFilter): Promise<readonly EventRouteRecord[]>;
  getDecision(ctx: RuntimeContext, decisionId: string): Promise<RoutingDecisionRecord | undefined>;
  listDecisions(ctx: RuntimeContext, filter?: ListRoutingDecisionsFilter): Promise<readonly RoutingDecisionRecord[]>;
  routeEvent(ctx: RuntimeContext, event: StoredEvent): Promise<RoutingDecisionRecord | undefined>;
}

export interface EventRouterContractFixture {
  readonly router: EventRouterPort;
  readonly ctx: RuntimeContext;
  readonly otherTenantCtx: RuntimeContext;
  cleanup?: () => Promise<void> | void;
}

export interface EventRouterContractCase {
  readonly name: string;
  run(): Promise<void>;
}

export function buildEventRouterContractCases(
  createFixture: () => Promise<EventRouterContractFixture> | EventRouterContractFixture
): readonly EventRouterContractCase[] {
  return [
    {
      name: 'registers, lists, isolates per tenant, and removes routes cleanly',
      run: async () => {
        const fixture = await createFixture();
        try {
          const saved = await fixture.router.registerRoute(fixture.ctx, {
            id: 'urgent-ops',
            description: 'Route urgent operational incidents',
            mode: 'rule',
            on: 'external.event.received',
            where: { 'payload.priority': 'high' },
            target: { promptTemplate: 'Investigate {{type}} {{id}}' },
            priority: 10,
          });
          assert.equal(saved.id, 'urgent-ops');
          assert.equal(saved.version, 1);
          assert.equal(saved.enabled, true);

          const fetched = await fixture.router.getRoute(fixture.ctx, 'urgent-ops');
          assert.equal(fetched?.id, 'urgent-ops');
          assert.equal(await fixture.router.getRoute(fixture.otherTenantCtx, 'urgent-ops'), undefined);

          const list = await fixture.router.listRoutes(fixture.ctx, { enabledOnly: true });
          assert.equal(list.length, 1);

          const removed = await fixture.router.removeRoute(fixture.ctx, 'urgent-ops');
          assert.equal(removed, true);
          assert.equal(await fixture.router.getRoute(fixture.ctx, 'urgent-ops'), undefined);
        } finally {
          await fixture.cleanup?.();
        }
      },
    },
    {
      name: 'routes deterministically on rule match and records idempotent decision',
      run: async () => {
        const fixture = await createFixture();
        try {
          await fixture.router.registerRoute(fixture.ctx, {
            id: 'fast-rule',
            description: 'Deterministic rule route',
            mode: 'rule',
            on: 'ops.alert',
            where: { 'payload.severity': { $in: ['high', 'critical'] } },
            target: { promptTemplate: 'Handle {{routeId}} for {{type}} {{id}}' },
          });

          const ev: StoredEvent = {
            seq: 1,
            id: 'ev-rule-1',
            tenantId: fixture.ctx.tenantId,
            type: 'ops.alert',
            source: 'monitor',
            traceId: fixture.ctx.traceId,
            occurredAt: fixture.ctx.nowIso(),
            payload: { severity: 'critical', code: 'DB_DOWN' },
          };
          const first = await fixture.router.routeEvent(fixture.ctx, ev);
          assert.equal(first?.status, 'routed');
          assert.equal(first?.strategy, 'rule');
          assert.equal(first?.routeId, 'fast-rule');
          assert.ok(first?.targetTaskId);

          // Redelivery returns the exact same decision without creating a second task
          const second = await fixture.router.routeEvent(fixture.ctx, ev);
          assert.equal(second?.id, first?.id);
          assert.equal(second?.targetTaskId, first?.targetTaskId);
        } finally {
          await fixture.cleanup?.();
        }
      },
    },
  ];
}
