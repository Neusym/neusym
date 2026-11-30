import type { EngineManifest } from '@neusym/sdk';

/**
 * Orders engine ports in dependency order (`vault` first when present, then providers before dependents).
 * Throws on circular engine dependencies.
 */
export function orderEnginesByDependencies(
  manifests: ReadonlyMap<string, EngineManifest>
): readonly string[] {
  const ordered: string[] = [];
  const state = new Map<string, 'visiting' | 'done'>();

  const portNameByVersioned = new Map<string, string>();
  for (const [portName, m] of manifests) {
    portNameByVersioned.set(m.port, portName);
  }

  const visit = (portName: string): void => {
    const st = state.get(portName);
    if (st === 'done') return;
    if (st === 'visiting') {
      throw new Error(`Circular engine dependency detected involving "${portName}".`);
    }
    state.set(portName, 'visiting');
    const manifest = manifests.get(portName)!;
    for (const reqPort of manifest.requires) {
      const depPortName = portNameByVersioned.get(reqPort);
      if (depPortName && depPortName !== portName) {
        visit(depPortName);
      }
    }
    state.set(portName, 'done');
    ordered.push(portName);
  };

  // Boot vault first so other engines can resolve `vault:*` secrets during construction
  if (manifests.has('vault')) visit('vault');
  for (const portName of manifests.keys()) visit(portName);
  return ordered;
}
