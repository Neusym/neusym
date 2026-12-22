// The package's exports, from the modules that hold them: package resolution (resolve), checks before
// import (verify), contract packages (contracts), packs and connectors (packs), kits (kits), drivers
// (drivers), lib packages (libs), the digest lock (lockfile), declarative domain assets (domain-packs),
// opening a workspace (session), a host's own package folder (package-root) and the rest.

export {
  loadWorkspaceContracts,
  verifyContractDependencies,
  type LoadWorkspaceContractsOptions,
} from './contracts.js';
export {
  readConfigFile,
  resolveDomainConfig,
  resolveSafeDomainAssetPath,
  resolveWorkspaceDomain,
  type DomainActorScopeSeed,
  type DomainAgentDefSeed,
  type DomainBudgetScopeSeed,
  type DomainCredentialRefSeed,
  type DomainDefectDefinitionSeed,
  type DomainGrantSeed,
  type DomainPolicyRuleSeed,
  type DomainStandingSealSeed,
  type DomainTrialCaseSeed,
  type DomainTrialSuiteSeed,
  type DomainVersionedModelRouteSeed,
  type DomainVersionedRuleTableSeed,
  type DomainVersionedSkillSeed,
  type ResolvedDomainBundle,
  type ResolvedDomainSeeds,
  type ResolvedWorkspaceDomain,
} from './domain-packs.js';
// The agent definition seed check, for hosts and tests that read a pack's agent definitions.
export {
  AGENT_DEF_SEED_EFFORTS,
  AGENT_DEF_SEED_KEYS,
  unknownAgentDefSeedKeys,
  validateAgentDefSeed,
} from './domain-seeds.js';
export {
  instantiateDriversFromProfile,
  loadDriverDefinition,
  loadDriversFromProfile,
  mergeProfileBinding,
  resolveDriverConfigPaths,
  selectNeededDriverPorts,
  type InstantiateDriversOptions,
  type LoadDriversFromProfileOptions,
  type LoadedDrivers,
  type SecretRefreshSettings,
} from './drivers.js';
export {
  loadKitDefinition,
} from './kits.js';
export {
  isLibPackageName,
  libDependencies,
  verifyLibDependencies,
  type LibPackage,
} from './libs.js';
export {
  CODE_DOMAIN_FILE_DIGEST_MISMATCH,
  CODE_DOMAIN_FILE_NOT_IN_LOCK,
  collectWorkspaceDomainLockFiles,
  computeLocalDomainFileDigests,
  computeWorkspaceDigestLock,
  createDigestLockVerifier,
  readPackageDigestLock,
  verifyWorkspaceDomainLock,
  verifyWorkspacePlannedPackages,
  type ComputeWorkspaceDigestLockOptions,
  type PackageDigestLock,
  type VerifyWorkspacePlannedPackagesOptions,
} from './lockfile.js';
export { packageRoot } from './package-root.js';
export {
  loadConnectorDefinition,
  loadConnectorManifestByPackage,
  loadPackManifest,
  loadWorkspacePackConnectors,
  loadWorkspacePackManifests,
  locatePackManifestPath,
  PACK_MANIFEST_SCHEMA,
  planWorkspacePacks,
  validatePackManifest,
  verifyWorkspacePackPackages,
  workspacePackPorts,
  type LoadedWorkspacePackManifest,
  type LoadWorkspacePackConnectorsOptions,
  type LocatedPackManifest,
  type PlannedWorkspaceConnector,
  type PlannedWorkspacePacks,
  type PlanWorkspacePacksOptions,
} from './packs.js';
export {
  assertSpecVersion,
  loadDriverManifest,
  loadDriverManifestByPackage,
  loadKitManifest,
  loadKitManifestByPackage,
  loadProfileBySpec,
  loadProfileManifest,
  loadWorkspaceConfig,
  locateWorkspaceConfigFile,
  parsePackageName,
  parsePackageSpec,
  readJsonFile,
  resolvePackageEntry,
  resolvePackagePath,
  versionSatisfies,
  type PackageSpec,
} from './resolve.js';
export {
  openWorkspaceSession,
  type OpenWorkspaceSessionOptions,
  type WorkspaceSession,
  type WorkspaceSessionKernelOptions,
} from './session.js';
export {
  canonicalPackageDigestLockPayload,
  CODE_LOCK_SIGNATURE_INVALID,
  CODE_PACKAGE_UNTRUSTED,
  deriveEd25519KeyId,
  generateEd25519SigningKeyPair,
  parseTrustedPublicKeys,
  signPackageDigestLock,
  verifyPackageDigestLockSignature,
  type GeneratedSigningKeyPair,
  type PackageDigestLockSignature,
} from './signing.js';
export {
  KernelSupervisor,
  type KernelSupervisorOptions,
  type ReloadOutcome,
  type SupervisedWorkspaceHandle,
} from './supervisor.js';
export {
  CODE_PACKAGE_CONTRACT_MISMATCH,
  CODE_PACKAGE_DIGEST_MISMATCH,
  CODE_PACKAGE_ENTRY_OUTSIDE,
  CODE_PACKAGE_MANIFEST_MISMATCH,
  CODE_PACKAGE_NOT_IN_LOCK,
  CODE_PACKAGE_SYMLINK_FORBIDDEN,
  CODE_PACKAGE_UNSUPPORTED_FILE_TYPE,
  composePackageVerifiers,
  computePackageDigest,
  type LoadPackageOptions,
  type PackageVerificationInput,
  type PackageVerificationVerdict,
  type VerifyPackageFn,
} from './verify.js';
export {
  CODE_ISOLATE_CRASHED,
  CODE_ISOLATE_TIMEOUT,
  createWorkerIsolatedKitDefinition,
  type WorkerKitIsolateOptions,
} from './worker-kit-host.js';
export {
  MAX_YAML_NODES,
  parseMarkdownFrontmatter,
  parseYaml,
  type ParsedMarkdownDocument,
  type ParseYamlOptions,
} from './yaml.js';
