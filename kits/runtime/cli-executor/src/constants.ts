import {
  CODE_CLI_ADAPTER_NOT_FOUND,
  CODE_CLI_EFFORT_NOT_SELECTABLE,
  CODE_CLI_INSTRUCTIONS_HASH_MISMATCH,
  CODE_CLI_MODEL_NOT_SELECTABLE,
} from '@neusym/contract-cli-harness';
import {
  CODE_RELAY_SOCKET_NOT_ALLOWED,
  CODE_RUNNER_IMAGE_NOT_ALLOWED,
  CODE_RUNNER_IMAGE_UNAVAILABLE,
  CODE_SESSION_ARCHIVE_CONFLICT,
  CODE_SESSION_ARCHIVE_TOO_LARGE,
  CODE_SESSION_BASE_CHANGED,
  CODE_SESSION_EXPIRED,
  CODE_SESSION_SOURCE_INVALID,
  CODE_SESSION_UNREPRESENTABLE_ENTRY,
  CODE_SESSION_UNSAFE_SYMLINK,
  CODE_UNKNOWN_RUNNER_WORKSPACE,
} from '@neusym/contract-runner';
import type { KitManifest } from '@neusym/sdk';
import kitJson from '../kit.json' with { type: 'json' };

export const CLI_EXECUTOR_KIT: KitManifest = kitJson as KitManifest;

/** A markdown fenced code block (any info string); group 1 is its body. */
export const FENCED_BLOCK = /```[A-Za-z0-9_-]*[^\S\n]*\n([\s\S]*?)\n?[^\S\n]*```/g;

export const STATE_FORMAT = 'cli/1';
export const CLI_OBSERVATION_TOOL = 'cli.session';
export const CLI_TOOL_CALL_SPAN = 'cli.tool_call';
export const CLI_ERROR_SPAN = 'cli.error';
export const CLI_RUN_SPAN = 'cli.run';
export const CLI_LIVE_UPDATE_SPAN = 'cli.live_update';
export const CLI_REPLY_FOLLOW_UP_SPAN = 'cli.reply_follow_up';
export const ARCHIVE_CONTENT_TYPE = 'application/vnd.neusym.tree-delta+json';
export const RAW_STREAM_CONTENT_TYPE = 'application/x-ndjson';
export const MAX_SPAN_TEXT_CHARS = 500;
/** Most of a failed CLI's own output kept in the task's halt reason. */
export const MAX_FAILURE_DETAIL_BYTES = 1_000;
export const HALT_REQUEUE_LIMIT_EXCEEDED = 'REQUEUE_LIMIT_EXCEEDED';
/** A task named its own session image; the image is the kit's `image` config and is pinned in the run manifest. */
export const CODE_CLI_SESSION_IMAGE_NOT_ALLOWED = 'CLI_SESSION_IMAGE_NOT_ALLOWED' as const;
/** A task named its own session mounts; mounts are the kit's `sessionMounts` config only. */
export const CODE_CLI_SESSION_MOUNTS_NOT_ALLOWED = 'CLI_SESSION_MOUNTS_NOT_ALLOWED' as const;
export const CODE_CLI_LEASE_REQUIRED = 'CLI_LEASE_REQUIRED' as const;
export const CODE_CLI_LEASE_INVALID = 'CLI_LEASE_INVALID' as const;
export const CODE_CLI_LEASE_SCOPE_VIOLATION = 'CLI_LEASE_SCOPE_VIOLATION' as const;
export const CODE_ARCHIVE_ARTIFACT_NOT_FOUND = 'ARCHIVE_ARTIFACT_NOT_FOUND' as const;
export const CODE_INVALID_ARCHIVE_ARTIFACT = 'INVALID_ARCHIVE_ARTIFACT' as const;

/**
 * Runner and driver refusals a retry would only repeat: the same base, agent, config and limits give
 * the same answer. They end the task `failed` with the refusal's code instead of throwing, because a
 * throw makes the worker pool retry the run up to `maxAttempts`, and every retry reruns the whole
 * agent before hitting the same wall. Everything else still throws and is retried: the runner being
 * unavailable, `SESSION_BUSY`, `SESSION_NOT_FOUND` (a reaped or taken-over session), uncoded I/O
 * errors. A lost claim throws `LEASE_LOST`.
 *
 * `SESSION_BASE_CHANGED` is here because the base digest is pinned on the run's checkpoint: every
 * resume compares against the same digest. `SESSION_EXPIRED` means the run outlived the session TTL,
 * which a rerun of the same agent under the same config does again. `RELAY_SOCKET_NOT_ALLOWED`,
 * `SESSION_SOURCE_INVALID` and `RUNNER_IMAGE_NOT_ALLOWED` refuse the configured paths, mounts and
 * image, and `RUNNER_IMAGE_UNAVAILABLE` says the image is not there to run (an operator pulls it).
 * `RELAY_SOCKET_UNAVAILABLE` (nothing at the socket path yet: the relay may still be starting) and
 * `RUNNER_UNAVAILABLE` (the Docker daemon is down) are left out on purpose, so they are retried.
 */
export const DETERMINISTIC_SESSION_CODES: ReadonlySet<string> = new Set([
  CODE_SESSION_ARCHIVE_CONFLICT,
  CODE_SESSION_ARCHIVE_TOO_LARGE,
  CODE_SESSION_UNREPRESENTABLE_ENTRY,
  CODE_SESSION_UNSAFE_SYMLINK,
  CODE_SESSION_BASE_CHANGED,
  CODE_SESSION_EXPIRED,
  CODE_RELAY_SOCKET_NOT_ALLOWED,
  CODE_SESSION_SOURCE_INVALID,
  CODE_RUNNER_IMAGE_NOT_ALLOWED,
  CODE_RUNNER_IMAGE_UNAVAILABLE,
  CODE_UNKNOWN_RUNNER_WORKSPACE,
  CODE_CLI_ADAPTER_NOT_FOUND,
  CODE_CLI_INSTRUCTIONS_HASH_MISMATCH,
  CODE_CLI_MODEL_NOT_SELECTABLE,
  CODE_CLI_EFFORT_NOT_SELECTABLE,
]);

/** A run tool call named a tool this run does not offer. */
export const CODE_RUN_TOOL_NOT_OFFERED = 'RUN_TOOL_NOT_OFFERED';
/** A run tool call would wait on a signal, which a CLI session cannot do. */
export const CODE_RUN_TOOL_WAIT_UNSUPPORTED = 'RUN_TOOL_WAIT_UNSUPPORTED';
/** A run tool call arrived while the run was being stopped. */
export const CODE_RUN_TOOLS_RUN_STOPPING = 'RUN_TOOLS_RUN_STOPPING';
