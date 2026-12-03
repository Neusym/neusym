import { ARTIFACTS_CONTRACT } from '@neusym/contract-artifacts';
import { BLACKBOARD_CONTRACT, BLACKBOARD_PORT, type BlackboardPort } from '@neusym/contract-blackboard';
import { BUDGET_CONTRACT } from '@neusym/contract-budget';
import { CLI_HARNESS_CONTRACT } from '@neusym/contract-cli-harness';
import { EXECUTOR_CONTRACT, EXECUTOR_EVENTS, EXECUTOR_POINTS, EXECUTOR_PORT } from '@neusym/contract-executor';
import { RELEASES_CONTRACT } from '@neusym/contract-releases';
import { RUNNER_CONTRACT } from '@neusym/contract-runner';
import { REDACTOR_CONTRACT } from '@neusym/contract-redactor';
import { TASKS_CONTRACT } from '@neusym/contract-tasks';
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
  CODE_INVALID_ARCHIVE_ARTIFACT,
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
    };
    const executorPort = createExecutorPort(rt);

    return {
      ports: { [EXECUTOR_PORT]: executorPort },
      start() {
        if (requireBlackboardLease && !handles.getPort<BlackboardPort>(BLACKBOARD_PORT)) {
          throw new Error('cli-executor with requireBlackboardLease: true requires blackboard@1 to be bound.');
        }
      },
    };
  },
};

export function createCliExecutorKit(): KitDefinition {
  return cliExecutorKit;
}

export default cliExecutorKit;
