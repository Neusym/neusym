import {
  AUTHORITY_LEVEL_ORDER,
  KERNEL_EVENT_TYPES,
  compareWorkspaceLevel,
  isWorkspaceLevel,
  phaseSocketKey,
  validateConfig,
  validateConfigSchemaDefaults,
  type CollectionSpec,
  type CompositionDiagnostic,
  type CompositionPlan,
  type CompositionRule,
  type DriverManifest,
  type EventContract,
  type ExtensionPointContract,
  type KitManifest,
  type PlannedDriver,
  type PortContract,
  type ProfileManifest,
  type WorkspaceGrants,
  type WorkspaceLevel,
} from '@neusym/sdk';

/** Kernel-managed slots that kits reach via handles.storeFor/events, never via requires/optional. */
const KERNEL_SLOT_PORTS: ReadonlySet<string> = new Set(['store@1', 'bus@1']);
/** Collection prefixes reserved for internal driver/kernel state. */
// `__event_`: the kernel's event chain anchors (`event-chains.ts`); a kit writing them could forge its depth.
const RESERVED_COLLECTION_PREFIXES = ['__queue_', '__kit_', '__event_'] as const;

export class CompositionError extends Error {
  readonly diagnostics: readonly CompositionDiagnostic[];

  constructor(diagnostics: readonly CompositionDiagnostic[]) {
    const summary = diagnostics.map((d) => `[${d.rule}] ${d.message}`).join('\n  ');
    super(`Workspace composition failed with ${diagnostics.length} error(s):\n  ${summary}`);
    this.name = 'CompositionError';
    this.diagnostics = diagnostics;
  }
}

export interface PlanWorkspaceInput {
  /** Explicit workspace authority level (Rule 8). */
  level: WorkspaceLevel;
  profile: ProfileManifest;
  /** The kits this workspace loads. */
  kits: readonly KitManifest[];
  drivers: ReadonlyMap<string, DriverManifest>;
  /** Port contracts (used for capability validation and automatic Z9-Z13 port rules). */
  portContracts?: ReadonlyMap<string, PortContract>;
  /** Extension-point contracts (used to validate runs, contributes, kinds, phases, authorities). */
  points?: ReadonlyMap<string, ExtensionPointContract>;
  /** Event contracts (used to validate publishes and listens). */
  events?: ReadonlyMap<string, EventContract>;
  /** What the workspace grants to kits that request it (a kit never grants to itself). */
  grants?: WorkspaceGrants;
  /** Per-kit config overrides keyed by kit id. Unknown kit ids or unknown keys stop boot. */
  kitConfigs?: Readonly<Record<string, Record<string, unknown>>>;
  /**
   * The level policy's socket rules (`Z5`-`Z8`), for example `PLATFORM_LEVEL_RULES` from
   * `@neusym/contract-levels`. Required, so a host can never plan without them by omission; only an
   * isolated single-kit test passes `[]`.
   */
  levelRules: readonly CompositionRule[];
  extraRules?: readonly CompositionRule[];
}

/**
 * Validates and builds a deterministic `CompositionPlan` enforcing:
 * - Z1: Port resolution, provider uniqueness, and port capabilities (Rules 5 & 10)
 * - Z2: Unique kit ids, single-owner entities and collections, no unbuilt optional/shelved kits
 * - Z3: Extension-point & event contracts, named phases, no dead contributions, `authorityFor` (Rules 3, 4, 6, 7)
 * - Z4: Driver dependencies & capabilities, systemStore least-privilege grants, kit minLevel & configSchema (Rules 9, 10, 11)
 * - Z5: an `empty` workspace loads no kits; Z5-Z8: the level policy's sockets (Rule 8)
 * - Port-owned rules automatically collected from bound `portContracts` (e.g. Z9) + `extraRules`
 */
