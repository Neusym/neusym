#!/usr/bin/env node
import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isEnvironmentFile, runEnvCommand, seedsStatusForEnvironment } from './env/command.js';
import { executeCommand, SEEDLESS_COMMANDS, SESSION_COMMANDS, SUBCOMMAND_COMMANDS } from './commands.js';
import { extractRecordedModelTurns, loadTrajectoryFile } from './commands/replay.js';
import {
  canonicalKitRegistryPayload,
  runKitCliSubcommand,
  scaffoldKitPackage,
  verifyKitDirectory,
  verifyKitRegistrySignature,
  type RegistryKitEntry,
  type SignedKitRegistryIndex,
} from './kit-scaffold.js';
import { assertSeedPortsAvailable } from '@neusym/operator';
import { defaultFallbackRoot } from './package-root.js';
import { openWorkspace, type OpenWorkspaceOptions } from './session.js';
import { PLATFORM_LEVEL_POLICY, PLATFORM_LEVEL_RULES } from '@neusym/contract-levels';
import { planWorkspace } from '@neusym/kernel';
import {
  collectWorkspaceDomainLockFiles,
  composePackageVerifiers,
  computeWorkspaceDigestLock,
  createDigestLockVerifier,
  loadDriverManifestByPackage,
  loadKitManifestByPackage,
  loadProfileBySpec,
  loadWorkspaceConfig,
  loadWorkspaceContracts,
  loadWorkspacePackManifests,
  mergeProfileBinding,
  parsePackageSpec,
  parseTrustedPublicKeys,
  planWorkspacePacks,
  readConfigFile,
  readPackageDigestLock,
  resolvePackageEntry,
  resolveWorkspaceDomain,
  selectNeededDriverPorts,
  signPackageDigestLock,
  verifyPackageDigestLockSignature,
  verifyWorkspaceDomainLock,
  verifyWorkspacePackPackages,
  verifyWorkspacePlannedPackages,
  workspacePackPorts,
  type VerifyPackageFn,
} from '@neusym/loader';
import {
  CAPTURE_LEVELS,
  SPAN_DETAILS,
  isCaptureLevel,
  isSpanDetail,
  validateConfig,
  validateConfigSchemaDefaults,
  type CaptureLevel,
  type CompositionPlan,
} from '@neusym/sdk';

export interface WorkspacePlanSummary {
  profile: string;
  level: string;
  kits: readonly string[];
  drivers: Record<string, string>;
  authorities: Record<string, string>;
  plan: CompositionPlan;
}

