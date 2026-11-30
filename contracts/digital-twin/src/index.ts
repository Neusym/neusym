import assert from 'node:assert/strict';
import type { PortContract, RuntimeContext } from '@neusym/sdk';
import contractJson from '../contract.json' with { type: 'json' };

export const DIGITAL_TWIN_PORT = 'digital-twin@1' as const;
export const DIGITAL_TWIN_SIMULATE_TOOL = 'digital_twin.simulate' as const;

export const DIGITAL_TWIN_CONTRACT: PortContract = {
  port: DIGITAL_TWIN_PORT,
  kind: 'kit',
  capabilities: contractJson.capabilities,
  description: contractJson.description,
};

export interface TwinEntityRecord {
  readonly id: string;
  readonly kind: string;
  readonly attributes: Readonly<Record<string, unknown>>;
  /** Upstream entity ids that this entity depends on (reverse edges propagate blast radius). */
  readonly dependsOnIds?: readonly string[];
  readonly allowedScopes?: readonly string[];
  readonly observedAtMs: number;
}

export interface UpsertTwinEntityInput {
  readonly id: string;
  readonly kind: string;
  readonly attributes: Readonly<Record<string, unknown>>;
  readonly dependsOnIds?: readonly string[];
  readonly allowedScopes?: readonly string[];
  readonly observedAtMs?: number;
}

export interface TwinInvariant {
  readonly id: string;
  readonly entityKind: string;
  readonly description: string;
  readonly requiredAttributes?: readonly string[];
  readonly numericBounds?: Readonly<Record<string, { readonly min?: number; readonly max?: number }>>;
  readonly forbidDelete?: boolean;
}

export interface TwinTransitionOp {
  readonly op: 'upsert' | 'patch' | 'delete';
  readonly entityId: string;
  readonly kind?: string;
  readonly attributes?: Readonly<Record<string, unknown>>;
  readonly dependsOnIds?: readonly string[];
}

export interface TwinInvariantViolation {
  readonly invariantId: string;
  readonly entityId: string;
  readonly message: string;
}

export interface SimulateTwinTransitionInput {
  readonly operations: readonly TwinTransitionOp[];
  readonly maxBlastRadius?: number;
  readonly maxStalenessMs?: number;
}

export interface TwinSimulationResult {
  readonly valid: boolean;
  readonly mutatedEntityIds: readonly string[];
  readonly impactedEntityIds: readonly string[];
  readonly blastRadius: number;
  /** Oldest live observation among the entities the transition reaches (mutated or impacted). */
  readonly maxObservedStalenessMs: number;
  readonly stale: boolean;
  /** Invariant breaks of the reached entities, plus the synthetic budget and size violations. */
  readonly violations: readonly TwinInvariantViolation[];
}

/** A page of a listing, in id order: pass the last returned id as `afterId` for the next page. */
export interface ListTwinPageOptions {
  readonly afterId?: string;
  /** Default 100, at most 1000. */
  readonly limit?: number;
}

export interface ListTwinEntitiesOptions extends ListTwinPageOptions {
  readonly kind?: string;
}

export interface DigitalTwinPort {
  upsertEntity(ctx: RuntimeContext, input: UpsertTwinEntityInput): Promise<TwinEntityRecord>;
  getEntity(ctx: RuntimeContext, entityId: string): Promise<TwinEntityRecord | undefined>;
  registerInvariant(ctx: RuntimeContext, invariant: TwinInvariant): Promise<TwinInvariant>;
  simulateTransition(ctx: RuntimeContext, input: SimulateTwinTransitionInput): Promise<TwinSimulationResult>;
  /**
   * Removes a retired entity from the mirror (and its `search-index@1` document), so it no longer counts in
   * simulations. `false` when there is no such entity the actor may see (`getEntity`'s scope rule).
   */
  deleteEntity?(ctx: RuntimeContext, entityId: string): Promise<boolean>;
  /** The entities the actor may see, optionally of one kind. */
  listEntities?(ctx: RuntimeContext, options?: ListTwinEntitiesOptions): Promise<readonly TwinEntityRecord[]>;
  /** Removes an invariant; `false` when there was none with that id. */
  deleteInvariant?(ctx: RuntimeContext, invariantId: string): Promise<boolean>;
  listInvariants?(ctx: RuntimeContext, options?: ListTwinPageOptions): Promise<readonly TwinInvariant[]>;
}

export interface DigitalTwinContractFixture {
  twin: DigitalTwinPort;
  ctx: RuntimeContext;
  otherTenantCtx: RuntimeContext;
  cleanup?: () => Promise<void> | void;
}

export function buildDigitalTwinContractCases(
  createFixture: () => Promise<DigitalTwinContractFixture> | DigitalTwinContractFixture
): readonly { name: string; run(): Promise<void> }[] {
  return [
    {
      name: 'simulates candidate transitions in memory without mutating live twin, computes blast radius, and enforces invariants',
      async run() {
        const f = await createFixture();
        try {
          await f.twin.upsertEntity(f.ctx, {
            id: 'db-primary',
            kind: 'database',
            attributes: { replicas: 3, region: 'eu-central-1' },
          });
          await f.twin.upsertEntity(f.ctx, {
            id: 'svc-payments',
            kind: 'service',
            attributes: { replicas: 2 },
            dependsOnIds: ['db-primary'],
          });
          await f.twin.upsertEntity(f.ctx, {
            id: 'svc-checkout',
            kind: 'service',
            attributes: { replicas: 2 },
            dependsOnIds: ['svc-payments'],
          });

          await f.twin.registerInvariant(f.ctx, {
            id: 'inv-db-no-delete',
            entityKind: 'database',
            description: 'Primary databases cannot be deleted without decommission migration.',
            forbidDelete: true,
            numericBounds: { replicas: { min: 2 } },
          });

          assert.equal(await f.twin.getEntity(f.otherTenantCtx, 'db-primary'), undefined);

          // Deleting db-primary violates forbidDelete AND impacts svc-payments + svc-checkout (blastRadius = 3)
          const badSim = await f.twin.simulateTransition(f.ctx, {
            operations: [{ op: 'delete', entityId: 'db-primary' }],
          });
          assert.equal(badSim.valid, false);
          assert.equal(badSim.blastRadius, 3);
          assert.ok(badSim.violations.some((v) => v.invariantId === 'inv-db-no-delete'));

          // Live state was NEVER mutated by simulation!
          const stillAlive = await f.twin.getEntity(f.ctx, 'db-primary');
          assert.equal(stillAlive?.attributes.replicas, 3);

          // Valid patch scaling replicas to 4 passes
          const okSim = await f.twin.simulateTransition(f.ctx, {
            operations: [{ op: 'patch', entityId: 'db-primary', attributes: { replicas: 4 } }],
            maxBlastRadius: 5,
          });
          assert.equal(okSim.valid, true);
          assert.equal(okSim.blastRadius, 3);
        } finally {
          await f.cleanup?.();
        }
      },
    },
  ];
}
