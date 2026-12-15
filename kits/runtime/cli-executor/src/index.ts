import { ARTIFACTS_CONTRACT } from '@neusym/contract-artifacts';
import { BLACKBOARD_CONTRACT, BLACKBOARD_PORT, type BlackboardPort } from '@neusym/contract-blackboard';
import { BUDGET_CONTRACT } from '@neusym/contract-budget';
import {
  CLI_HARNESS_CAPABILITY_RUN_TOOLS,
  CLI_HARNESS_CAPABILITY_STEERING,
  CLI_HARNESS_CONTRACT,
  CLI_HARNESS_PORT,
} from '@neusym/contract-cli-harness';
import { EXECUTOR_CONTRACT, EXECUTOR_EVENTS, EXECUTOR_POINTS, EXECUTOR_PORT } from '@neusym/contract-executor';
import { RELEASES_CONTRACT } from '@neusym/contract-releases';
import { assertSafeMountTarget, RUNNER_CONTRACT, type RunnerMountSpec, type RunnerMountStrategy } from '@neusym/contract-runner';
import { REDACTOR_CONTRACT } from '@neusym/contract-redactor';
import { TASKS_CONTRACT } from '@neusym/contract-tasks';
import { TOOLS_CONTRACT, TOOLS_PORT, type ToolsPort } from '@neusym/contract-tools';
import type { KitDefinition } from '@neusym/sdk';
import { CLI_EXECUTOR_KIT } from './constants.js';
import { parseSessionSource } from './parsing.js';
import { createExecutorPort } from './port.js';
import type { CliExecutorRuntime } from './types.js';

export {
  CLI_EXECUTOR_KIT,
  CODE_ARCHIVE_ARTIFACT_NOT_FOUND,
  CODE_CLI_LEASE_INVALID,
  CODE_CLI_LEASE_REQUIRED,
  CODE_CLI_LEASE_SCOPE_VIOLATION,
  CODE_CLI_SESSION_IMAGE_NOT_ALLOWED,
  CODE_CLI_SESSION_MOUNTS_NOT_ALLOWED,
  CODE_INVALID_ARCHIVE_ARTIFACT,
  CODE_RUN_TOOL_NOT_OFFERED,
  CODE_RUN_TOOL_WAIT_UNSUPPORTED,
  CODE_RUN_TOOLS_RUN_STOPPING,
} from './constants.js';
export { isPathCoveredByLeases } from './parsing.js';

