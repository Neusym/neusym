import type { NoticeUrgency } from '@neusym/contract-notifier';

/** A top-level payload value a rule compares: one value, or any of a list. */
export type AlertFieldMatch = string | number | boolean | readonly (string | number | boolean)[];

/** One forwarding rule: which events become an alert, and how urgent it is. */
export interface AlertRule {
  readonly id: string;
  /** Event types, exact or `prefix.*`. */
  readonly eventTypes: readonly string[];
  /** Top-level payload fields that must equal the value (or one of the values) given. */
  readonly where?: Readonly<Record<string, AlertFieldMatch>>;
  /** Codes the event must carry in `code`, `haltCode`, `failureCode` or `reasonCode`: exact or `PREFIX_*`. */
  readonly codes?: readonly string[];
  readonly urgency: NoticeUrgency;
  readonly title?: string;
}
