import type { ApprovalRecord } from '@neusym/contract-approvals';

/** Default reminder threshold (48 hours) before an undecided approval expires. */
export const DEFAULT_APPROVAL_REMINDER_MS = 48 * 60 * 60 * 1000;

/** Default maximum lifetime (72 hours) for a parked approval when TTL enforcement is enabled. */
export const DEFAULT_APPROVAL_EXPIRY_MS = 72 * 60 * 60 * 1000;

export type ApprovalTtlState = 'active' | 'remind' | 'expired';

export interface ApprovalTtlOptions {
  /** Milliseconds after `createdAt` when a reminder becomes due (default 48h). */
  readonly reminderAfterMs?: number;
  /** Fallback expiry duration from `createdAt` when `record.expiresAtMs` is not set. */
  readonly defaultExpiryMs?: number;
}

/**
 * Pure deterministic evaluation of a pending approval's TTL state (`active`, `remind`, or `expired`).
 */
export function evaluateApprovalTtl(
  record: Pick<ApprovalRecord, 'status' | 'createdAt' | 'expiresAtMs'>,
  nowMs: number,
  options: ApprovalTtlOptions = {}
): ApprovalTtlState {
  const createdAtMs = Date.parse(record.createdAt);
  const effectiveExpiresAtMs =
    record.expiresAtMs ??
    (options.defaultExpiryMs !== undefined &&
    options.defaultExpiryMs > 0 &&
    Number.isFinite(createdAtMs)
      ? createdAtMs + options.defaultExpiryMs
      : undefined);

  if (effectiveExpiresAtMs !== undefined && nowMs >= effectiveExpiresAtMs) {
    return 'expired';
  }

  const reminderAfterMs = options.reminderAfterMs ?? DEFAULT_APPROVAL_REMINDER_MS;
  if (
    record.status === 'pending' &&
    reminderAfterMs > 0 &&
    Number.isFinite(createdAtMs) &&
    nowMs - createdAtMs >= reminderAfterMs
  ) {
    return 'remind';
  }

  return 'active';
}

export interface AudienceTargetDescriptor {
  readonly channel: string;
  readonly target?: string;
  /** True only when the target address is the registered workspace/agent owner. */
  readonly isOwnerTarget?: boolean;
  /**
   * True only when the host gateway verified the conversation is a private 1:1 channel with the
   * authenticated owner. Model-supplied `args.private` fields must never set this flag.
   */
  readonly gatewayVerifiedPrivate?: boolean;
}

/**
 * Audience-aware write rule ("a reply or message other people read is a write"):
 * - Messages to the owner or a gateway-verified private 1:1 channel return `'allow'`.
 * - Messages to shared channels, issues, threads, or third parties return `'require_approval'`.
 */
export function classifyAudienceWriteRule(descriptor: AudienceTargetDescriptor): 'allow' | 'require_approval' {
  if (descriptor.isOwnerTarget === true || descriptor.gatewayVerifiedPrivate === true) {
    return 'allow';
  }
  return 'require_approval';
}