export interface PlanWorkspaceDirOptions {
  readonly verifyPackage?: VerifyPackageFn;
  readonly packageLockPath?: string;
  readonly trustedPublicKeys?: Readonly<Record<string, string>>;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

/**
 * Plans a workspace directory strictly through `@neusym/kernel` + package-name manifest resolution
 * (zero folder scanning of `kits/<section>/`, zero imports of kit or driver code, and zero kit-id
 * checks: authority-level safety is enforced by the platform level policy's socket rules Z5-Z8).
 * Contracts come from the contract packages the kits and drivers depend on, port contract rules
 * included, so a new contract or rule needs no change here.
 */
export async function planWorkspaceDir(
  workspaceDir: string,
  fallbackRoot?: string,
  options: PlanWorkspaceDirOptions = {}
): Promise<WorkspacePlanSummary> {
  const wsDir = resolve(workspaceDir);
  const fallbackDirs = fallbackRoot ? [resolve(fallbackRoot)] : [];
  const env = options.env ?? process.env;
  const lockPath = (options.packageLockPath ?? env.NEUSYM_PACKAGE_LOCK)?.trim() || undefined;
  const parsedLock = lockPath ? readPackageDigestLock(resolve(lockPath)) : undefined;
  const trustedKeys = options.trustedPublicKeys ?? parseTrustedPublicKeys(env.NEUSYM_TRUSTED_PUBKEYS);
  verifyPackageDigestLockSignature(parsedLock, trustedKeys);
  const lockVerifier = parsedLock ? createDigestLockVerifier(parsedLock) : undefined;
  const packageVerifier = composePackageVerifiers(options.verifyPackage, lockVerifier);

  const ws = loadWorkspaceConfig(wsDir);
  // Validate workspace `observe` settings at plan time (same rules as Kernel boot).
  if (ws.observe) {
    if (ws.observe.capture !== undefined && !isCaptureLevel(ws.observe.capture)) {
      throw new Error(`observe.capture must be one of ${CAPTURE_LEVELS.join(', ')}, got ${JSON.stringify(ws.observe.capture)}.`);
    }
    if (ws.observe.spans !== undefined && !isSpanDetail(ws.observe.spans)) {
      throw new Error(`observe.spans must be one of ${SPAN_DETAILS.join(', ')}, got ${JSON.stringify(ws.observe.spans)}.`);
    }
    if (ws.observe.sessions !== undefined && typeof ws.observe.sessions !== 'boolean') {
      throw new Error(`observe.sessions must be true or false, got ${JSON.stringify(ws.observe.sessions)}.`);
    }
    for (const [tenantId, level] of Object.entries(ws.observe.tenantCapture ?? {})) {
      if (!isCaptureLevel(level)) {
        throw new Error(`observe.tenantCapture["${tenantId}"] must be one of ${CAPTURE_LEVELS.join(', ')}, got ${JSON.stringify(level)}.`);
      }
    }
  }
  const profile = loadProfileBySpec(ws.profile, wsDir, fallbackDirs);
  const isUninstalledPkgErr = (err: unknown): boolean =>
    err instanceof Error && err.message.startsWith('Could not resolve package ');
  const missingEntries: { readonly kind: 'kit' | 'driver'; readonly pkg: string; readonly port?: string }[] = [];

  // Manifests are checked against the requested `@version`, and every kit must have code to run:
  // a manifest-only scaffold would plan cleanly and then fail at boot.
  const kits = [];
  for (const spec of ws.kits) {
    try {
      const manifest = loadKitManifestByPackage(spec, wsDir, fallbackDirs);
      resolvePackageEntry(spec, wsDir, fallbackDirs, 'Kit');
      kits.push(manifest);
    } catch (err) {
      if (isUninstalledPkgErr(err)) {
        missingEntries.push({ kind: 'kit', pkg: parsePackageSpec(spec).name });
        continue;
      }
      throw err;
    }
  }

  // The packs come before the drivers: the ports they and their connectors ask for load drivers too,
  // as they do when the workspace boots.
  const packManifests = loadWorkspacePackManifests(wsDir, ws.packs, fallbackDirs);
  await verifyWorkspacePackPackages(packManifests, packageVerifier);

  const drivers = selectNeededDriverPorts({
    profile,
    level: ws.level,
    levelPolicy: PLATFORM_LEVEL_POLICY,
    kits,
    bindingOverrides: ws.bindingOverrides,
    ...(ws.observe ? { observe: ws.observe } : {}),
    packPorts: workspacePackPorts(wsDir, packManifests, fallbackDirs),
    getDriverManifest: (port, driverSpec) => {
      try {
        return loadDriverManifestByPackage(driverSpec, wsDir, fallbackDirs);
      } catch (err) {
        if (isUninstalledPkgErr(err)) {
          missingEntries.push({ kind: 'driver', port, pkg: parsePackageSpec(driverSpec).name });
          return undefined;
        }
        throw err;
      }
    },
  });

  if (missingEntries.length > 0) {
    const missingPackages = [...new Set(missingEntries.map((m) => m.pkg))].sort();
    const lines = [
      `Missing ${missingPackages.length} workspace package(s) for level "${ws.level}" / profile "${ws.profile}":`,
      ...missingEntries.map((m) =>
        m.kind === 'driver' ? `  - driver (${m.port}): ${m.pkg}` : `  - kit: ${m.pkg}`
      ),
      'Install them with:',
      `  npm install ${missingPackages.join(' ')}`,
    ];
    throw Object.assign(new Error(lines.join('\n')), {
      code: 'MISSING_WORKSPACE_PACKAGES',
      missingPackages,
    });
  }

  // Rule 11: Validate selected driver configs against each driver's configSchema
  const driverSpecs: string[] = [];
  for (const [portName, driverManifest] of drivers) {
    const merged = mergeProfileBinding(profile.bindings[portName], ws.bindingOverrides?.[portName]);
    if (merged.driver) {
      resolvePackageEntry(merged.driver, wsDir, fallbackDirs, 'Driver');
      driverSpecs.push(merged.driver);
    }
    const defaultErrors = validateConfigSchemaDefaults(
      driverManifest.configSchema,
      `${driverManifest.id}.configSchema`
    );
    if (defaultErrors.length > 0) {
      throw new Error(`Invalid driver configSchema for "${driverManifest.id}": ${defaultErrors.join('; ')}`);
    }
    const cfgRes = validateConfig(
      driverManifest.configSchema,
      merged.config,
      `profile.bindings.${portName}.config`
    );
    if (!cfgRes.ok) {
      throw new Error(
        `Invalid config for driver "${driverManifest.id}" (${portName}): ${cfgRes.errors.join('; ')}`
      );
    }
  }

  await verifyWorkspacePlannedPackages({
    kitSpecs: ws.kits,
    driverSpecs,
    packs: packManifests,
    fromDir: wsDir,
    fallbackDirs,
    ...(packageVerifier ? { verifyPackage: packageVerifier } : {}),
  });

  const contracts = await loadWorkspaceContracts({
    kitSpecs: ws.kits,
    driverSpecs,
    fromDir: wsDir,
    fallbackDirs,
    ...(packageVerifier ? { verifyPackage: packageVerifier } : {}),
  });

  // Each domain section goes to the kits whose manifests say they take it.
  const resolvedDomain = resolveWorkspaceDomain({
    workspaceDir: wsDir,
    workspace: ws,
    packs: packManifests,
    kits,
  });
  if (parsedLock) {
    verifyWorkspaceDomainLock(
      parsedLock,
      wsDir,
      collectWorkspaceDomainLockFiles(wsDir, ws, packManifests, resolvedDomain.files)
    );
  }

  const plan = planWorkspace({
    level: ws.level,
    profile,
    kits,
    drivers,
    portContracts: contracts.portContracts,
    points: contracts.points,
    events: contracts.events,
    grants: ws.grants,
    kitConfigs: resolvedDomain.kitConfigs,
    levelRules: PLATFORM_LEVEL_RULES,
  });

  // Verify product packs and connector configs against ports and level (Rule 4: packs never name kit ids)
  planWorkspacePacks({
    workspaceDir: wsDir,
    level: plan.level,
    portProviders: plan.portProviders,
    packs: ws.packs,
    connectorConfigs: ws.connectorConfigs,
    fallbackDirs,
  });

  assertSeedPortsAvailable(plan.portProviders, resolvedDomain.seeds);

  return {
    profile: plan.profile.id,
    level: plan.level,
    kits: plan.kits.map((k) => k.id),
    drivers: Object.fromEntries([...plan.drivers.entries()].map(([p, e]) => [p, e.manifest.id])),
    authorities: Object.fromEntries(plan.authorities.entries()),
    plan,
  };
}

export const USAGE = [
  'Usage:',
  '  neusym plan <dir>',
  '  neusym lock <dir> [--write] [--sign-key <pemPath|env:VAR>] [--key-id <id>]',
  '  neusym migrate <dir> [--dry-run | --apply] [--json]',
  '  neusym db migrate <dir>',
  '  neusym kit init <section>/<kit-id> [--dir <rootDir>] [--description <text>]',
  '  neusym kit verify <kitDir>',
  '  neusym kit search <query> --registry <registry-index.json>',
  '  neusym kit add <pkg[@version]> [workspaceDir] [--registry <file>] [--isolate]',
  '  neusym run <dir> <prompt...> [--session <id>] [--resume <taskId>] [--agent-def <id>] [--role <r>] [--goal <id>] [--procedure-input <json|@path>] [--full] [--json]',
  '  neusym cancel <dir> <taskId> [--reason text] [--as actorId] [--json]',
  '  neusym tasks <dir> [--status s] [--goal id] [--role r] [--limit n] [--include-trials] [--json]',
  '  neusym runs <dir> [--run <runId>] [--status s] [--category c] [--feedback up|down] [--limit n] [--shadow] [--json]',
  '  neusym report <dir> [--by category|haltCode|tool|refusal|manifest|model|defect|capability_gap] [--release <id>] [--shadow] [--json]',
  '  neusym feedback <dir> (<runId> | --task <taskId>) <up|down> [--comment text] [--correction text] [--label l]... [--source person|scorer]',
  '  neusym session <dir> <sessionId> [--limit n] [--full] [--json]',
  '  neusym sessions <dir> [--limit n] [--json]',
  '  neusym trace <dir> (<runId> | --run <runId> | --session <sessionId>) [--limit n] [--spans] [--trajectory | --no-trajectory] [--full] [--json]',
  '  neusym eval configure <dir> <suite> [--kind replay|trial] [--held-out] [--lock] [--description text] [--json]',
  '  neusym eval capture <dir> --suite <name> (--run <runId> | --task <taskId>) [--expect-includes text]... [--expect-excludes text]... [--expect-status s] [--max-steps n]',
  '  neusym eval trial-add <dir> --suite <name> (--file <case.json|yaml> | --name <name> --prompt <text> (--expect-status s | --expect-includes t | --expect-excludes t)...) [--json]',
  '  neusym eval trial-start <dir> <suite> --max-cost <usd> [--repeats k] [--agent-def id] [--target-kind k --target-id id] [--pair-with id | --pair-with-target-kind k --pair-with-target-id id] [--json]',
  '  neusym eval trial-status <dir> <evalRunId> [--json]',
  '  neusym eval trial-cancel <dir> <evalRunId> [--json]',
  '  neusym eval run <dir> <suite> [--repeats k] [--session <id>] [--json]',
  '  neusym eval list <dir> [suite] [--json]',
  '  neusym eval prune <dir> [--days n] [--json]',
  '  neusym events <dir> [--run <runId>] [--task <taskId>] [--trace <traceId>] [--session <id>] [--cause <eventId>] [--type t]... [--after seq] [--limit n] [--json]',
  '  neusym events <dir> --failures [--json]',
  '  neusym events <dir> --redeliver [--consumer <id>] [--seq n]... [--json]',
  '  neusym work <dir> [--watch] [--interval ms] [--json]',
  '  neusym waiting <dir> [--json]',
  '  neusym notices list <dir> [--status pending|acknowledged] [--kind k] [--json]',
  '  neusym notices ack <dir> <noticeId> [--json]',
  '  neusym env plan|lock|up|down|status <environment-file> [--write] [--json]',
  '  neusym admission list <dir> [--status s] [--group g] [--json]',
  '  neusym admission release|cancel <dir> <admissionId> --as <actorId> [--reason text] [--json]',
  '  neusym status <dir> [--role r]... [--json]',
  '  neusym approve <dir> <approvalId> --as <actorId> [--reason text] [--target-state hash] [--json]',
  '  neusym reject <dir> <approvalId> --as <actorId> [--reason text] [--json]',
  '  neusym reconcile <dir> (<opKey> <confirmed|rejected> | --sweep [--limit n]) --as <actorId> [--note text] [--error-code c] [--json]',
  '  neusym audit anchor <dir> [--json]',
  '  neusym audit witness <dir> [--out <file>] [--json]',
  '  neusym audit verify <dir> [--anchor <seq>:<hash>]... [--witness <file>]... [--json]',
  '  neusym audit decisions <dir> [--rule <id>] [--json]',
  '  neusym proposals list <dir> [--agent-def name] [--target-kind k] [--target-name name] [--state s] [--json]',
  '  neusym proposals get <dir> <proposalId> [--json]',
  '  neusym proposals draft <dir> <agentDefName> [--target-kind agent_def|skill|rule_table|model_route|constraint_set] [--target-name name] [--auto-route] [--trial-max-cost usd] [--max-runs n] [--as actorId] [--json]',
  '  neusym proposals reject <dir> <proposalId> --as <actorId> --reason <text> [--json]',
  '  neusym releases list <dir> [--name name] [--state s] [--json]',
  '  neusym releases get <dir> <releaseId> [--json]',
  '  neusym releases evaluate <dir> <releaseId> --suite <suite> [--repeats n] [--max-judge-cost usd] [--json]',
  '  neusym releases promote <dir> <releaseId> --as <actorId> [--eval-run id] [--allow-cost-increase] [--bootstrap] [--json]',
  '  neusym releases rollback <dir> --as <actorId> [--name name] [--to releaseId] [--reason text] [--json]',
  '  neusym releases revoke <dir> <releaseId> --as <actorId> --reason <text> [--json]',
  '  neusym defects define|tag|list <dir> ... [--json]',
  '  neusym grants list|issue|revoke|seal|unseal <dir> ... [--json]',
  '  neusym budget status|set <dir> --scope <scopeId> ... [--json]',
  '  neusym blackboard leases <dir> [--scope s] [--task id] [--limit n] [--json]',
  '  neusym blackboard contracts <dir> [--scope s] [--key k] [--frozen-only] [--include-invalidated] [--limit n] [--json]',
  '  neusym blackboard notes <dir> [--scope s] [--kind symbol_map|constraint|interface_spec|discovery] [--limit n] [--json]',
  '  neusym sagas list <dir> [--status s] [--task id] [--json]',
  '  neusym sagas get <dir> <sagaId> [--json]',
  '  neusym sagas compensate <dir> <sagaId> [--reason text] [--as actorId] [--json]',
  '  neusym a2a card <dir> [--json]',
  '  neusym a2a exchanges <dir> [--direction inbound|outbound] [--json]',
  '  neusym goals create|list|get <dir> ... [--json]',
  '  neusym plans create|list|get|status <dir> ... [--json]',
  '  neusym memory claims <dir> [--query q] [--kind k]... [--status s]... [--source id] [--limit n] [--as actorId] [--json]',
  '  neusym memory verify <dir> <claimId> --as <actorId> [--json]',
  '  neusym memory invalidate <dir> <claimId> --as <actorId> [--reason text] [--json]',
  '  neusym memory export <dir> [--as actorId] [--json]',
  '  neusym kill-switch status|on|off <dir> [--as actorId] [--reason text] [--json]',
  '  neusym retention prune <dir> (--days <n> | --before <iso>) [--target tasks|feedback|evals|events]... [--json]',
  '  neusym reviews list|request|resolve <dir> ... [--json]',
  '  neusym choices list|show|answer <dir> ... [--json]',
  '  neusym constraints list|register|activate <dir> ... [--json]',
  '  neusym convergence show|reset <dir> <scopeId> [--as actorId] [--json]',
  '  neusym reversibility list|upsert <dir> ... [--json]',
  '  neusym seeds status <dir>|<environment-file> [--json] [--fail-on-drift]',
  '  neusym seeds apply <dir> --only <kind>:<id>... --as <actorId> --reason <text> [--json]',
  '  neusym refine request|history|get|rollback|components|notes|purge <dir> ... [--json]',
  '  neusym trace <dir> (<runId> | --run <runId> | --session <sessionId>) [--export <file>] [--trajectory | --no-trajectory] [--full] [--json]',
  '  neusym replay <dir> <trajectory.json> [--agent-def <id>] [--recorded-turns] [--live] [--json]',
  '  neusym simulate <dir> (--file <candidates.json> [--id id] [--goal id] [--goal-revision n] | --get <id>) [--as actorId] [--json]',
  'Options for every command but plan, lock, kit and db migrate: --tenant <id> (default "default"), --model-turns <file.json|yaml> (turns for a scripted model driver),',
  '  --capture none|metadata|content (what may be kept of the work this command starts; never more than workspace config "observe" allows).',
].join('\n');

export interface RunCliOptions extends Omit<OpenWorkspaceOptions, 'fallbackRoot'> {}

/** Takes the workspace-wide options (`--tenant`, `--model-turns`, `--capture`) out of `argv`. */
function takeGlobalOptions(argv: readonly string[]): {
  rest: string[];
  tenantId?: string;
  turnsFile?: string;
  capture?: CaptureLevel;
} {
  const rest: string[] = [];
  let tenantId: string | undefined;
  let turnsFile: string | undefined;
  let capture: CaptureLevel | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--tenant' || arg === '--model-turns' || arg === '--capture') {
      const value = argv[++i];
      if (value === undefined) throw new Error(`Option ${arg} needs a value.`);
      if (arg === '--tenant') tenantId = value;
      else if (arg === '--model-turns') turnsFile = value;
      else if (isCaptureLevel(value)) capture = value;
      else throw new Error(`--capture must be one of ${CAPTURE_LEVELS.join(', ')}, got "${value}".`);
    } else {
      rest.push(arg);
    }
  }
  return {
    rest,
    ...(tenantId !== undefined ? { tenantId } : {}),
    ...(turnsFile !== undefined ? { turnsFile } : {}),
    ...(capture !== undefined ? { capture } : {}),
  };
}

