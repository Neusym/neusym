import assert from 'node:assert/strict';
import type { EventContract, PortContract, RuntimeContext } from '@neusym/sdk';
import contractJson from '../contract.json' with { type: 'json' };

export const MODEL_REGISTRY_PORT = 'model-registry@1' as const;
export const EVENT_MODEL_REGISTRY_CHANGED = 'model.registry_changed' as const;

export const MODEL_REGISTRY_CONTRACT: PortContract = {
  port: MODEL_REGISTRY_PORT,
  kind: 'kit',
  capabilities: contractJson.capabilities,
  description: contractJson.description,
};

export const MODEL_REGISTRY_EVENTS: readonly EventContract[] = contractJson.events as readonly EventContract[];

export type ModelCapabilityTag = 'tools' | 'vision' | 'structured_json' | 'reasoning';
export const MODEL_CAPABILITY_TAGS: readonly ModelCapabilityTag[] = [
  'tools',
  'vision',
  'structured_json',
  'reasoning',
];

export type ModelLifecycleStatus = 'healthy' | 'degraded' | 'deprecated';
export const MODEL_LIFECYCLE_STATUSES: readonly ModelLifecycleStatus[] = [
  'healthy',
  'degraded',
  'deprecated',
];

export interface ModelRegistryEntry {
  readonly modelId: string;
  readonly provider: string;
  readonly contextWindow: number;
  readonly inputUsdPerMillion: number;
  readonly outputUsdPerMillion: number;
  readonly capabilities: readonly ModelCapabilityTag[];
  readonly status: ModelLifecycleStatus;
  readonly baseModelId?: string;
  readonly weightsDigest?: string;
  readonly updatedAt: string;
  readonly updatedBy?: string;
}

export interface UpsertModelEntryInput {
  readonly modelId: string;
  readonly provider: string;
  readonly contextWindow: number;
  readonly inputUsdPerMillion: number;
  readonly outputUsdPerMillion: number;
  readonly capabilities?: readonly ModelCapabilityTag[];
  /**
   * Omitted: keep the model's current status (the stored entry, else its
   * seed entry), or `healthy` for a model the tenant has never seen.
   */
  readonly status?: ModelLifecycleStatus;
  readonly baseModelId?: string;
  readonly weightsDigest?: string;
}

export interface ListModelEntriesFilter {
  readonly provider?: string;
  readonly status?: ModelLifecycleStatus;
  readonly capability?: ModelCapabilityTag;
}

export interface ModelRegistryChangedPayload {
  readonly modelId: string;
  readonly provider: string;
  readonly status: ModelLifecycleStatus;
  readonly action: 'registered' | 'updated' | 'status_changed';
}

export interface ModelRegistryPort {
  upsertModel(ctx: RuntimeContext, input: UpsertModelEntryInput): Promise<ModelRegistryEntry>;
  setModelStatus(ctx: RuntimeContext, modelId: string, status: ModelLifecycleStatus): Promise<ModelRegistryEntry>;
  getModel(ctx: RuntimeContext, modelId: string): Promise<ModelRegistryEntry | undefined>;
  listModels(ctx: RuntimeContext, filter?: ListModelEntriesFilter): Promise<readonly ModelRegistryEntry[]>;
}

export interface ModelRegistryContractFixture {
  readonly registry: ModelRegistryPort;
  readonly ctx: RuntimeContext;
  readonly otherTenantCtx: RuntimeContext;
  readonly cleanup?: () => Promise<void> | void;
}

export type ModelRegistryContractFixtureBuilder = () =>
  | Promise<ModelRegistryContractFixture>
  | ModelRegistryContractFixture;

export interface ModelRegistryContractCase {
  readonly name: string;
  run(): Promise<void>;
}

export function buildModelRegistryContractCases(
  createFixture: ModelRegistryContractFixtureBuilder
): readonly ModelRegistryContractCase[] {
  const withFixture = async (body: (f: ModelRegistryContractFixture) => Promise<void>): Promise<void> => {
    const fixture = await createFixture();
    try {
      await body(fixture);
    } finally {
      await fixture.cleanup?.();
    }
  };

  return [
    {
      name: 'registers models, updates lifecycle status, filters by capability and status, and isolates tenants',
      run: () =>
        withFixture(async ({ registry, ctx, otherTenantCtx }) => {
          const entry = await registry.upsertModel(ctx, {
            modelId: 'acme/fast-v1',
            provider: 'acme',
            contextWindow: 128_000,
            inputUsdPerMillion: 0.25,
            outputUsdPerMillion: 1.0,
            capabilities: ['tools', 'structured_json'],
          });
          assert.equal(entry.status, 'healthy');
          assert.deepEqual(entry.capabilities, ['structured_json', 'tools']);

          await registry.upsertModel(ctx, {
            modelId: 'acme/reason-v2',
            provider: 'acme',
            contextWindow: 200_000,
            inputUsdPerMillion: 3.0,
            outputUsdPerMillion: 12.0,
            capabilities: ['tools', 'structured_json', 'reasoning'],
          });

          assert.equal(await registry.getModel(otherTenantCtx, 'acme/fast-v1'), undefined);
          assert.deepEqual(await registry.listModels(otherTenantCtx), []);

          const deprecated = await registry.setModelStatus(ctx, 'acme/fast-v1', 'deprecated');
          assert.equal(deprecated.status, 'deprecated');

          const healthyOnly = await registry.listModels(ctx, { status: 'healthy' });
          assert.deepEqual(healthyOnly.map((m) => m.modelId), ['acme/reason-v2']);

          const reasoningModels = await registry.listModels(ctx, { capability: 'reasoning' });
          assert.deepEqual(reasoningModels.map((m) => m.modelId), ['acme/reason-v2']);
        }),
    },
    {
      name: 'an upsert that omits status keeps the stored lifecycle status',
      run: () =>
        withFixture(async ({ registry, ctx }) => {
          const base = {
            modelId: 'acme/retired-v1',
            provider: 'acme',
            contextWindow: 64_000,
            inputUsdPerMillion: 1.0,
            outputUsdPerMillion: 4.0,
          };
          await registry.upsertModel(ctx, base);
          await registry.setModelStatus(ctx, base.modelId, 'deprecated');

          const repriced = await registry.upsertModel(ctx, { ...base, inputUsdPerMillion: 0.5 });
          assert.equal(repriced.status, 'deprecated');
          assert.equal(repriced.inputUsdPerMillion, 0.5);
          assert.equal((await registry.getModel(ctx, base.modelId))?.status, 'deprecated');

          const revived = await registry.upsertModel(ctx, { ...base, status: 'healthy' });
          assert.equal(revived.status, 'healthy');
        }),
    },
  ];
}
