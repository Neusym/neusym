import {
  stableJson,
  type CompositionDiagnostic,
  type ContractBundle,
  type EventContract,
  type ExtensionPointContract,
  type PortContract,
} from '@neusym/sdk';
import { CompositionError } from './planner.js';

/** One place contracts came from: a kit's or engine's bundle, a contract package, or the host. */
export interface ContractSource {
  /** Named in conflict messages, for example `kit:tasks` or `@neusym/contract-tools`. */
  readonly source: string;
  readonly bundle: ContractBundle;
}

export interface MergedContracts {
  readonly portContracts: ReadonlyMap<string, PortContract>;
  readonly points: ReadonlyMap<string, ExtensionPointContract>;
  readonly events: ReadonlyMap<string, EventContract>;
}

/** What makes two port contracts the same: everything but the rule functions, compared by rule id. */
function portIdentity(pc: PortContract): string {
  return stableJson({
    port: pc.port,
    kind: pc.kind,
    audience: pc.audience ?? 'kits',
    capabilities: [...(pc.capabilities ?? [])].sort(),
    members: [...(pc.members ?? [])].sort(),
    readMembers: pc.readMembers === undefined ? null : [...pc.readMembers].sort(),
    hostMembers: pc.hostMembers === undefined ? null : [...pc.hostMembers].sort(),
    tenantBinding: pc.tenantBinding ?? null,
    rules: (pc.rules ?? []).map((r) => r.id).sort(),
    description: pc.description,
  });
}

/**
 * Merges the contracts every source carries into one registry, the same way at plan time (contract
 * packages read from disk) and at boot (bundles carried by kits and engines). The same definition
 * from several sources is fine; two different definitions of one port, point or event are refused,
 * so no source can quietly redefine what another relies on (an extra phase, a dropped authority).
 */
export function mergeContractBundles(sources: readonly ContractSource[]): MergedContracts {
  const portContracts = new Map<string, PortContract>();
  const points = new Map<string, ExtensionPointContract>();
  const events = new Map<string, EventContract>();
  const definedBy = new Map<string, { source: string; identity: string }>();
  const diags: CompositionDiagnostic[] = [];

  const add = <T>(
    registry: Map<string, T>,
    what: string,
    name: string,
    value: T,
    identity: string,
    source: string,
    rule: string
  ): void => {
    const key = `${what}:${name}`;
    const first = definedBy.get(key);
    if (!first) {
      definedBy.set(key, { source, identity });
      registry.set(name, value);
      return;
    }
    if (first.identity !== identity) {
      diags.push({
        rule,
        severity: 'error',
        subject: name,
        message: `Conflicting definitions of ${what} "${name}": "${first.source}" and "${source}" disagree.`,
      });
    }
  };

  for (const { source, bundle } of sources) {
    for (const pc of bundle.ports ?? []) {
      add(portContracts, 'port', pc.port, pc, portIdentity(pc), source, 'Z1');
    }
    for (const pt of bundle.points ?? []) add(points, 'extension point', pt.point, pt, stableJson(pt), source, 'Z3');
    for (const ev of bundle.events ?? []) add(events, 'event', ev.type, ev, stableJson(ev), source, 'Z3');
  }

  if (diags.length > 0) throw new CompositionError(diags);
  return { portContracts, points, events };
}
