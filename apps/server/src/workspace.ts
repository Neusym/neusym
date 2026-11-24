import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { PLATFORM_LEVEL_POLICY, PLATFORM_LEVEL_RULES } from '@nsym/contract-levels';
import { SUPPLY_CHAIN_PORT, type SupplyChainPort } from '@nsym/contract-supply-chain';
import { TOOLS_PORT, type ToolDefinition, type ToolsPort } from '@nsym/contract-tools';
import { bootKernel, type Kernel } from '@nsym/kernel';
import {
  loadEnginesFromProfile,
  loadKitDefinition,
  loadProfileBySpec,
  loadWorkspaceConfig,
  loadWorkspacePackConnectors,
  type VerifyPackageFn,
} from '@nsym/loader';
import {
  type Clock,
  type IdGenerator,
  type WorkspaceLevel,
} from '@nsym/sdk';

export const serverSystemClock: Clock = {
  nowMs: () => Date.now(),
  nowIso: () => new Date().toISOString(),
};

export function createServerIds(): IdGenerator {
  let counter = 0;
  const nonce = randomUUID().replace(/-/g, '').slice(0, 8);
  return {
    next(prefix = 'id') {
      counter++;
      return `${prefix}_${Date.now().toString(36)}${nonce}${counter.toString(36).padStart(3, '0')}`;
    },
  };
}

export interface OpenServerWorkspaceOptions {
  fallbackRoot?: string;
  runtimeOverrides?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  env?: Readonly<Record<string, string | undefined>>;
  clock?: Clock;
  ids?: IdGenerator;
  /** Optional pre-import supply-chain verifier for kits, engines, and connectors. */
  verifyPackage?: VerifyPackageFn;
  /** Tenant context used when automatically verifying pack connectors via loaded `supply-chain@1` (default `'default'`). */
  supplyChainTenantId?: string;
}

export interface ServerWorkspace {
  readonly kernel: Kernel;
  readonly level: WorkspaceLevel;
  readonly clock: Clock;
  readonly ids: IdGenerator;
  readonly identityDriver?: string;
  close(): Promise<void>;
}

/**
 * Boots a workspace directory for `@nsym/server` purely by package names via `@nsym/loader`,
 * with automatic event delivery enabled so approval decisions and webhooks settle promptly.
 */
export async function openServerWorkspace(
  workspaceDir: string,
  options: OpenServerWorkspaceOptions = {}
): Promise<ServerWorkspace> {
  const wsDir = resolve(workspaceDir);
  const fallbackDirs = options.fallbackRoot ? [resolve(options.fallbackRoot)] : [];
  const ws = loadWorkspaceConfig(wsDir);
  const profile = loadProfileBySpec(ws.profile, wsDir, fallbackDirs);
  const kits = await Promise.all(
    ws.kits.map((spec) =>
      loadKitDefinition(spec, wsDir, fallbackDirs, {
        ...(options.verifyPackage ? { verifyPackage: options.verifyPackage } : {}),
      })
    )
  );
  const clock = options.clock ?? serverSystemClock;
  const ids = options.ids ?? createServerIds();
  const env = options.env ?? process.env;

  const loaded = await loadEnginesFromProfile({
    profile,
    level: ws.level,
    levelPolicy: PLATFORM_LEVEL_POLICY,
    kits: kits.map((k) => k.manifest),
    fromDir: wsDir,
    fallbackDirs,
    extraPorts: ['identity'],
    ...(ws.bindingOverrides ? { bindingOverrides: ws.bindingOverrides } : {}),
    ...(ws.observe ? { observe: ws.observe } : {}),
    ...(options.verifyPackage ? { verifyPackage: options.verifyPackage } : {}),
    clock,
    ids,
    bootstrapSecrets: env,
    runtimeOverrides: {
      ...options.runtimeOverrides,
      vault: { env, ...options.runtimeOverrides?.vault },
    },
  });

  let kernel: Kernel;
  try {
    kernel = await bootKernel({
      level: ws.level,
      profile,
      kits,
      engines: loaded.engines,
      engineOrder: loaded.orderedPorts,
      clock,
      ids,
      levelRules: PLATFORM_LEVEL_RULES,
      ...(ws.grants ? { grants: ws.grants } : {}),
      ...(ws.kitConfigs ? { kitConfigs: ws.kitConfigs } : {}),
      ...(ws.observe ? { observe: ws.observe } : {}),
      eventDelivery: 'auto',
    });
  } catch (err) {
    await loaded.stop().catch(() => undefined);
    throw err;
  }

  try {
    const tools = kernel.getPort<ToolsPort>(TOOLS_PORT);
    const supplyChain = kernel.getPort<SupplyChainPort>(SUPPLY_CHAIN_PORT);
    const connectorVerifier: VerifyPackageFn | undefined =
      options.verifyPackage ??
      (supplyChain
        ? async (pkg) => {
            const verifyCtx = kernel.createContext({
              tenantId: options.supplyChainTenantId ?? env.NSYM_TENANT_ID ?? 'default',
              actorId: 'loader',
            });
            const decision = await supplyChain.checkInstall(verifyCtx, {
              packageName: pkg.packageName,
              version: pkg.version,
              digest: pkg.digest,
            });
            return { allowed: decision.allowed, code: decision.code, reason: decision.reason };
          }
        : undefined);
    const packTools = await loadWorkspacePackConnectors<ToolDefinition>({
      workspaceDir: wsDir,
      level: kernel.plan.level,
      portProviders: kernel.plan.portProviders,
      packs: ws.packs,
      connectorConfigs: ws.connectorConfigs,
      fallbackDirs,
      ...(connectorVerifier ? { verifyPackage: connectorVerifier } : {}),
    });
    if (tools) {
      for (const tool of packTools) {
        tools.registerTool(tool);
      }
    }
  } catch (err) {
    await kernel.stop();
    throw err;
  }

  const identityDriver = ws.bindingOverrides?.identity?.driver ?? profile.bindings.identity?.driver;

  return {
    kernel,
    level: ws.level,
    clock,
    ids,
    ...(identityDriver !== undefined ? { identityDriver } : {}),
    close: () => kernel.stop(),
  };
}
