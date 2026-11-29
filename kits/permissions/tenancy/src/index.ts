import { DLP_CONTRACT, DLP_PORT } from '@nsym/contract-dlp';
import { EXECUTOR_POINTS } from '@nsym/contract-executor';
import { INTAKE_POINTS } from '@nsym/contract-intake';
import { SCOPES_CONTRACT, SCOPES_EVENTS, SCOPES_PORT } from '@nsym/contract-scopes';
import { TASKS_POINTS } from '@nsym/contract-tasks';
import { TOOLS_POINTS } from '@nsym/contract-tools';
import type { KitDefinition } from '@nsym/sdk';
import { TENANCY_KIT } from './constants.js';
import { createDlpPort } from './dlp-port.js';
import { createTenancyExtensions } from './extensions.js';
import { createScopesPort } from './scopes-port.js';
import type { TenancyRuntime } from './types.js';

export { PLATFORM_TENANT_ID, TENANCY_KIT } from './constants.js';

export const tenancyKit: KitDefinition = {
  manifest: TENANCY_KIT,
  contracts: {
    ports: [SCOPES_CONTRACT, DLP_CONTRACT],
    points: [...INTAKE_POINTS, ...EXECUTOR_POINTS, ...TOOLS_POINTS, ...TASKS_POINTS],
    events: SCOPES_EVENTS,
  },
  create(handles) {
    // The marker registry spans tenants, so it lives under the reserved platform tenant and is
    // reached only through the cross-tenant view the workspace grants (`grants.systemStore`).
    const registry = handles.systemStore;
    if (!registry) {
      throw new Error(
        `Kit "${TENANCY_KIT.id}" keeps its cross-tenant DLP registry in systemStore; the workspace must grant it (grants.systemStore).`
      );
    }

    const rt: TenancyRuntime = {
      handles,
      registry,
      markerCache: undefined,
    };
    const dlpPort = createDlpPort(rt);

    const scopesPort = createScopesPort(rt);

    return {
      ports: { [SCOPES_PORT]: scopesPort, [DLP_PORT]: dlpPort },
      ...createTenancyExtensions(rt),
    };
  },
};

export function createTenancyKit(): KitDefinition {
  return tenancyKit;
}

export default tenancyKit;
