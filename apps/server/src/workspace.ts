import { dirname, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { PLATFORM_LEVEL_POLICY, PLATFORM_LEVEL_RULES } from '@nsym/contract-levels';
import { TOOLS_PORT, type ToolDefinition, type ToolsPort } from '@nsym/contract-tools';
import { bootKernel, type Kernel } from '@nsym/kernel';
import {
  loadConnectorDefinition,
  loadEnginesFromProfile,
  loadKitDefinition,
  loadPackManifest,
  loadProfileBySpec,
  loadWorkspaceConfig,
} from '@nsym/loader';
import {
  compareWorkspaceLevel,
  validateConfig,
  validateConfigSchemaDefaults,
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
}

export interface ServerWorkspace {
  readonly kernel: Kernel;
  readonly level: WorkspaceLevel;
  readonly clock: Clock;
  readonly ids: IdGenerator;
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
  const kits = await Promise.all(ws.kits.map((spec) => loadKitDefinition(spec, wsDir, fallbackDirs)));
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
    ...(ws.bindingOverrides ? { bindingOverrides: ws.bindingOverrides } : {}),
    ...(ws.observe ? { observe: ws.observe } : {}),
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
    for (const packRel of ws.packs ?? []) {
      const packPath = resolve(wsDir, packRel);
      const pack = loadPackManifest(packPath);
      if (pack.minLevel && compareWorkspaceLevel(ws.level, pack.minLevel) < 0) {
        throw new Error(`Pack "${pack.id}" requires minLevel "${pack.minLevel}", workspace is "${ws.level}".`);
      }
      for (const needed of pack.needsPorts ?? []) {
        if (!kernel.plan.portProviders.has(needed)) {
          throw new Error(`Pack "${pack.id}" requires port "${needed}", which is not loaded.`);
        }
      }
      const packDir = dirname(packPath);
      for (const spec of Object.values(pack.connectors ?? {})) {
        const connector = await loadConnectorDefinition<ToolDefinition>(spec, packDir, [wsDir, ...fallbackDirs]);
        const defaultErrors = validateConfigSchemaDefaults(
          connector.manifest.configSchema,
          `${connector.manifest.id}.configSchema`
        );
        if (defaultErrors.length > 0) {
          throw new Error(`Invalid connector configSchema for "${connector.manifest.id}": ${defaultErrors.join('; ')}`);
        }
        const cfg = validateConfig(connector.manifest.configSchema, {}, `${connector.manifest.id}.config`);
        if (!cfg.ok) {
          throw new Error(`Invalid connector config for "${connector.manifest.id}": ${cfg.errors.join('; ')}`);
        }
        if (tools) {
          for (const tool of await connector.create(cfg.value)) {
            tools.registerTool(tool);
          }
        }
      }
    }
  } catch (err) {
    await kernel.stop();
    throw err;
  }

  return {
    kernel,
    level: ws.level,
    clock,
    ids,
    close: () => kernel.stop(),
  };
}