export const cliExecutorKit: KitDefinition = {
  manifest: CLI_EXECUTOR_KIT,
  contracts: {
    ports: [
      CLI_HARNESS_CONTRACT,
      RUNNER_CONTRACT,
      TASKS_CONTRACT,
      ARTIFACTS_CONTRACT,
      BLACKBOARD_CONTRACT,
      BUDGET_CONTRACT,
      REDACTOR_CONTRACT,
      RELEASES_CONTRACT,
      TOOLS_CONTRACT,
      EXECUTOR_CONTRACT,
    ],
    points: EXECUTOR_POINTS,
    events: EXECUTOR_EVENTS,
  },
  create(handles, config) {
    const adapter = (config.adapter as string | undefined) ?? 'default';
    const configuredImage = config.image as string | undefined;
    const timeoutMs = (config.timeoutMs as number | undefined) ?? 900_000;
    const watchdogIntervalMs = (config.watchdogIntervalMs as number | undefined) ?? 5_000;
    const sessionTtlMs = (config.sessionTtlMs as number | undefined) ?? 3_600_000;
    const defaultSession = parseSessionSource(config.defaultSession).spec;
    const billingMode = (config.billingMode as 'local' | 'external-proxy' | undefined) ?? 'local';
    const externalProxyBilling = billingMode === 'external-proxy';
    const relaySocketPath = config.relaySocketPath as string | undefined;
    const maxRawStreamBytes = (config.maxRawStreamBytes as number | undefined) ?? 1_048_576;
    const maxTokenRequeues = (config.maxTokenRequeues as number | undefined) ?? 10;
    const requireBlackboardLease = config.requireBlackboardLease === true;
    const enforceLeasePaths = (config.enforceLeasePaths as boolean | undefined) ?? true;
    const leaseConflictBehavior = (config.leaseConflictBehavior as 'requeue' | 'fail' | undefined) ?? 'requeue';
    const maxLeaseRequeues = (config.maxLeaseRequeues as number | undefined) ?? 10;
    const leaseTtlMs = (config.leaseTtlMs as number | undefined) ?? 300_000;
    const runTools = [...new Set((config.runTools as readonly string[] | undefined) ?? [])];
    const liveUpdateIntervalMs = (config.liveUpdateIntervalMs as number | undefined) ?? 0;
    const maxLimitRequeues = (config.maxLimitRequeues as number | undefined) ?? 10;
    const limitWaitMs = (config.limitWaitMs as number | undefined) ?? 900_000;
    const maxLimitWaitMs = (config.maxLimitWaitMs as number | undefined) ?? 86_400_000;
    const replyFollowUps = (config.replyFollowUps as number | undefined) ?? 2;
    if (limitWaitMs > maxLimitWaitMs) {
      throw new Error(`cli-executor limitWaitMs (${limitWaitMs}) must not exceed maxLimitWaitMs (${maxLimitWaitMs}).`);
    }
    // Always read-only, whatever a runner allows: what the agent writes under a mount is never part
    // of its work (the archive, lease checks and base digest leave mount targets out).
    const sessionMounts: readonly RunnerMountSpec[] = (
      (config.sessionMounts as readonly { hostPath: string; target: string; strategy?: RunnerMountStrategy }[] | undefined) ?? []
    ).map((m) => {
      assertSafeMountTarget(m.target);
      return {
        hostPath: m.hostPath,
        target: m.target,
        readOnly: true as const,
        ...(m.strategy !== undefined ? { strategy: m.strategy } : {}),
      };
    });
    // The watchdog renews a held lease once less than half its TTL is left, so a TTL shorter than two
    // watchdog intervals could lapse between ticks.
    if (leaseTtlMs < 2 * watchdogIntervalMs) {
      throw new Error(
        `cli-executor leaseTtlMs (${leaseTtlMs}) must be at least twice watchdogIntervalMs (${watchdogIntervalMs}).`
      );
    }

    const rt: CliExecutorRuntime = {
      handles,
      adapter,
      configuredImage,
      timeoutMs,
      watchdogIntervalMs,
      sessionTtlMs,
      defaultSession,
      billingMode,
      externalProxyBilling,
      relaySocketPath,
      maxRawStreamBytes,
      maxTokenRequeues,
      requireBlackboardLease,
      enforceLeasePaths,
      leaseConflictBehavior,
      maxLeaseRequeues,
      leaseTtlMs,
      runTools,
      liveUpdateIntervalMs,
      sessionMounts,
      maxLimitRequeues,
      limitWaitMs,
      maxLimitWaitMs,
      replyFollowUps,
    };
    const executorPort = createExecutorPort(rt);

    return {
      ports: { [EXECUTOR_PORT]: executorPort },
      start() {
        if (requireBlackboardLease && !handles.getPort<BlackboardPort>(BLACKBOARD_PORT)) {
          throw new Error('cli-executor with requireBlackboardLease: true requires blackboard@1 to be bound.');
        }
        if (liveUpdateIntervalMs > 0) {
          const harness = handles.deployment.drivers.find((d) => d.port === CLI_HARNESS_PORT);
          if (harness !== undefined && !(harness.capabilities ?? []).includes(CLI_HARNESS_CAPABILITY_STEERING)) {
            throw new Error(`cli-executor with liveUpdateIntervalMs requires a cli-harness@1 driver with the "${CLI_HARNESS_CAPABILITY_STEERING}" capability.`);
          }
        }
        if (runTools.length > 0) {
          // Fail at boot, not on every run: tools configured for agents that could never get them.
          if (!handles.getPort<ToolsPort>(TOOLS_PORT)) {
            throw new Error('cli-executor with runTools requires tools@1 to be bound.');
          }
          const harness = handles.deployment.drivers.find((d) => d.port === CLI_HARNESS_PORT);
          if (harness !== undefined && !(harness.capabilities ?? []).includes(CLI_HARNESS_CAPABILITY_RUN_TOOLS)) {
            throw new Error(`cli-executor with runTools requires a cli-harness@1 driver with the "${CLI_HARNESS_CAPABILITY_RUN_TOOLS}" capability.`);
          }
        }
      },
    };
  },
};

export function createCliExecutorKit(): KitDefinition {
  return cliExecutorKit;
}

export default cliExecutorKit;
