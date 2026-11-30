import type { BlobsKitPort } from '@neusym/contract-blobs';
import type { RunnerDriver, RunnerMountSpec } from '@neusym/contract-runner';
import type { KitDriverPort, RuntimeHandles } from '@neusym/sdk';

export interface SymbolDriftFinding {
  readonly producerArtifactId: string;
  readonly consumerArtifactId: string;
  readonly modulePath: string;
  readonly symbolName: string;
  readonly change: 'removed' | 'signature_changed';
  readonly beforeSignature?: string;
  readonly afterSignature?: string;
  readonly consumerPath: string;
}

/**
 * Whether `sandbox.integrate_archives` looked for cross-archive symbol drift: `checked`, `not_needed`
 * (fewer than two archives), `off` (the caller passed `checkSymbolDrift: false`) or `unsupported`
 * (the runner cannot read session files).
 */
export type SymbolDriftCheck = 'checked' | 'not_needed' | 'off' | 'unsupported';

/** One operator-allowlisted verification: exactly this command, argv and working directory. */
export interface VerifyInvocation {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd?: string;
}

export interface SandboxRuntime {
  readonly handles: RuntimeHandles;
  readonly runner: KitDriverPort<RunnerDriver>;
  readonly blobs: BlobsKitPort;
  readonly maxExecInlineBytes: number;
  readonly maxTimeoutMs: number;
  readonly defaultTimeoutMs: number;
  readonly allowedCommands: Set<string> | undefined;
  readonly allowedImages: Set<string> | undefined;
  readonly allowedWorkspaces: Set<string> | undefined;
  readonly defaultWorkspace: string | undefined;
  readonly enableArchiveVerify: boolean;
  readonly allowBaseDir: boolean;
  readonly maxVerifyLogBytes: number;
  readonly verifyMounts: readonly RunnerMountSpec[];
  readonly allowedVerifications: readonly VerifyInvocation[];
}
