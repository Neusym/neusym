import type { ToolDefinition } from '@neusym/contract-tools';
import {
  validateConfig,
  type ConnectorDefinition,
  type ConnectorManifest,
} from '@neusym/sdk';
import manifestJson from '../manifest.json' with { type: 'json' };

export const CONNECTOR_DEMO_MANIFEST: ConnectorManifest = manifestJson as ConnectorManifest;

export interface DemoConnectorOptions {
  simulateStaleData?: boolean;
  items?: Readonly<Record<string, { status: string; summary: string }>>;
}

const DEFAULT_ITEMS: Readonly<Record<string, { status: string; summary: string }>> = {
  'item-1': { status: 'healthy', summary: 'All baseline indicators nominal.' },
};

function buildDemoTools(
  simulateStaleData: boolean,
  items: Readonly<Record<string, { status: string; summary: string }>>
): readonly ToolDefinition[] {
  return [
    {
      name: 'demo_inspect',
      description: 'Reads a neutral item snapshot with freshness contract.',
      effect: 'read',
      inputSchema: {
        type: 'object',
        required: ['itemId'],
        properties: {
          itemId: { type: 'string', minLength: 1 },
        },
        additionalProperties: false,
      },
      dataContract: {
        maxAgeMs: 60_000,
        requiredFields: ['itemId', 'status'],
        evidenceFields: ['itemId', 'status'],
      },
      execute(args, { ctx }) {
        const itemId = String(args.itemId);
        const found = items[itemId];
        return {
          data: found
            ? { itemId, status: found.status, summary: found.summary }
            : { itemId, status: 'not_found' },
          fetchedAtMs: simulateStaleData ? ctx.nowMs() - 120_000 : ctx.nowMs(),
          untrusted: false,
        };
      },
    },
  ];
}

/**
 * Neutral external connector built strictly against `@neusym/sdk` + `@neusym/contract-tools`
 * (zero changes to `core/` or to any kit).
 */
export const demoConnector: ConnectorDefinition<ToolDefinition> = {
  manifest: CONNECTOR_DEMO_MANIFEST,
  create(config, runtime) {
    const validated = validateConfig(CONNECTOR_DEMO_MANIFEST.configSchema, config, CONNECTOR_DEMO_MANIFEST.id);
    if (!validated.ok) {
      throw new Error(`Invalid connector config: ${validated.errors.join('; ')}`);
    }
    const items =
      (runtime?.items as Readonly<Record<string, { status: string; summary: string }>> | undefined) ??
      DEFAULT_ITEMS;
    return buildDemoTools(validated.value.simulateStaleData as boolean, items);
  },
};

export function createDemoTools(options: DemoConnectorOptions = {}): readonly ToolDefinition[] {
  const { items, ...config } = options;
  return demoConnector.create(config, items ? { items } : undefined) as readonly ToolDefinition[];
}

export default demoConnector;
