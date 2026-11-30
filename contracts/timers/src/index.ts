import type { PortContract } from '@neusym/sdk';
import contractJson from '../contract.json' with { type: 'json' };

export const TIMERS_PORT = 'timers@1' as const;

/**
 * Host-only: composition refuses any kit that lists this port in `requires` or `optional`, because
 * firing reaches every tenant. The host (a CLI command, a server loop) reaches it through
 * `kernel.getPort` and calls `fireDue` on each turn of its loop, before letting events deliver and
 * running queued work: a timer's `signal.resolved` wakes the task parked on it, and the woken task
 * reaches the queue as events deliver.
 */
export const TIMERS_CONTRACT: PortContract = {
  port: TIMERS_PORT,
  kind: 'kit',
  audience: 'host',
  capabilities: contractJson.capabilities,
  description: contractJson.description,
};

export interface FireDueOptions {
  /** Timers to fire in this call at most (default the provider's own batch size). */
  readonly limit?: number;
  /** Names the caller on its leases (default a new id per call). */
  readonly workerId?: string;
  /** Optional tenant scope: when set, fires only due timers belonging to this tenant. */
  readonly tenantId?: string;
}

/**
 * - `fired`: the timer went off and its `signal.resolved` was committed;
 * - `skipped`: nothing to fire (the timer was cancelled, already fired, or is gone), or nothing to
 *   fire yet (its job came back before the timer is due, and is held until then);
 * - `retry`: firing failed; the timer is tried again on a later call.
 */
export type FireOutcomeKind = 'fired' | 'skipped' | 'retry';

export interface FireOutcome {
  readonly tenantId: string;
  readonly timerId: string;
  readonly outcome: FireOutcomeKind;
  readonly error?: string;
}

export interface FireReport {
  /** Due timers taken by this call. */
  readonly leased: number;
  readonly outcomes: readonly FireOutcome[];
}

export interface TimersPort {
  /**
   * Fires the timers that are due now, for every tenant. Returns once each one fired or was let go.
   *
   * @platformScope Acts for no single caller: every timer fires under a context issued for its own
   * tenant and for the actor that scheduled it (contract review #19), so work an actor scheduled stops
   * with that actor's revoked scopes like the rest of their work. Its `signal.resolved` carries
   * `byClock: true`: time resolved it, so that actor is not recorded as its resolver.
   */
  fireDue(options?: FireDueOptions): Promise<FireReport>;
}