export function planWorkspace(input: PlanWorkspaceInput): CompositionPlan {
  const diags: CompositionDiagnostic[] = [];

  const level = input.level;
  if (!isWorkspaceLevel(level)) {
    diags.push({
      rule: 'Z5',
      severity: 'error',
      subject: String(level),
      message: `Invalid workspace level ${JSON.stringify(level)} (expected one of: ${AUTHORITY_LEVEL_ORDER.join(', ')}).`,
    });
  }
  const portContracts = new Map<string, PortContract>(input.portContracts ?? []);
  const points = new Map<string, ExtensionPointContract>(input.points ?? []);
  const events = new Map<string, EventContract>(input.events ?? []);

  const plannedDrivers = new Map<string, PlannedDriver>();
  const portProviders = new Map<string, string>();
  const portCapabilities = new Map<string, Set<string>>();
  const kitMap = new Map<string, KitManifest>();
  const entityOwner = new Map<string, string>();
  const collections = new Map<string, { ownerKitId: string; spec: CollectionSpec }>();
  const authorities = new Map<string, string>();
  const systemStoreGrants = new Set<string>();
  const runPoints = new Set<string>();
  const contributedPhases = new Set<string>();
  const resolvedKitConfigs = new Map<string, Record<string, unknown>>();

  // Register drivers, driver ports, and advertised capabilities
  for (const [portName, driverManifest] of input.drivers) {
    plannedDrivers.set(portName, { port: driverManifest.port, manifest: driverManifest });
    if (portProviders.has(driverManifest.port)) {
      diags.push({
        rule: 'Z1',
        severity: 'error',
        subject: driverManifest.port,
        message: `Duplicate provider for port "${driverManifest.port}": "${portProviders.get(driverManifest.port)}" and driver "${driverManifest.id}".`,
      });
    } else {
      portProviders.set(driverManifest.port, `driver:${driverManifest.id}`);
      portCapabilities.set(driverManifest.port, new Set(driverManifest.capabilities));
    }

    // Rule 10: Validate advertised driver capabilities against its port contract
    const contract = portContracts.get(driverManifest.port);
    if (contract?.capabilities) {
      const allowed = new Set(contract.capabilities);
      for (const cap of driverManifest.capabilities) {
        if (!allowed.has(cap)) {
          diags.push({
            rule: 'Z4',
            severity: 'error',
            subject: driverManifest.id,
            message: `Driver "${driverManifest.id}" advertises unknown capability "${cap}" for port "${driverManifest.port}" (allowed: [${contract.capabilities.join(', ')}]).`,
          });
        }
      }
    }
  }

  // Z2: Kit ids are unique; unbuilt kits cannot be loaded
  const kits: KitManifest[] = [];
  for (const kit of input.kits) {
    if (kitMap.has(kit.id)) {
      diags.push({
        rule: 'Z2',
        severity: 'error',
        subject: kit.id,
        message: `Duplicate kit "${kit.id}": a kit is loaded once per workspace.`,
      });
      continue;
    }
    if (kit.status) {
      diags.push({
        rule: 'Z2',
        severity: 'error',
        subject: kit.id,
        message: `Kit "${kit.id}" is marked "${kit.status}" (planned, not built) and cannot be loaded.`,
      });
    }
    kitMap.set(kit.id, kit);
    kits.push(kit);
  }

  // Rule 11: Reject config blocks targeting a kit that is not loaded
  for (const cfgKitId of Object.keys(input.kitConfigs ?? {})) {
    if (!kitMap.has(cfgKitId)) {
      diags.push({
        rule: 'Z4',
        severity: 'error',
        subject: cfgKitId,
        message: `Config supplied for kit "${cfgKitId}", which is not loaded in this workspace.`,
      });
    }
  }

  // Z4: The workspace grants systemStore and contextIssuer only to a loaded kit that requests them
  const contextIssuerGrants = new Set<string>();
  for (const [grant, granted] of [
    ['systemStore', systemStoreGrants],
    ['contextIssuer', contextIssuerGrants],
  ] as const) {
    for (const grantedKit of input.grants?.[grant] ?? []) {
      const kit = kitMap.get(grantedKit);
      if (!kit) {
        diags.push({
          rule: 'Z4',
          severity: 'error',
          subject: grantedKit,
          message: `Workspace grants ${grant} to "${grantedKit}", which is not a loaded kit.`,
        });
      } else if (!kit.requests?.[grant]) {
        diags.push({
          rule: 'Z4',
          severity: 'error',
          subject: grantedKit,
          message: `Workspace grants ${grant} to kit "${grantedKit}", which does not request it.`,
        });
      } else {
        granted.add(grantedKit);
      }
    }
  }

  // Z1, Z2, Z3, Z4 on kits
  const guardPointsByKit = new Map<string, Set<string>>();

  for (const kit of kits) {
    if (
      kit.dataSchemaVersion !== undefined &&
      (!Number.isInteger(kit.dataSchemaVersion) || kit.dataSchemaVersion < 1)
    ) {
      diags.push({
        rule: 'Z4',
        severity: 'error',
        subject: kit.id,
        message: `Kit "${kit.id}" dataSchemaVersion must be a positive integer (>= 1), got ${String(kit.dataSchemaVersion)}.`,
      });
    }
    // Rule 11: Validate kit configSchema defaults and workspace kitConfigs overrides
    const defaultErrors = validateConfigSchemaDefaults(kit.configSchema, `${kit.id}.configSchema`);
    for (const err of defaultErrors) {
      diags.push({ rule: 'Z4', severity: 'error', subject: kit.id, message: err });
    }
    const rawCfg = input.kitConfigs?.[kit.id] ?? {};
    const cfgRes = validateConfig(kit.configSchema, rawCfg, `kitConfigs.${kit.id}`);
    if (!cfgRes.ok) {
      for (const err of cfgRes.errors) {
        diags.push({ rule: 'Z4', severity: 'error', subject: kit.id, message: err });
      }
    } else {
      resolvedKitConfigs.set(kit.id, cfgRes.value);
    }

    // Z4: minLevel check
    if (compareWorkspaceLevel(level, kit.needs.minLevel) < 0) {
      diags.push({
        rule: 'Z4',
        severity: 'error',
        subject: kit.id,
        message: `Kit "${kit.id}" requires minimum level "${kit.needs.minLevel}", but workspace level is "${level}".`,
      });
    }

    // Z1: Provided ports
    for (const port of kit.provides) {
      if (portProviders.has(port)) {
        diags.push({
          rule: 'Z1',
          severity: 'error',
          subject: port,
          message: `Duplicate provider for port "${port}": "${portProviders.get(port)}" and kit "${kit.id}".`,
        });
      } else {
        portProviders.set(port, `kit:${kit.id}`);
      }
    }
    {
      // A capability counts for a provided port only when that port's contract allows it: a kit
      // providing A@1 (which allows "fencing") and B@1 (which does not) must not satisfy a consumer's
      // `needs.capabilities` for B@1 with "fencing". A port whose contract lists no capabilities gets
      // only those no other provided contract claims (all of them, for a single-port kit).
      const advertised = kit.capabilities ?? [];
      const claimed = new Set(kit.provides.flatMap((port) => portContracts.get(port)?.capabilities ?? []));
      for (const port of kit.provides) {
        if (portProviders.get(port) !== `kit:${kit.id}`) continue;
        const allowed = portContracts.get(port)?.capabilities;
        portCapabilities.set(
          port,
          new Set(advertised.filter((cap) => (allowed !== undefined ? allowed.includes(cap) : !claimed.has(cap))))
        );
      }
    }

    if (kit.capabilities && kit.capabilities.length > 0 && kit.provides.length > 0) {
      const contractsWithCaps = kit.provides
        .map((port) => ({ port, contract: portContracts.get(port) }))
        .filter((entry) => entry.contract?.capabilities !== undefined);
      if (contractsWithCaps.length > 0) {
        const unionAllowed = new Set(contractsWithCaps.flatMap((entry) => entry.contract!.capabilities!));
        for (const cap of kit.capabilities) {
          if (!unionAllowed.has(cap)) {
            diags.push({
              rule: 'Z4',
              severity: 'error',
              subject: kit.id,
              message: `Kit "${kit.id}" advertises unknown capability "${cap}" for provided port(s) [${contractsWithCaps.map((e) => e.port).join(', ')}].`,
            });
          }
        }
      }
    }

    // Z2: Entity & collection ownership
    for (const entity of kit.owns) {
      if (entityOwner.has(entity)) {
        diags.push({
          rule: 'Z2',
          severity: 'error',
          subject: entity,
          message: `Duplicate entity ownership for "${entity}": "${entityOwner.get(entity)}" and "${kit.id}".`,
        });
      } else {
        entityOwner.set(entity, kit.id);
      }
    }

    for (const col of kit.collections) {
      if (RESERVED_COLLECTION_PREFIXES.some((pfx) => col.name.startsWith(pfx))) {
        diags.push({
          rule: 'Z2',
          severity: 'error',
          subject: col.name,
          message: `Kit "${kit.id}" cannot declare reserved internal collection "${col.name}".`,
        });
      } else if (collections.has(col.name)) {
        diags.push({
          rule: 'Z2',
          severity: 'error',
          subject: col.name,
          message: `Duplicate collection "${col.name}": owned by "${collections.get(col.name)!.ownerKitId}" and "${kit.id}".`,
        });
      } else {
        collections.set(col.name, { ownerKitId: kit.id, spec: col });
      }
    }

    // Rule 3: Extension point contracts on `runs`
    for (const point of kit.runs) {
      if (!points.has(point)) {
        diags.push({
          rule: 'Z3',
          severity: 'error',
          subject: `${kit.id}:${point}`,
          message: `Kit "${kit.id}" runs undeclared extension point "${point}" (no point contract registered).`,
        });
      } else {
        runPoints.add(point);
      }
    }

    // Rules 3 & 6: Extension point contracts and named phases on `contributes`
    // Note: multiple kits MAY share a phase; unknown points, kinds, or phases ALWAYS fail even if optional.
    const gp = new Set<string>();
    const seenContributions = new Set<string>();
    for (const c of kit.contributes) {
      const contribKey = `${c.point}\0${c.kind}\0${c.stage}`;
      if (seenContributions.has(contribKey)) {
        diags.push({
          rule: 'Z3',
          severity: 'error',
          subject: `${kit.id}:${c.stage}`,
          message: `Kit "${kit.id}" contributes duplicate ${c.kind} stage "${c.stage}" to "${c.point}".`,
        });
        continue;
      }
      seenContributions.add(contribKey);
      const pc = points.get(c.point);
      if (!pc) {
        diags.push({
          rule: 'Z3',
          severity: 'error',
          subject: `${kit.id}:${c.stage}`,
          message: `Kit "${kit.id}" contributes "${c.stage}" to unknown extension point "${c.point}".`,
        });
        continue;
      }
      const allowedPhases = pc.phases[c.kind];
      if (!allowedPhases) {
        diags.push({
          rule: 'Z3',
          severity: 'error',
          subject: `${kit.id}:${c.stage}`,
          message: `Kit "${kit.id}" contributes kind "${c.kind}" to "${c.point}", which only accepts [${Object.keys(pc.phases).join(', ')}].`,
        });
        continue;
      }
      if (!allowedPhases.includes(c.phase)) {
        diags.push({
          rule: 'Z3',
          severity: 'error',
          subject: `${kit.id}:${c.stage}`,
          message: `Kit "${kit.id}" contributes "${c.stage}" to unknown phase "${c.phase}" on "${c.point}" [${c.kind}] (allowed: [${allowedPhases.join(', ')}]).`,
        });
        continue;
      }
      contributedPhases.add(phaseSocketKey(c.point, c.kind, c.phase));
      if (c.kind === 'guard') gp.add(c.point);
    }
    guardPointsByKit.set(kit.id, gp);

    // Rule 4: Self-claimed authorities (`authorityFor`)
    for (const point of kit.authorityFor ?? []) {
      if (!points.has(point)) {
        diags.push({
          rule: 'Z3',
          severity: 'error',
          subject: point,
          message: `Kit "${kit.id}" claims authorityFor unknown extension point "${point}".`,
        });
        continue;
      }
      if (!gp.has(point)) {
        diags.push({
          rule: 'Z3',
          severity: 'error',
          subject: point,
          message: `Kit "${kit.id}" claims authorityFor "${point}" but does not contribute a "guard" stage to "${point}".`,
        });
        continue;
      }
      if (authorities.has(point) && authorities.get(point) !== kit.id) {
        diags.push({
          rule: 'Z3',
          severity: 'error',
          subject: point,
          message: `Conflicting authorities for "${point}": both "${authorities.get(point)}" and "${kit.id}" claim authorityFor it.`,
        });
      } else {
        authorities.set(point, kit.id);
      }
    }

    // Rule 3: Event contracts on publishes and listens
    for (const evType of kit.events.publishes) {
      const evContract = events.get(evType);
      if (!evContract) {
        diags.push({
          rule: 'Z3',
          severity: 'error',
          subject: `${kit.id}:${evType}`,
          message: `Kit "${kit.id}" publishes undeclared event "${evType}" (no event contract registered).`,
        });
      } else if (evContract.publisher === 'kernel' || KERNEL_EVENT_TYPES.has(evType)) {
        diags.push({
          rule: 'Z3',
          severity: 'error',
          subject: `${kit.id}:${evType}`,
          message: `Kit "${kit.id}" cannot declare kernel-reserved event "${evType}" in events.publishes.`,
        });
      }
    }
    for (const evType of kit.events.listens) {
      if (evType !== '*' && !events.has(evType)) {
        diags.push({
          rule: 'Z3',
          severity: 'error',
          subject: `${kit.id}:${evType}`,
          message: `Kit "${kit.id}" listens to undeclared event "${evType}" (no event contract registered).`,
        });
      }
    }

    // Z4: Least-privilege systemStore and contextIssuer checks
    if (kit.requests?.systemStore && !systemStoreGrants.has(kit.id)) {
      diags.push({
        rule: 'Z4',
        severity: 'error',
        subject: kit.id,
        message: `Kit "${kit.id}" requests systemStore, but the workspace does not grant it.`,
      });
    }
    if (kit.requests?.contextIssuer && !contextIssuerGrants.has(kit.id)) {
      diags.push({
        rule: 'Z4',
        severity: 'error',
        subject: kit.id,
        message: `Kit "${kit.id}" requests contextIssuer, but the workspace does not grant it.`,
      });
    }
  }

  // Rule 7: No dead contributions (non-optional contribution to a point no loaded kit runs)
  for (const kit of kits) {
    for (const c of kit.contributes) {
      if (!c.optional && points.has(c.point) && !runPoints.has(c.point)) {
        diags.push({
          rule: 'Z3',
          severity: 'error',
          subject: `${kit.id}:${c.stage}`,
          message: `Dead contribution: kit "${kit.id}" contributes "${c.stage}" to "${c.point}", which no loaded kit runs (mark optional: true if intended to be dormant).`,
        });
      }
    }
  }

  // Rule 4 + Z3: Any run point whose contract mandates an authority must have one loaded
  for (const point of runPoints) {
    const pc = points.get(point);
    if (!pc?.requiresAuthority) continue;
    const neededNow =
      pc.requiresAuthority === true || compareWorkspaceLevel(level, pc.requiresAuthority) >= 0;
    if (neededNow && !authorities.has(point)) {
      diags.push({
        rule: 'Z3',
        severity: 'error',
        subject: point,
        message: `Extension point "${point}" requires a loaded kit claiming authorityFor "${point}".`,
      });
    }
  }

  // Z1 & Rule 10: Check every kit's required ports and required port capabilities (always checked!)
  for (const kit of kits) {
    // Z1: Kernel slots (`store@1`, `bus@1`) and host-only ports (`audience: "host"`) are never handed to a kit
    for (const port of [...kit.requires, ...kit.optional]) {
      if (KERNEL_SLOT_PORTS.has(port)) {
        diags.push({
          rule: 'Z1',
          severity: 'error',
          subject: `${kit.id}->${port}`,
          message: `Kit "${kit.id}" lists kernel slot "${port}"; kits use handles.storeFor(ctx) and declarative events instead.`,
        });
      } else if (portContracts.get(port)?.audience === 'host') {
        diags.push({
          rule: 'Z1',
          severity: 'error',
          subject: `${kit.id}->${port}`,
          message: `Kit "${kit.id}" lists host-only port "${port}"; only the host may use it (kernel.getPort).`,
        });
      }
    }
    for (const reqPort of kit.requires) {
      if (!portProviders.has(reqPort)) {
        diags.push({
          rule: 'Z1',
          severity: 'error',
          subject: `${kit.id}->${reqPort}`,
          message: `Kit "${kit.id}" requires port "${reqPort}", which has no provider in this workspace.`,
        });
      }
    }

    for (const [capPort, reqCaps] of Object.entries(kit.needs.capabilities ?? {})) {
      if (!portProviders.has(capPort)) {
        diags.push({
          rule: 'Z1',
          severity: 'error',
          subject: `${kit.id}->${capPort}`,
          message: `Kit "${kit.id}" requires capabilities on port "${capPort}", which has no provider.`,
        });
        continue;
      }
      const contract = portContracts.get(capPort);
      const provided = portCapabilities.get(capPort) ?? new Set<string>();
      for (const reqCap of reqCaps) {
        if (contract?.capabilities && !contract.capabilities.includes(reqCap)) {
          diags.push({
            rule: 'Z4',
            severity: 'error',
            subject: kit.id,
            message: `Kit "${kit.id}" requires unknown capability "${reqCap}" on port "${capPort}".`,
          });
        } else if (!provided.has(reqCap)) {
          diags.push({
            rule: 'Z4',
            severity: 'error',
            subject: kit.id,
            message: `Kit "${kit.id}" requires capability "${reqCap}" on "${capPort}", but provider "${portProviders.get(capPort)}" only provides [${[...provided].join(', ')}].`,
          });
        }
      }
    }
  }

  // Z4 & Rule 10: Driver requires + requiresCapabilities (always checked!)
  for (const [, { manifest: eng }] of plannedDrivers) {
    for (const reqPort of eng.requires) {
      if (!portProviders.has(reqPort)) {
        diags.push({
          rule: 'Z4',
          severity: 'error',
          subject: eng.id,
          message: `Driver "${eng.id}" requires port "${reqPort}", which is not bound.`,
        });
      }
    }
    for (const [reqPort, reqCaps] of Object.entries(eng.requiresCapabilities ?? {})) {
      if (!portProviders.has(reqPort)) {
        diags.push({
          rule: 'Z4',
          severity: 'error',
          subject: eng.id,
          message: `Driver "${eng.id}" requires capabilities on "${reqPort}", which is not bound.`,
        });
        continue;
      }
      const provided = portCapabilities.get(reqPort) ?? new Set<string>();
      for (const cap of reqCaps) {
        if (!provided.has(cap)) {
          diags.push({
            rule: 'Z4',
            severity: 'error',
            subject: eng.id,
            message: `Driver "${eng.id}" requires "${reqPort}" capability "${cap}", but "${portProviders.get(reqPort)}" only provides [${[...provided].join(', ')}].`,
          });
        }
      }
    }
  }

  const plan: CompositionPlan = {
    profile: input.profile,
    level,
    kits,
    drivers: plannedDrivers,
    portProviders,
    portCapabilities,
    portContracts,
    points,
    events,
    runPoints,
    contributedPhases,
    authorities,
    systemStoreGrants,
    contextIssuerGrants,
    collections,
    resolvedKitConfigs,
  };

  // Z5-Z8 (level policy sockets) + auto-attached port contract rules (Z9-Z13) + extraRules
  // review #8: rules are merged by the rule itself, not its id. Two contracts may each carry their
  // own implementation of one rule (memory@1 and policy@1 both declare Z14), and a rule from another
  // contract or an extra rule reusing an id must never displace the one already there: every
  // implementation runs, and identical diagnostics are merged below.
  const autoPortRules: CompositionRule[] = [];
  const seenRules = new Set<CompositionRule>();
  for (const port of portProviders.keys()) {
    const contract = portContracts.get(port);
    for (const r of contract?.rules ?? []) {
      if (!seenRules.has(r)) {
        seenRules.add(r);
        autoPortRules.push(r);
      }
    }
  }
  const extraFiltered = (input.extraRules ?? []).filter((r) => !seenRules.has(r));
  if (!Array.isArray(input.levelRules)) {
    throw new Error('planWorkspace needs levelRules (the level policy rules, or [] for an isolated kit test).');
  }
  const levelRules = input.levelRules;

  // Z5: an `empty` workspace loads zero kits, whatever level policy the host passes.
  if (level === 'empty' && kits.length > 0) {
    diags.push({
      rule: 'Z5',
      severity: 'error',
      message: 'Workspace level is "empty" but loaded kits: an empty workspace must load zero kits.',
    });
  }

  const seenDiags = new Set<string>();
  for (const rule of [...levelRules, ...autoPortRules, ...extraFiltered]) {
    for (const d of rule.check(plan)) {
      const key = `${d.rule}\u0000${d.severity}\u0000${d.subject ?? ''}\u0000${d.message}`;
      if (seenDiags.has(key)) continue;
      seenDiags.add(key);
      diags.push(d);
    }
  }

  const errors = diags.filter((d) => d.severity === 'error');
  if (errors.length > 0) {
    throw new CompositionError(errors);
  }

  return plan;
}
