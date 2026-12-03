import { CODE_RELEASE_GATE_REQUIRED, RELEASES_PORT, type ReleaseTargetKind } from '@neusym/contract-releases';
import type { Kernel } from '@neusym/kernel';

const TARGET_LABELS: Readonly<Record<ReleaseTargetKind, string>> = {
  agent_def: 'an agent definition',
  skill: 'a skill',
  rule_table: 'a rule table',
  model_route: 'a model route',
  constraint_set: 'a constraint set',
};

/** A version a host is asked to switch live directly, outside a release. */
export interface DirectActivation {
  /** What would go live: an agent definition, skill, rule table, model route or constraint set version. */
  readonly kind: ReleaseTargetKind;
  /**
   * How the host's user promotes a release instead, ending the refusal's message
   * (`neusym releases promote`; `POST /releases/:id/promote`).
   */
  readonly promoteHint?: string;
}

/** A direct activation refused because a releases provider is loaded (`RELEASE_GATE_REQUIRED`). */
export class ReleaseGateRequiredError extends Error {
  readonly code = CODE_RELEASE_GATE_REQUIRED;

  constructor(
    readonly kind: ReleaseTargetKind,
    message: string
  ) {
    super(message);
    this.name = 'ReleaseGateRequiredError';
  }
}

/** What `assertReleaseGateAllowsDirectActivation` uses of a kernel. */
export type ReleaseGateKernel = Pick<Kernel, 'getPort'>;

/**
 * The check a host makes before switching a version live directly (registering with `activate`, or
 * activating a registered version): while `releases@1` is loaded, a version goes live only by
 * promoting a release, so its eval gate, canary and rollback apply, and this throws
 * `ReleaseGateRequiredError`. Without a releases provider it returns. Call it before recording
 * anything, so a refused `register --activate` leaves no version behind.
 */
export function assertReleaseGateAllowsDirectActivation(kernel: ReleaseGateKernel, activation: DirectActivation): void {
  if (!kernel.getPort(RELEASES_PORT)) return;
  const what = Object.hasOwn(TARGET_LABELS, activation.kind) ? TARGET_LABELS[activation.kind] : 'a version';
  const hint = activation.promoteHint?.trim();
  throw new ReleaseGateRequiredError(
    activation.kind,
    `Direct activation of ${what} is blocked while ${RELEASES_PORT} is loaded; create a release candidate and promote it${hint ? ` (${hint})` : ''}.`
  );
}