export async function runCli(
  argv: readonly string[],
  fallbackRoot?: string,
  options: RunCliOptions = {}
): Promise<{ exitCode: number; stdout: string }> {
  const [cmd, ...afterCmd] = argv;
  if (cmd === 'plan') {
    const dir = afterCmd[0] ?? '.';
    const summary = await planWorkspaceDir(dir, fallbackRoot, {
      ...(options.verifyPackage ? { verifyPackage: options.verifyPackage } : {}),
      ...(options.packageLockPath ? { packageLockPath: options.packageLockPath } : {}),
      ...(options.trustedPublicKeys ? { trustedPublicKeys: options.trustedPublicKeys } : {}),
      ...(options.env ? { env: options.env } : {}),
    });
    const out = JSON.stringify(
      {
        profile: summary.profile,
        level: summary.level,
        kits: summary.kits,
        drivers: summary.drivers,
        authorities: summary.authorities,
      },
      null,
      2
    );
    return { exitCode: 0, stdout: out };
  }
  if (cmd === 'lock') {
    let write = false;
    let signKeySpec: string | undefined;
    let keyId: string | undefined;
    const positional: string[] = [];
    for (let i = 0; i < afterCmd.length; i++) {
      const arg = afterCmd[i]!;
      if (arg === '--write') {
        write = true;
      } else if (arg === '--sign-key') {
        signKeySpec = afterCmd[++i];
        if (!signKeySpec) throw new Error('--sign-key requires a PEM file path or env:VAR.');
      } else if (arg === '--key-id') {
        keyId = afterCmd[++i];
        if (!keyId) throw new Error('--key-id requires a value.');
      } else {
        positional.push(arg);
      }
    }
    const dir = positional[0] ?? '.';
    const wsDir = resolve(dir);
    let lock = computeWorkspaceDigestLock({
      workspaceDir: wsDir,
      levelPolicy: PLATFORM_LEVEL_POLICY,
      fallbackDirs: fallbackRoot ? [resolve(fallbackRoot)] : [],
      optionalExtraPorts: ['identity'],
    });
    if (signKeySpec !== undefined) {
      const env = options.env ?? process.env;
      const privateKeyPem = signKeySpec.startsWith('env:')
        ? env[signKeySpec.slice('env:'.length)]
        : readFileSync(resolve(signKeySpec), 'utf8');
      if (!privateKeyPem || privateKeyPem.trim().length === 0) {
        throw new Error(`Signing key "${signKeySpec}" could not be loaded or is empty.`);
      }
      lock = signPackageDigestLock(lock, {
        privateKeyPem,
        ...(keyId !== undefined ? { keyId } : {}),
      });
    }
    const out = JSON.stringify(lock, null, 2);
    if (write) {
      writeFileSync(join(wsDir, 'neusym.lock.json'), out + '\n', 'utf8');
    }
    return { exitCode: 0, stdout: out };
  }
  // `neusym seeds status <environment-file>`: every member's seed status.
  if (cmd === 'seeds' && afterCmd[0] === 'status' && afterCmd[1] !== undefined && isEnvironmentFile(afterCmd[1])) {
    return seedsStatusForEnvironment(afterCmd[1], afterCmd.slice(2), options.env ?? process.env, (workspaceDir, args, env) =>
      runCli(['seeds', 'status', workspaceDir, ...args], fallbackRoot, { ...options, env })
    );
  }
  if (cmd === 'env') {
    return runEnvCommand(afterCmd, fallbackRoot, options.env ?? process.env, async (workspaceDir, write) =>
      (await runCli(['lock', workspaceDir, ...(write ? ['--write'] : [])], fallbackRoot, options)).stdout
    );
  }
  if (cmd === 'kit') {
    return runKitCliSubcommand(afterCmd[0], afterCmd.slice(1), options.env ?? process.env, fallbackRoot);
  }
  if (cmd === 'db') {
    // `neusym db migrate <dir>`: brings the database up to date for this workspace and exits. Opening
    // each bound driver runs its schema migrations (the Postgres store, bus, queue and search index
    // each under an advisory lock, so replicas starting at once are safe), and booting the kernel
    // registers every kit's collections and indexes. Event delivery stays off: nothing is delivered,
    // no kit data migration runs (that is `neusym migrate`) and no domain seed is applied.
    // The workspace options are read wherever they stand, as every other command reads them, so that
    // `--tenant <id>` is never taken for the directory; none of them applies here.
    const { rest, tenantId, turnsFile, capture } = takeGlobalOptions(afterCmd.slice(1));
    if (afterCmd[0] !== 'migrate' || rest.length !== 1) return { exitCode: 1, stdout: USAGE };
    if (tenantId !== undefined || turnsFile !== undefined || capture !== undefined) {
      throw new Error(
        'neusym db migrate takes only <dir>: it prepares the database for every tenant. ' +
          'To migrate one tenant\'s kit data, run neusym migrate <dir> --tenant <id>.'
      );
    }
    const session = await openWorkspace(rest[0]!, {
      ...options,
      skipBootMigrations: true,
      skipDomainSeeds: true,
      eventDelivery: 'manual',
      ...(fallbackRoot !== undefined ? { fallbackRoot } : {}),
    });
    try {
      return {
        exitCode: 0,
        stdout: JSON.stringify(
          {
            migrated: true,
            level: session.level,
            // Each driver bound, by port: opening it brought its schema up to date.
            drivers: Object.fromEntries(
              [...session.kernel.plan.portProviders]
                .filter(([, provider]) => provider.startsWith('driver:'))
                .map(([port, provider]) => [port, provider.slice('driver:'.length)])
                .sort(([a], [b]) => (a! < b! ? -1 : a! > b! ? 1 : 0))
            ),
          },
          null,
          2
        ),
      };
    } finally {
      await session.close();
    }
  }
  if (cmd === 'migrate') {
    const { rest, tenantId, capture } = takeGlobalOptions(afterCmd);
    let dryRun = false;
    const positional: string[] = [];
    for (const arg of rest) {
      if (arg === '--dry-run') dryRun = true;
      else if (arg === '--apply' || arg === '--json') {
        // default mode is apply; output is always structured JSON
      } else {
        positional.push(arg);
      }
    }
    const dir = positional[0];
    if (!dir) return { exitCode: 1, stdout: USAGE };
    // Seeds wait for the next session, which applies them to data already migrated; a dry run
    // writes nothing.
    const session = await openWorkspace(dir, {
      ...options,
      skipBootMigrations: true,
      skipDomainSeeds: true,
      ...(fallbackRoot !== undefined ? { fallbackRoot } : {}),
      ...(tenantId !== undefined ? { tenantId } : {}),
      ...(capture !== undefined ? { capture } : {}),
    });
    try {
      const reports = await session.kernel.migrateTenant(session.tenantId, { dryRun });
      return {
        exitCode: 0,
        stdout: JSON.stringify(
          {
            tenantId: session.tenantId,
            dryRun,
            migrations: reports,
          },
          null,
          2
        ),
      };
    } finally {
      await session.close();
    }
  }
  if (cmd === undefined || !SESSION_COMMANDS.has(cmd)) {
    return { exitCode: 1, stdout: USAGE };
  }

  // Multi-verb commands (`eval`, `audit`, `proposals`, `releases`, `memory`, `kill-switch`) take a subcommand before `<dir>`.
  const hasSub = SUBCOMMAND_COMMANDS.has(cmd);
  const sub = hasSub ? afterCmd[0] : undefined;
  const { rest, tenantId, turnsFile, capture } = takeGlobalOptions(hasSub ? afterCmd.slice(1) : afterCmd);
  const [dir, ...commandArgs] = rest;
  if (dir === undefined) return { exitCode: 1, stdout: USAGE };

  let turns = turnsFile !== undefined ? readConfigFile<unknown>(resolve(turnsFile)) : undefined;
  if (turns !== undefined && !Array.isArray(turns)) throw new Error('--model-turns must name a JSON or YAML array of model turns.');
  if (cmd === 'replay' && turns === undefined && commandArgs.includes('--recorded-turns')) {
    const trajArg = commandArgs.find((a) => !a.startsWith('--'));
    if (trajArg !== undefined) {
      turns = extractRecordedModelTurns(loadTrajectoryFile(trajArg));
    }
  }
  const session = await openWorkspace(dir, {
    ...options,
    ...(SEEDLESS_COMMANDS.has(cmd) ? { skipDomainSeeds: true } : {}),
    ...(fallbackRoot !== undefined ? { fallbackRoot } : {}),
    ...(tenantId !== undefined ? { tenantId } : {}),
    ...(capture !== undefined ? { capture } : {}),
    ...(turns !== undefined
      ? { runtimeOverrides: { ...options.runtimeOverrides, model: { ...options.runtimeOverrides?.model, turns } } }
      : {}),
  });
  try {
    return await executeCommand(session, cmd, commandArgs, sub);
  } finally {
    await session.close();
  }
}

