# @nsym/loader

The host side of loading: everything that reads packages from disk, so `@nsym/kernel` stays free of file and module I/O.

## What it does

- **Package specs:** `parsePackageSpec`, `versionSatisfies` and `assertSpecVersion` check a requested `@version` against the installed manifest before any code is imported.
- **Packages by name:** `resolvePackagePath` and `resolvePackageEntry` resolve packages by name. The manifest and default-export loaders are `loadKitDefinition`, `loadEngineDefinition`, `loadConnectorDefinition` and `loadProfileBySpec`.
- **Contracts:** `loadWorkspaceContracts` reads the contract packages that kits and engines declare as dependencies. A port contract's composition rules come from that contract package's `CONTRACT_RULES`. Everything is merged with the kernel's `mergeContractBundles`, the same merge used at boot.
- **Engines:** `selectNeededEnginePorts` picks the engines a workspace needs from its kits and its level policy. `instantiateEnginesFromProfile` and `loadEnginesFromProfile` validate each binding's config, resolve `vault:*` and `env:*` secrets, and build engines in dependency order.

## Boundaries

- Depends on `@nsym/sdk` and `@nsym/kernel`, plus `node:fs`, `node:path`, `node:url` and `node:module`.
- Takes the level policy as input: hosts pass `PLATFORM_LEVEL_POLICY` from `@nsym/contract-levels`, or their own.
