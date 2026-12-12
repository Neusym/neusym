import type { KitManifest } from '@neusym/sdk';
import kitJson from '../kit.json' with { type: 'json' };

export const PROCEDURE_EXECUTOR_KIT: KitManifest = kitJson as KitManifest;

export const STATE_FORMAT = 'procedure/1' as const;
export const MAX_TOKEN_REQUEUES = 10;
/** Tries of a tool call refused by GUARD_COMMIT_CONFLICT before the task is requeued instead. */
export const MAX_GUARD_CONFLICT_RETRIES = 4;
export const HALT_TOKENS_RESERVED = 'TOKENS_RESERVED' as const;
export const HALT_REQUEUE_LIMIT_EXCEEDED = 'REQUEUE_LIMIT_EXCEEDED' as const;
/**
 * `CODE_RUNNER_UNAVAILABLE` of `@neusym/contract-runner`, which a tool passes on from its runner
 * when the runner could not start the command. Kept as text: this kit uses no runner port, so it
 * does not depend on that contract (its tests check the two stay equal).
 */
export const RUNNER_UNAVAILABLE_CODE = 'RUNNER_UNAVAILABLE' as const;
/** The first wait before a step whose runner was unavailable runs again; it doubles per requeue. */
export const RUNNER_UNAVAILABLE_FIRST_WAIT_MS = 30_000;
/** The longest such wait. */
export const RUNNER_UNAVAILABLE_MAX_WAIT_MS = 10 * 60_000;

export const CODE_PROCEDURE_NOT_CONFIGURED = 'PROCEDURE_NOT_CONFIGURED' as const;
export const CODE_PROCEDURE_TOOL_NOT_FOUND = 'PROCEDURE_TOOL_NOT_FOUND' as const;
export const CODE_PROCEDURE_INVALID_ARGS = 'PROCEDURE_INVALID_ARGS' as const;

export const ACTION_OUTPUT_ENVELOPE_KEYS: ReadonlySet<string> = new Set(['data', 'untrusted', 'fetchedAtMs', 'wait']);