export { executeCommand, parseArgs, SESSION_COMMANDS, SUBCOMMAND_COMMANDS, type CommandResult } from './commands.js';
export { applyDomainSeeds, assertSeedPortsAvailable, hasDomainSeeds, type AppliedDomainSeeds } from '@neusym/operator';
export { createProcessIds, openWorkspace, systemClock, type OpenWorkspaceOptions, type WorkspaceSession } from './session.js';
export { defaultFallbackRoot } from './package-root.js';
export { describeSpan, renderSpanTree } from './render.js';
export { collectCliWaiting, renderWaiting, type CliWaitingSnapshot } from './waiting.js';
export {
  canonicalKitRegistryPayload,
  runKitCliSubcommand,
  scaffoldKitPackage,
  verifyKitDirectory,
  verifyKitRegistrySignature,
  type RegistryKitEntry,
  type SignedKitRegistryIndex,
} from './kit-scaffold.js';

/** True when this file is the process entry point (the `neusym` bin, also through a symlink), not an import. */
function isEntryPoint(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  // Notices go to stderr as they come (`neusym work` runs for a while), so stdout keeps only the result.
  runCli(process.argv.slice(2), defaultFallbackRoot(), { onNoticeLine: (line) => console.error(`notice ${line}`) }).then(
    (result) => {
      // A run that did not complete still printed its trace: it goes to stdout like any result.
      console.log(result.stdout);
      process.exitCode = result.exitCode;
    },
    (err: unknown) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exitCode = 1;
    }
  );
}
