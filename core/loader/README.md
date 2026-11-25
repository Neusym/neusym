# @nsym/loader

The host-side package, profile, YAML, Domain Pack, and supply-chain verification loader for Neusym—holding all disk and module I/O so `@nsym/kernel` stays I/O-free.

## Capabilities

- **Zero-Dependency YAML 1.2 & Config Files (`yaml.ts`):** Parses `workspace.yaml` / `workspace.json`, `pack.yaml` / `pack.json`, and declarative domain YAML files with zero external dependencies (`readConfigFile`, `locateWorkspaceConfigFile`, `loadWorkspaceConfig`).
- **Declarative Domain Packs (`domain-packs.ts`):** Resolves local and npm-installed Domain Packs (`packs: ["./packs/.../pack.yaml", "@org/pack@1.0.0"]`), merges declarative `ontologyFiles`, `ruleFiles`, `skillFiles`, `triggerFiles`, and tenant `seeds` (`agentDefs`, `defectDefinitions`, `policyRules`) into validated `kitConfigs`, and validates pack `minLevel` and `needsPorts` (`planWorkspacePacks`).
- **Package Spec & Version Checking:** `parsePackageSpec`, `versionSatisfies`, and `assertSpecVersion` enforce requested `@version` ranges against manifests before any module import, refusing manifest-only scaffolds lacking a runnable `"."` entry point.
- **Supply-Chain Digest Hardening & Digest Locks:**
  - `computePackageDigest`: hashes every regular file in a package (skipping only `node_modules` and `.git`), fails closed on symlinks (`PACKAGE_SYMLINK_FORBIDDEN`) or unsupported file types, rejects entries escaping the package root (`PACKAGE_ENTRY_OUTSIDE`), and enforces full pre-/post-import manifest equality (`PACKAGE_MANIFEST_MISMATCH`).
  - `createDigestLockVerifier`, `composePackageVerifiers`, `verifyContractDependencies`, `computeWorkspaceDigestLock`, and `verifyWorkspaceDomainLock`: verify every kit, engine, contract dependency, connector, and local declarative domain file against `nsym.lock.json` before importing code (`PACKAGE_NOT_IN_LOCK`, `PACKAGE_DIGEST_MISMATCH`, `DOMAIN_FILE_NOT_IN_LOCK`, `DOMAIN_FILE_DIGEST_MISMATCH`).
- **Contracts & Rules Loading:** `loadWorkspaceContracts` reads declared contract dependencies and their exported `CONTRACT_RULES`, merging via `@nsym/kernel`'s `mergeContractBundles`.
- **Profiles & Demand-Driven Engine Loading:** `loadProfileBySpec` resolves built-in OSS profiles (`test`, `local` from `@nsym/profiles`), Enterprise Edition profiles (`self-host` from `@nsym-ee/profiles` when installed), package specs, or relative paths. `selectNeededEnginePorts`, `instantiateEnginesFromProfile`, and `loadEnginesFromProfile` boot `vault@1` first, resolve `vault:*`, `vault?:*`, and `env:*` secrets, resolve relative `path` / `file` / `rootDir` / `sessionRootDir` / `allowedRelaySocketDirs` paths against the workspace directory, validate against `configSchema`, and instantiate engines in dependency order.

## Boundaries

- License: `Apache-2.0`
- Depends on `@nsym/sdk` and `@nsym/kernel`, plus `node:fs`, `node:path`, `node:url`, and `node:module`.
- Takes the level policy as input: hosts pass `PLATFORM_LEVEL_POLICY` from `@nsym/contract-levels` (or a custom policy).
