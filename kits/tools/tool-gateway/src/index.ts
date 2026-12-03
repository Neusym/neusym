import { APPROVALS_CONTRACT } from '@neusym/contract-approvals';
import { OPERATIONS_CONTRACT } from '@neusym/contract-operations';
import { SECRETS_CONTRACT } from '@neusym/contract-secrets';
import { TASKS_CONTRACT } from '@neusym/contract-tasks';
import { TOOLS_CONTRACT, TOOLS_EVENTS, TOOLS_POINTS, TOOLS_PORT } from '@neusym/contract-tools';
import type { KitDefinition } from '@neusym/sdk';
import { TOOL_GATEWAY_KIT } from './constants.js';
import { createToolsPort } from './port.js';
import type { RegisteredTool, ToolGatewayRuntime } from './types.js';

export { TOOL_GATEWAY_KIT } from './constants.js';

export const toolGatewayKit: KitDefinition = {
  manifest: TOOL_GATEWAY_KIT,
  contracts: {
    ports: [TOOLS_CONTRACT, APPROVALS_CONTRACT, OPERATIONS_CONTRACT, SECRETS_CONTRACT, TASKS_CONTRACT],
    points: TOOLS_POINTS,
    events: TOOLS_EVENTS,
  },
  create(handles, config) {
    const enforceFreshness = config.enforceDataContractFreshness as boolean;
    const maxClockSkewMs = config.maxClockSkewMs as number;
    const declassificationAllowlist = new Set<string>(
      (config.declassificationAllowlist as readonly string[] | undefined) ?? []
    );
    const maxDeclassifiedStringLength = (config.maxDeclassifiedStringLength as number | undefined) ?? 256;
    const maxDeclassifiedBytes = (config.maxDeclassifiedBytes as number | undefined) ?? 8192;
    const requireAllowlistForTrustedRead = config.requireAllowlistForTrustedRead === true;
    const trustedReadAllowlist = [...((config.trustedReadAllowlist as readonly string[] | undefined) ?? [])];
    const registry = new Map<string, RegisteredTool>();

    const rt: ToolGatewayRuntime = {
      handles,
      enforceFreshness,
      maxClockSkewMs,
      declassificationAllowlist,
      maxDeclassifiedStringLength,
      maxDeclassifiedBytes,
      requireAllowlistForTrustedRead,
      trustedReadAllowlist,
      registry,
    };
    const toolsPort = createToolsPort(rt);

    return {
      ports: { [TOOLS_PORT]: toolsPort },
    };
  },
};

export function createToolGatewayKit(): KitDefinition {
  return toolGatewayKit;
}

export default toolGatewayKit;
